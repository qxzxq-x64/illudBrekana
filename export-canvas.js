// Verified canvas exporter for Obsidian (tested against Obsidian 1.15 canvas internals).
//
// HOW TO USE
//   1. Open the canvas you want to export and click into it once.
//   2. Ctrl+Shift+I -> Console. Paste this whole file and press Enter
//      (if Obsidian asks, type "allow pasting" first).
//   3. Don't minimise Obsidian while it runs. The window is kept on top automatically.
//      Progress is printed in the console. To abort: run  window.__stopCanvasExport = true
//   4. Output goes to  <vault>/_exports/  as PNG(s), plus a  .report.json  listing every tile.
//
// WHY THIS EXISTS
//   Obsidian's built-in "Export as image" moves the view tile by tile and screenshots after a fixed
//   ~100 ms wait. When a tile isn't fully redrawn yet (the canvas only attaches 10 notes per frame;
//   markdown and images load lazily; Chromium stops painting covered or background windows), the
//   screenshot holds an OLD frame. That frame gets pasted into the new slot, so you see duplicated
//   or misplaced tiles.
//
// WHAT THIS DOES DIFFERENTLY
//   - waits until every note in the tile is attached, its content is mounted and rendered, its
//     images are loaded, and the DOM has been quiet for SETTLE_MS
//   - draws a small colour "freshness marker" just outside the tile (in a margin that gets cropped
//     away) that changes on every tile. A capture is only accepted if it contains the CURRENT tile's
//     marker, which proves the frame was painted after the view moved
//   - captures twice and keeps it only when both captures are identical (nothing still changing)
//   - keeps the window on top with background throttling off, so Chromium never stops painting
//   - splits very large canvases into several PNG parts instead of hitting Chromium's image limits

