/* Opens a course material at the exact place a drill question came from.
 *
 *  obsidian://study-source?vault=Edu&file=<vault path>&page=N | &cell=N | &line=N &q=<quote>
 *
 *  .pdf                the page, with the quote selected like a "copy link to selection" link
 *  .md                 the line that holds the quote
 *  .canvas             the note that holds the quote, zoomed in
 *  .ipynb              Obsidian has no notebook view, so the plugin shows the cells itself (read only) and scrolls to the cell
 *  .docx .pptx .odt …  the extracted text of the file (what the canvases are made of), scrolled to the slide / section
 *  The link only opens files of this vault; it never runs or changes anything.
 */
'use strict';

module.exports = function (obsidian) {
const { ItemView, MarkdownRenderer, Notice, TFile } = obsidian;
const SOURCE_VIEW = 'study-pipeline-source';
const STATE = '.moodlecanvas';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// the same reduction as squash() in engine/studyengine/locate.py: letters and digits only, one case, one style
const fold = c => c.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/* find a quote in a list of strings -> {a: [index, offset], b: [index, offset after the end], whole} | null.
 * When the whole quote is not there (another reading order, a formula in the middle), the longest run of it is taken. */
function findText(strings, quote) {
  let text = ''; const at = [];
  strings.forEach((s, i) => { let o = 0; for (const c of s || '') { const f = fold(c); for (const u of f) for (let k = 0; k < u.length; k++) at.push([i, o, o + c.length]); text += f; o += c.length; } });
  const want = [...(quote || '')].map(fold).join('');
  const hit = (k, n) => ({ a: [at[k][0], at[k][1]], b: [at[k + n - 1][0], at[k + n - 1][2]], whole: n === want.length });
  if (want.length < 6) return null;
  const k = text.indexOf(want); if (k >= 0) return hit(k, want.length);
  for (let n = Math.floor(want.length * 0.8); n >= 14; n = Math.floor(n * 0.8))
    for (let s = 0; s + n <= want.length; s += Math.max(1, n >> 2)) { const j = text.indexOf(want.substr(s, n)); if (j >= 0) return hit(j, n); }
  return null;
}

// wrap the quote in <mark> inside rendered html
function markIn(root, quote, whole) {
  const nodes = [], w = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) nodes.push(w.currentNode);
  const h = findText(nodes.map(n => n.data), quote); if (!h || (whole && !h.whole)) return null;
  let first = null;
  for (let i = h.a[0]; i <= h.b[0]; i++) {
    const n = nodes[i], s = i === h.a[0] ? h.a[1] : 0, e = i === h.b[0] ? h.b[1] : n.data.length;
    if (e <= s || !n.data.slice(s, e).trim()) continue;
    const r = root.ownerDocument.createRange(); r.setStart(n, s); r.setEnd(n, e);
    const m = root.ownerDocument.createElement('mark'); m.className = 'sp-src-mark'; r.surroundContents(m); first = first || m;
  }
  return first;
}

async function readJson(app, rel) { try { return JSON.parse(await app.vault.adapter.read(rel)); } catch (e) { return null; } }

class SourceView extends ItemView {
  constructor(leaf) { super(leaf); this.st = {}; }
  getViewType() { return SOURCE_VIEW; }
  getDisplayText() { return this.st.file ? this.st.file.split('/').pop() : 'Source'; }
  getIcon() { return 'book-open'; }
  getState() { return Object.assign({}, this.st); }
  async setState(st, result) { this.st = { file: st.file, page: st.page, cell: st.cell, q: st.q }; await this.draw(); return super.setState(st, result); }

  async parts() {
    const { file } = this.st;
    if (/\.ipynb$/i.test(file)) {
      const nb = JSON.parse(await this.app.vault.adapter.read(file));
      return nb.cells.map((c, i) => ({ n: i + 1, code: c.cell_type !== 'markdown', text: [].concat(c.source || []).join('') })).filter(c => c.text.trim());
    }
    for (const f of ['extract_ai.json', 'extract.json']) {
      const notes = ((await readJson(this.app, `${STATE}/${f}`)) || {})[file];
      if (notes && notes.length) return notes.map((n, i) => ({ n: i + 1, text: `## ${n.title || ''}\n\n${n.md || ''}` }));
    }
    return [];
  }
  async draw() {
    const root = this.contentEl, { file, q } = this.st, at = +(this.st.cell || this.st.page || 0);
    root.empty(); root.addClass('sp-src'); if (!file) return;
    const run = this.run = {}, nb = /\.ipynb$/i.test(file);
    const bar = root.createDiv('sp-src-bar');
    bar.createSpan({ cls: 'sp-src-name', text: file.split('/').pop() });
    bar.createEl('button', { text: 'Open the file in its app' }).onclick = () => this.app.openWithDefaultApp(file);
    const body = root.createDiv('sp-src-body markdown-rendered'); let parts;
    try { parts = await this.parts(); } catch (e) { body.setText('Could not read the file: ' + e.message); return; }
    if (!parts.length) { body.setText('The text of this file has not been extracted yet. Open it in its app.'); return; }
    let target = null;
    for (const p of parts) {
      const d = body.createDiv('sp-src-part' + (p.n === at ? ' is-target' : ''));
      d.createDiv({ cls: 'sp-src-n', text: (nb ? 'Cell ' : '') + p.n });
      const c = d.createDiv('sp-src-c');
      if (p.code) c.createEl('pre').createEl('code', { text: p.text });
      else await MarkdownRenderer.render(this.app, p.text, c, file, this);
      if (this.run !== run) return;                                 // another link was clicked meanwhile
      if (p.n === at) target = c;
    }
    const mark = q && ((target && markIn(target, q, true)) || markIn(body, q, true) || (target && markIn(target, q)) || markIn(body, q));
    const go = () => { const el = mark || target; if (el) el.scrollIntoView({ block: 'center' }); };
    go(); setTimeout(go, 400);                                      // again when images and formulas have their size
  }
}

// a leaf that already shows this file, else a new tab: many clicks must not leave many tabs
function leafFor(app, type, path) {
  const l = app.workspace.getLeavesOfType(type).find(x => { const s = x.getViewState().state || {}; return s.file === path; });
  return l || app.workspace.getLeavesOfType(type).find(x => x.spSource) || app.workspace.getLeaf('tab');
}

async function openPdf(app, leaf, f, page, q) {
  const sub = page ? `#page=${page}` : '';
  await leaf.openFile(f, { active: true, eState: { subpath: sub } });
  let v = null;
  for (let t = 0; t < 60 && !(v && v.pdfDocument); t++) { await sleep(100); const c = leaf.view.viewer && leaf.view.viewer.child; v = c && c.pdfViewer && c.pdfViewer.pdfViewer; }
  if (!v || !v.pdfDocument || !q) return { page, found: false };
  for (const n of page ? [page, page + 1, page - 1] : Array.from({ length: v.pdfDocument.numPages }, (_, i) => i + 1)) {
    if (n < 1 || n > v.pdfDocument.numPages) continue;
    const items = (await (await v.pdfDocument.getPage(n)).getTextContent()).items.map(i => i.str), h = findText(items, q);
    if (!h || (n !== page && !h.whole)) continue;
    const s = `#page=${n}&selection=${h.a[0]},${h.a[1]},${h.b[0]},${h.b[1]}`;
    await leaf.openFile(f, { active: true, eState: { subpath: s } });
    return { page: n, found: true, whole: h.whole, subpath: s };
  }
  return { page, found: false };                                    // a scanned page has no text: the page itself is still right
}

async function openCanvas(app, leaf, f, q) {
  const data = JSON.parse(await app.vault.read(f));
  const node = data.nodes.find(n => n.type === 'text' && (findText([n.text], q) || {}).whole);
  await leaf.openFile(f);
  if (!node) return { found: false };
  for (let t = 0; t < 40 && !(leaf.view.canvas && leaf.view.canvas.nodes.get(node.id)); t++) await sleep(100);
  const cv = leaf.view.canvas, cn = cv && cv.nodes.get(node.id);
  if (cn) { cv.zoomToBbox(cn.getBBox()); cv.select(cn); }
  return { found: !!cn };
}

async function open(app, p) {
  const f = app.vault.getAbstractFileByPath(obsidian.normalizePath(String(p.file || '')));
  if (!(f instanceof TFile)) { new Notice('Source not found: ' + (p.file || '')); return { found: false }; }
  const page = parseInt(p.page, 10) || 0, cell = parseInt(p.cell, 10) || 0, q = String(p.q || '').slice(0, 600);
  let leaf, res;
  if (f.extension === 'pdf') { leaf = leafFor(app, 'pdf', f.path); app.workspace.revealLeaf(leaf); res = await openPdf(app, leaf, f, page, q); }
  else if (f.extension === 'md') {
    const h = findText((await app.vault.read(f)).split('\n'), q), line = h ? h.a[0] : (parseInt(p.line, 10) || 1) - 1;
    leaf = leafFor(app, 'markdown', f.path); await leaf.openFile(f, { active: true, eState: { line } }); res = { found: !!h, line };
  } else if (f.extension === 'canvas') { leaf = leafFor(app, 'canvas', f.path); res = await openCanvas(app, leaf, f, q); }
  else { leaf = leafFor(app, SOURCE_VIEW, f.path); await leaf.setViewState({ type: SOURCE_VIEW, active: true, state: { file: f.path, page, cell, q } }); res = { found: !!leaf.view.contentEl.querySelector('.sp-src-mark') }; }
  leaf.spSource = true; app.workspace.revealLeaf(leaf);
  return res;
}

return { SourceView, SOURCE_VIEW, openSource: open, findText };
};