window.__exportCanvasVerified = async (leafArg) => {
  const CFG = {
    SCALE: 'auto',          // output pixels per canvas unit. 'auto' = one image if it can be >= MIN_AUTO_SCALE, else 1.0 split into parts
    MIN_AUTO_SCALE: 0.7,    // below this, text gets hard to read, so 'auto' switches to 1.0 + parts
    MAX_PART_PX: 16000,     // max width/height of one output PNG (Chromium limit is ~16384 / 268 Mpx)
    MAX_PART_AREA: 250e6,
    PADDING: 40,            // canvas units of empty border around the content
    OUT_DIR: '_exports',
    SETTLE_MS: 350,         // DOM must be unchanged this long before capturing
    MAX_WAIT_MS: 20000,     // per tile; after this the tile is captured anyway and flagged
    MAX_CAPTURE_TRIES: 8,
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const log = (...a) => console.log('%c[canvas-export]', 'color:#7c5cff;font-weight:bold', ...a);

  // ---------- locate canvas ----------
  const leaf = [leafArg, app.workspace.getMostRecentLeaf(), ...app.workspace.getLeavesOfType('canvas')]
    .find(l => l && l.view && l.view.canvas);
  if (!leaf) { console.error('No open canvas found. Open a canvas first.'); return { error: 'no canvas' }; }
  const view = leaf.view, canvas = view.canvas;
  const baseName = (view.file && view.file.basename) || 'canvas';
  const nodes = [...canvas.nodes.values()];
  if (!nodes.length) { console.error('Canvas is empty.'); return { canvas: view.file && view.file.path, error: 'empty' }; }

  const win = canvas.wrapperEl.win || window, doc = canvas.wrapperEl.doc || document;
  const remote = win.electron.remote;
  const wc = remote.getCurrentWebContents();
  const bw = remote.getCurrentWindow();
  const fs = window.require('original-fs').promises;
  const path = window.require('path');

  // ---------- geometry ----------
  const bb = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const n of nodes) {
    bb.minX = Math.min(bb.minX, n.x); bb.minY = Math.min(bb.minY, n.y);
    bb.maxX = Math.max(bb.maxX, n.x + n.width); bb.maxY = Math.max(bb.maxY, n.y + n.height);
  }
  bb.minX -= CFG.PADDING; bb.minY -= CFG.PADDING; bb.maxX += CFG.PADDING; bb.maxY += CFG.PADDING;
  const unitsW = bb.maxX - bb.minX, unitsH = bb.maxY - bb.minY;

  let SCALE = CFG.SCALE;
  if (SCALE === 'auto') {
    const fit = Math.min(1, CFG.MAX_PART_PX / unitsW, CFG.MAX_PART_PX / unitsH, Math.sqrt(CFG.MAX_PART_AREA / (unitsW * unitsH)));
    SCALE = fit >= CFG.MIN_AUTO_SCALE ? fit : 1;
  }
  const dpr = win.devicePixelRatio;          // device px per CSS px (includes page zoom)
  const zf = wc.getZoomFactor();             // CSS px -> DIP for capturePage
  const cssPerUnit = SCALE / dpr;
  const zoom = Math.log2(cssPerUnit);
  if (zoom <= canvas.zoomBreakpoint) {
    console.error(`SCALE ${SCALE} is below Obsidian's content breakpoint (notes would render as placeholder bars). Use a larger SCALE.`);
    return;
  }
  if (zoom > 1) { console.error('SCALE too large for the canvas zoom limit; use SCALE <= ' + (2 * dpr)); return; }

  // ---------- state to restore ----------
  const saved = { x: canvas.tx, y: canvas.ty, zoom: canvas.tZoom, onTop: bw.isAlwaysOnTop() };
  const wrapper = canvas.wrapperEl;
  const MARGIN = 8;                          // CSS px around each tile, holds the marker, cropped away
  const marker = doc.body.createDiv();
  marker.setCssStyles({ position: 'fixed', width: '5px', height: '5px', zIndex: '2147483647', pointerEvents: 'none' });

  let lastMutation = performance.now();
  const mo = new MutationObserver(() => { lastMutation = performance.now(); });
  win.__stopCanvasExport = false;

  const rectOf = el => {
    const r = el.getBoundingClientRect(), left = r.left + el.clientLeft, top = r.top + el.clientTop;
    const w = el.clientWidth, h = el.clientHeight;
    return { left, top, width: w, height: h, cx: left + w / 2, cy: top + h / 2, minX: -w / 2, minY: -h / 2, maxX: w / 2, maxY: h / 2 };
  };

  const report = { canvas: view.file && view.file.path, scale: SCALE, dpr, tiles: [], parts: [] };
  const t0 = performance.now();

  try {
    // full-window wrapper, same as Obsidian's own exporter does, but without its covering popup
    canvas.deselectAll();
    app.statusBar.containerEl.hide();
    wrapper.addClass('is-screenshotting');
    doc.body.appendChild(wrapper);
    wrapper.setCssStyles({ top: '0px', left: '0px', bottom: '0px', right: '0px', width: 'auto', height: 'auto' });
    if (bw.isMinimized()) bw.restore();
    bw.setAlwaysOnTop(true, 'floating');
    wc.setBackgroundThrottling(false);
    canvas.onResize();
    await sleep(150); await frame();
    const wr = rectOf(wrapper);
    if (Math.abs(canvas.canvasRect.width - wr.width) > 1 || Math.abs(canvas.canvasRect.height - wr.height) > 1) canvas.canvasRect = wr;
    const R = canvas.canvasRect;
    await doc.fonts.ready;
    mo.observe(canvas.canvasEl, { subtree: true, childList: true, attributes: true, characterData: true });

    // tile size (output px), whole multiple of device pixels
    const tileCssW = Math.floor(R.width - 2 * MARGIN - 2), tileCssH = Math.floor(R.height - 2 * MARGIN - 2);
    const tilePxW = Math.round(tileCssW * dpr), tilePxH = Math.round(tileCssH * dpr);
    const tileUW = tilePxW / SCALE, tileUH = tilePxH / SCALE;
    const outW = Math.ceil(unitsW * SCALE), outH = Math.ceil(unitsH * SCALE);
    const cols = Math.ceil(outW / tilePxW), rows = Math.ceil(outH / tilePxH);
    // tiles per output part: the whole image if it fits Chromium's limits, otherwise whole-tile chunks
    const tpX = outW <= CFG.MAX_PART_PX ? cols : Math.max(1, Math.floor(CFG.MAX_PART_PX / tilePxW));
    const partW = Math.min(outW, tpX * tilePxW);
    const tpY = (outH <= CFG.MAX_PART_PX && outH * partW <= CFG.MAX_PART_AREA) ? rows
      : Math.max(1, Math.floor(Math.min(CFG.MAX_PART_PX, CFG.MAX_PART_AREA / partW) / tilePxH));
    const partCols = Math.ceil(cols / tpX), partRows = Math.ceil(rows / tpY);
    log(`${baseName}: ${Math.round(unitsW)}x${Math.round(unitsH)} units -> ${outW}x${outH}px at scale ${SCALE.toFixed(3)}; ` +
        `${cols}x${rows}=${cols * rows} tiles of ${tilePxW}x${tilePxH}px; ${partCols * partRows} output file(s)`);

    // tile capture rect (window CSS px), fixed because the tile is always centred in the viewport
    const tileLeft = R.cx - tileCssW / 2, tileTop = R.cy - tileCssH / 2;
    const capCss = { x: tileLeft - MARGIN, y: tileTop - MARGIN, w: tileCssW + 2 * MARGIN, h: tileCssH + 2 * MARGIN };
    const capDip = { x: Math.round(capCss.x * zf), y: Math.round(capCss.y * zf), width: Math.round(capCss.w * zf), height: Math.round(capCss.h * zf) };
    marker.setCssStyles({ left: (tileLeft - MARGIN + 1) + 'px', top: (tileTop - MARGIN + 1) + 'px' });
    const markerCss = { x: tileLeft - MARGIN + 3.5, y: tileTop - MARGIN + 3.5 };

    const markerColor = idx => [idx % 200 + 30, (Math.floor(idx / 200) * 37) % 200 + 30]; // [R=B, G]
    const hashRegion = (u8, imgW, x0, y0, w, h) => {
      let hsh = 0x811c9dc5 | 0;
      for (let y = y0; y < y0 + h; y++) {
        let i = (y * imgW + x0) * 4; const end = i + w * 4;
        for (; i < end; i += 4) hsh = Math.imul(hsh ^ (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16)), 16777619);
      }
      return (hsh >>> 0).toString(16);
    };

    const seenHashes = new Map();
    let idx = 0, bad = 0;
    const totalTiles = cols * rows;

    for (let pr = 0; pr < partRows; pr++) for (let pc = 0; pc < partCols; pc++) {
      const c0 = pc * tpX, r0 = pr * tpY, c1 = Math.min(cols, c0 + tpX), r1 = Math.min(rows, r0 + tpY);
      const px0 = c0 * tilePxW, py0 = r0 * tilePxH;
      const pw = Math.min(outW, c1 * tilePxW) - px0, ph = Math.min(outH, r1 * tilePxH) - py0;
      const part = doc.createElement('canvas'); part.width = pw; part.height = ph;
      const ctx = part.getContext('2d');

      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) {
        if (win.__stopCanvasExport) throw new Error('Stopped by user');
        idx++;
        const tileStart = performance.now();
        const ux = bb.minX + c * tileUW, uy = bb.minY + r * tileUH;
        const tileBox = { minX: ux, minY: uy, maxX: ux + tileUW, maxY: uy + tileUH };
        const hasContent = nodes.some(n => n.x < tileBox.maxX && n.x + n.width > tileBox.minX && n.y < tileBox.maxY && n.y + n.height > tileBox.minY);

        // 1. move viewport (no animation: x = tx, zoom = tZoom)
        canvas.setViewport(ux + tileUW / 2, uy + tileUH / 2, zoom);
        canvas.markViewportChanged();
        lastMutation = performance.now();

        // 2. wait until the tile is really rendered
        let notReady = [], timedOut = false;
        for (;;) {
          await frame();
          const vis = canvas.getViewportNodes();
          notReady = vis.filter(n => {
            if (!n.isAttached) return true;
            if ('isContentMounted' in n && !n.isContentMounted) return true;
            const pv = n.child && n.child.previewMode && n.child.previewMode.renderer && n.child.previewMode.renderer.previewEl;
            if (pv && !pv.isShown()) return true;
            for (const im of n.nodeEl.querySelectorAll('img')) if (!im.complete) return true;
            return false;
          });
          // off-screen nodes stay in canvas.dirty until they are attached again, so only on-screen ones count
          const dirtyVisible = [...canvas.dirty].some(d => d.isAttached);
          const idle = !canvas.frame && !canvas.viewportChanged && !dirtyVisible && canvas.moved.size === 0;
          if (notReady.length === 0 && idle && performance.now() - lastMutation >= CFG.SETTLE_MS) break;
          if (performance.now() - tileStart > CFG.MAX_WAIT_MS) { timedOut = true; break; }
        }

        // 3. set this tile's freshness marker, force a repaint, capture until fresh and stable
        const [mv, mg] = markerColor(idx);
        marker.style.background = `rgb(${mv},${mg},${mv})`;
        let img = null, fresh = false, stable = false, tries = 0, prevHash = null, crop = null, tileHash = null;
        while (tries < CFG.MAX_CAPTURE_TRIES) {
          tries++;
          wc.invalidate();
          await frame(); await sleep(30 + tries * 40);
          const shot = await wc.capturePage(capDip);
          const size = shot.getSize();
          const ratio = size.width / capCss.w;                          // device px per CSS px in the capture
          const bmp = shot.toBitmap(); const u8 = new Uint8Array(bmp.buffer, bmp.byteOffset, bmp.byteLength);
          const mx = Math.round((markerCss.x - capDip.x / zf) * ratio), my = Math.round((markerCss.y - capDip.y / zf) * ratio);
          const mi = (my * size.width + mx) * 4;
          fresh = Math.abs(u8[mi] - mv) <= 4 && Math.abs(u8[mi + 2] - mv) <= 4 && Math.abs(u8[mi + 1] - mg) <= 4;
          crop = { x: Math.round((tileLeft - capDip.x / zf) * ratio), y: Math.round((tileTop - capDip.y / zf) * ratio) };
          crop.w = Math.min(tilePxW, size.width - crop.x); crop.h = Math.min(tilePxH, size.height - crop.y);
          if (!fresh) { prevHash = null; await sleep(100 * tries); continue; }
          const h = hashRegion(u8, size.width, crop.x, crop.y, crop.w, crop.h);
          img = shot;
          if (h === prevHash) { stable = true; tileHash = h; break; }
          prevHash = h;
        }

        const dupOf = hasContent && tileHash && seenHashes.has(tileHash) ? seenHashes.get(tileHash) : null;
        if (tileHash && hasContent && !dupOf) seenHashes.set(tileHash, `r${r}c${c}`);
        const ok = fresh && stable && !timedOut && !dupOf;
        if (!ok) bad++;
        report.tiles.push({ row: r, col: c, ok, fresh, stable, timedOut, duplicateOf: dupOf, tries,
          notReady: notReady.map(n => n.id), ms: Math.round(performance.now() - tileStart) });

        // 4. draw into part
        if (img) {
          const bmpImg = await createImageBitmap(new Blob([img.toPNG()], { type: 'image/png' }));
          ctx.drawImage(bmpImg, crop.x, crop.y, crop.w, crop.h, c * tilePxW - px0, r * tilePxH - py0, crop.w, crop.h);
          bmpImg.close();
        }
        const status = ok ? 'ok' : `CHECK (fresh=${fresh} stable=${stable} timeout=${timedOut}${dupOf ? ' dup of ' + dupOf : ''})`;
        if (!ok || idx % 10 === 0 || idx === totalTiles) log(`tile ${idx}/${totalTiles} r${r}c${c} ${status} ${tries} capture(s)`);
      }

      // 5. write part
      const suffix = partCols * partRows > 1 ? ` — part ${pr + 1}-${pc + 1}` : '';
      const outDir = path.join(app.vault.adapter.basePath, CFG.OUT_DIR);
      await fs.mkdir(outDir, { recursive: true });
      const outFile = path.join(outDir, `${baseName}${suffix}.png`);
      log(`encoding ${pw}x${ph}px -> ${outFile}`);
      const blob = await new Promise(res => part.toBlob(res, 'image/png'));
      await fs.writeFile(outFile, new Uint8Array(await blob.arrayBuffer()));
      report.parts.push({ file: outFile, width: pw, height: ph, cols: [c0, c1 - 1], rows: [r0, r1 - 1] });
      part.width = part.height = 0;
    }

    report.badTiles = bad;
    report.seconds = Math.round((performance.now() - t0) / 1000);
    await fs.writeFile(path.join(app.vault.adapter.basePath, CFG.OUT_DIR, `${baseName}.report.json`), JSON.stringify(report, null, 1));
    const msg = bad === 0 ? `Export OK: all ${totalTiles} tiles verified (${report.seconds}s)` : `Export finished with ${bad} unverified tile(s), see console / report.json`;
    log(msg);
    if (bad) console.table(report.tiles.filter(t => !t.ok));
    new Notice(msg, 10000);
  } catch (e) {
    console.error('[canvas-export] failed:', e);
    report.error = String(e && e.stack || e);
    new Notice('Canvas export failed: ' + e.message, 10000);
  } finally {
    mo.disconnect();
    marker.remove();
    bw.setAlwaysOnTop(saved.onTop);
    wc.setBackgroundThrottling(true);
    view.contentEl.appendChild(wrapper);
    wrapper.setCssStyles({ top: '', left: '', bottom: '', right: '', width: '', height: '' });
    wrapper.removeClass('is-screenshotting');
    app.statusBar.containerEl.show();
    canvas.onResize();
    canvas.setViewport(saved.x, saved.y, saved.zoom);
  }
  return report;
};
if (!window.__CANVAS_EXPORT_NO_AUTORUN) window.__exportCanvasVerified();
