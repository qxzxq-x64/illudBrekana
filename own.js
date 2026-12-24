/* The student's own questions: typed in, or read from a photo with the OCR of Windows (ocr.ps1, offline).
 *
 *  draft    photo -> Gemini (prompts/photo.json) -> question + options. Clearly read, complete questions are sent on at
 *           once; the unclear ones, and all text read by Windows, are corrected by the student in the form.
 *           The OCR of Windows runs first: a quiz in progress is never sent, and without Gemini its text is used
 *  waiting  .moodlecanvas/own.json; Gemini chooses the right option and explains it (job "solve"), then a second
 *           request solves the question again without seeing that answer (job "solve2", prompt "check")
 *  bank     both agree -> _bank/<T>/<CODE>/own.json (kind "own"); otherwise the student marks the answer
 * The section (in the main tab) never shows Gemini's answer: the student meets it in the drill, after answering. Photos are not kept.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const child = require('child_process');

const SHARP = 0.22;                                              // below this the letters of a photo are smeared
const L = 'ABCDEFGH', FILE = '.moodlecanvas/own.json', MAX = 6;
// Drag-and-drop and clipboard files sometimes have an empty MIME type in Electron.
// Do not reject a supported image just because the browser omitted that metadata.
const imageFile = f => /^image\/(?:png|jpe?g|webp|bmp)$/i.test(f.type || '') || /\.(?:png|jpe?g|webp|bmp)$/i.test(f.name || '');
const RU = /(?:^|\s)(?:и|в|на|что|не|для|это|из|при|как|какой|какая|какое|какие|чему|по|с|от)(?=\s|$)/gi;
const EN = /\b(?:the|of|is|are|and|which|what|to|a|an|in|for|with|does|how|it|by)\b/gi;

// OCR splits one visual line into pieces when the gap is wide ("a)      text"): join pieces of the same height
function rows(lines) {
  const out = [];
  for (const l of [...lines].sort((a, b) => a.y + a.h / 2 - b.y - b.h / 2)) {
    const r = out.find(r => Math.abs(r.y + r.h / 2 - l.y - l.h / 2) < Math.min(r.h, l.h) * 0.5);
    if (r) r.parts.push(l); else out.push({ y: l.y, h: l.h, parts: [l] });
  }
  return out.map(r => r.parts.sort((a, b) => a.x - b.x).map(p => p.t).join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
}
// each language engine reads everything as its own alphabet: keep the one whose common words appear
function bestText(results) {
  const t = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, rows(v).join('\n')])), n = (s, re) => ((s || '').match(re) || []).length;
  if (t.en == null || t.ru == null) return t.en ?? t.ru ?? '';
  return n(t.ru, RU) > n(t.en, EN) ? t.ru : t.en;
}
// "a) text" / "В. text" -> options, "2. text" -> next question, other lines continue the previous one
const ends = s => /[?:]$/.test(s);
function parse(text) {
  const out = []; let q = null, last = null;
  const abc = { lat: 'abcdefgh', cyr: 'абвгдежз' }, look = { 'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e' };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const s = raw.trim(); if (!s) continue;
    const mark = s.match(/^(?:[○◯●•◦⚪⚫☐□]\s*|[©®OОoо0]\s+)(?!\(?[A-Ha-hА-За-з][.)]\s)(.+)$/);
    if (mark && q && !q.lat && !q.cyr && (q.bul || !q.options.length) && q.options.length < MAX) { q.bul = true; q.options.push(mark[1]); last = 'o'; continue; }
    const o = s.match(/^(?:[○◯●•©OОoо0]\s*)?\(?([A-Ha-hА-ЗСа-зс])[.)](?:\s+|$)(.*)$/), num = s.match(/^(?:\d{1,3}|[lI])[.)]\s+(.*)$/);
    if (o && q) {
      const c = o[1].toLowerCase(), n = q.options.length;
      let i = abc.lat.indexOf(c);
      if (i < 0) { i = abc.cyr.indexOf(c); if (look[c] && (q.lat || i < 0)) i = abc.lat.indexOf(look[c]); q.cyr = true; } else q.lat = true;
      if (i >= n && i < MAX) {
        while (q.options.length < i) q.options.push('');           // a letter the OCR missed stays visible as an empty field
        q.options.push(o[2]); last = 'o'; continue;
      }
    }
    if (num && (!q || q.options.length || q.tail.length > 1)) { q = { q: num[1], options: [], head: [num[1]], tail: [] }; if (ends(num[1])) q.open = true; out.push(q); last = 'q'; continue; }
    if (!q) { q = { q: s, options: [], head: [s], tail: [], open: ends(s) }; out.push(q); last = 'q'; continue; }
    if (last === 'o') q.options[q.options.length - 1] = (q.options[q.options.length - 1] + ' ' + s).trim();
    else { q.q += ' ' + s; if (q.open) q.tail.push(s); else { q.head.push(s); q.open = ends(s); } }
  }
  // no letters recognised: the 2-6 lines after "...?" or "...:" are the options
  return out.map(({ q, options, head, tail }) => !options.length && tail.length >= 2 && tail.length <= MAX ? { q: head.join(' '), options: tail } : { q, options });
}
// the same question photographed twice differs in a few letters; other numbers make it another question
const plain = d => [d.q, ...d.options.map(o => o.trim()).filter(Boolean).sort()].join(' ').toLowerCase().replace(/ё/g, 'е');
function same(a, b) {
  const x = plain(a), y = plain(b); if (x === y) return true;
  const nums = s => (s.match(/[-−]?\d+(?:[.,]\d+)?/g) || []).sort().join(' ');
  if (nums(x) !== nums(y)) return false;
  const grams = s => { const t = s.replace(/[^\p{L}\p{N}=<>+*/^-]+/gu, ' ').trim(), g = new Map(); for (let i = 0; i < t.length - 2; i++) { const k = t.slice(i, i + 3); g.set(k, (g.get(k) || 0) + 1); } return g; };
  const g = grams(x), h = grams(y), n = m => [...m.values()].reduce((p, c) => p + c, 0); let c = 0;
  for (const [k, v] of g) c += Math.min(v, h.get(k) || 0);
  return n(g) + n(h) > 0 && 2 * c / (n(g) + n(h)) >= 0.88;
}
// a quiz attempt that is still running is not practice material
const LIVE = /time left|not yet answered|finish attempt|answer saved|оставшееся время|осталось времени|пока нет ответа|ответ сохранен|закончить попытку|завершить попытку/i;
const liveQuiz = text => LIVE.test(String(text || '').replace(/ё/g, 'е'));
// 0..1: how steep the sharpest edges are compared with the contrast of the photo (grey = one byte per pixel)
function sharpness(grey, w, h) {
  const hist = new Uint32Array(256), edge = new Uint32Array(256); let n = 0;
  for (const v of grey) hist[v]++;
  for (let y = 0; y < h; y++) for (let x = 1; x < w; x++) { edge[Math.abs(grey[y * w + x] - grey[y * w + x - 1])]++; n++; }
  const at = (a, total, p) => { let c = 0; for (let i = 0; i < 256; i++) { c += a[i]; if (c >= total * p) return i; } return 255; };
  const contrast = at(hist, grey.length, 0.998) - at(hist, grey.length, 0.002);
  return contrast < 12 ? 0 : Math.min(1, at(edge, n, 0.998) / contrast);
}
function problem(d) {
  const o = d.options.map(x => x.trim());
  if (d.q.trim().length < 5) return 'Write the question.';
  if (o.length < 2 || o.length > MAX) return `Give 2 to ${MAX} options.`;
  if (o.some(x => !x)) return 'One option is empty: fill it in or remove it.';
  if (new Set(o.map(x => x.toLowerCase())).size !== o.length && new Set(o).size !== o.length) return 'Two options are the same.';
  return '';
}

class Own {
  constructor(plugin) { this.p = plugin; this.chain = Promise.resolve(); this.onChange = null; }
  get a() { return this.p.app.vault.adapter; }
  async list() { return (await this.p.tasks.readJson(FILE, { items: [] })).items || []; }
  // one change of the list at a time: the form and the Gemini queue both write it
  change(fn) {
    const r = this.chain.then(async () => {
      const items = await this.list(), res = await fn(items);
      await this.p.tasks.writeJson(FILE, { items: items.filter(x => !x.gone) });
      if (this.onChange) this.onChange();
      return res;
    });
    this.chain = r.catch(() => {});
    return r;
  }
  async subjects() {
    const out = [];
    if (!(await this.a.exists('_bank'))) return out;
    for (const t of (await this.a.list('_bank')).folders) for (const s of (await this.a.list(t)).folders)
      out.push({ tri: path.posix.basename(t), code: path.posix.basename(s), name: (await this.p.tasks.readJson(s + '/_subject.json', {})).name || path.posix.basename(s) });
    return out.reverse();
  }
  bankFile(x) { return `_bank/${x.tri}/${x.code}/own.json`; }
  async saved(s) { return (await this.p.tasks.readJson(this.bankFile(s), {})).questions || []; }

  async known(s) { return [...await this.saved(s), ...(await this.list()).filter(q => q.code === s.code && q.tri === s.tri)]; }

  // ---- OCR
  ocr(png) {
    if (process.platform !== 'win32') return Promise.reject(new Error('text recognition works only on Windows; you can type the text instead'));
    const tmp = path.join(os.tmpdir(), `own-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
    fs.writeFileSync(tmp, png);
    return new Promise((resolve, reject) => {
      const pr = child.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.p.dir, 'ocr.ps1'), '-Image', tmp], { windowsHide: true });
      // OCR may take over a minute for a large/high-resolution page.  Let it
      // finish instead of killing the process and treating the image as unreadable.
      const out = [], err = [];
      pr.stdout.on('data', d => out.push(d)); pr.stderr.on('data', d => err.push(d));
      pr.on('error', reject);
      pr.on('close', code => {
        if (code) return reject(new Error(Buffer.concat(err).toString('utf8').trim().split('\n')[0] || 'text recognition was interrupted'));
        try {
          const r = JSON.parse(Buffer.concat(out).toString('utf8'));
          if (!Object.keys(r.results).length) throw new Error('Windows has no language pack for text recognition');
          resolve(bestText(r.results));
        } catch (e) { reject(e); }
      });
    }).finally(() => fs.rmSync(tmp, { force: true }));
  }

  // {live} | {questions, by: 'gemini' | 'windows', why}; jpeg = the same photo for Gemini
  async readPhoto(png, jpeg, course) {
    let text = null, ocrError = null;
    try { text = await this.ocr(png); } catch (e) { ocrError = e; }
    if (liveQuiz(text)) return { live: true };
    const g = this.p.gemini; let why = !this.p.settings.geminiKey ? 'no API key' : g.offlineUntil > Date.now() ? 'no connection' : '';
    if (!why) try {
      const pr = this.p.tasks.prompt('photo');
      const r = await g.photoNow({ system: pr.system, schema: pr.schema, est: 4000, parts: [{ data: jpeg.toString('base64'), mime: 'image/jpeg' }, { text: pr.instruction.replace('{{course}}', () => course) }] });
      if (r.quiz_in_progress) return { live: true };
      return { by: 'gemini', questions: (r.questions || []).filter(x => x && String(x.q || '').trim()).map(x => {
        const o = (x.options || []).map(s => String(s).trim()).filter(Boolean);
        return { q: String(x.q).trim(), options: o.slice(0, MAX), msg: o.length > MAX ? `The photo has ${o.length} options, only ${MAX} are kept.` : x.unclear ? 'Part of the photo was hard to read: compare it.' : '' };
      }) };
    } catch (e) { why = String(e.message).split('\n')[0].slice(0, 120); this.p.log('Gemini ✗ photo: ' + why); }
    if (text == null) throw ocrError;
    return { by: 'windows', why, questions: parse(text) };
  }

  // ---- questions
  async add(s, d) {
    const x = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), tri: s.tri, code: s.code, course: s.name, q: d.q.trim(), options: d.options.map(o => o.trim()), status: 'waiting', at: Date.now() };
    const dup = (await this.known(s)).some(q => same(q, x));
    if (dup) throw new Error('this question already exists');
    await this.change(items => { items.push(x); });
    this.p.later('own', () => this.queue(), 20000);               // several questions in a row share one request
    return x;
  }
  async queue() {
    const busy = new Set(this.p.gemini.jobs.filter(j => /^solve2?$/.test(j.type) && j.status !== 'done').flatMap(j => j.payload.ids)), by = {};
    for (const x of await this.list()) if (x.status === 'waiting' && !busy.has(x.id)) (by[x.tri + '/' + x.code] ??= []).push(x);
    for (const xs of Object.values(by)) for (let i = 0; i < xs.length; i += 10) {
      const part = xs.slice(i, i + 10);
      this.p.gemini.add('solve', 'solve:' + part[0].id + ':' + Date.now(), { ids: part.map(x => x.id), course: part[0].course }, 1);
    }
  }
  async build(job, fill) {
    const want = new Set(job.payload.ids), xs = (await this.list()).filter(x => want.has(x.id) && x.status === 'waiting');
    if (!xs.length) return { skip: 'these questions are gone or answered' };
    const pr = this.p.tasks.prompt(job.type === 'solve' ? 'solve' : 'check');
    const text = xs.map((x, i) => `${i + 1}. ${x.q}\n${x.options.map((o, k) => `${L[k]}) ${o}`).join('\n')}`).join('\n\n');
    job.payload.sent = xs.map(x => x.id);
    return { system: pr.system, schema: pr.schema, est: Math.ceil(text.length / 3) + 1500, parts: [{ text: fill(pr.instruction, { course: job.payload.course, questions: text }) }] };
  }
  async finish(job, data) {
    const sent = job.payload.sent || job.payload.ids, by = new Map((data.answers || []).map(a => [sent[+a.n - 1], a]));
    if (sent.some(id => !by.has(id))) throw new Error('not every question was answered');
    const pick = (x, a) => { const k = L.indexOf(String(a.choice || '').trim().toUpperCase()[0]); return k >= 0 && k < x.options.length ? k : null; };
    const next = [], ready = [];
    await this.change(items => {
      for (const x of items) {
        const a = by.get(x.id); if (!a || x.status !== 'waiting') continue;
        const k = pick(x, a);
        if (job.type === 'solve') { if (k == null) x.status = 'ask'; else { x.first = k; x.why = String(a.why || '').trim(); x.model = job.model; next.push(x.id); } }
        else if (k == null || k !== x.first) { x.status = 'ask'; delete x.first; delete x.why; }
        else ready.push(x);
      }
    });
    if (next.length) this.p.gemini.add('solve2', 'solve2:' + next[0] + ':' + Date.now(), { ids: next, course: job.payload.course }, 1);
    if (job.type === 'solve2') {
      if (ready.length) await this.store(ready.map(x => ({ x, answer: x.options[x.first], why: x.why, src: 'answer by Gemini, solved twice' })));
      const ask = sent.length - ready.length;
      new this.p.Notice(`Own questions: ${ready.length} added to the drill${ask ? `, ${ask} waiting for your answer` : ''}. Reload the drill page.`, 12000);
    }
  }
  // the student marks the answer: Gemini was not sure, or there is no connection
  async mark(id, k) {
    const x = (await this.list()).find(x => x.id === id); if (!x) return;
    await this.store([{ x, answer: x.options[k], why: '', src: 'answer marked by hand' }]);
  }
  async store(list) {
    // LaTeX of the explanation is checked like in every other Gemini answer; the student's own text is never dropped
    const qs = [];
    for (const { x, answer, why, src } of list) {
      let q = { q: x.q, options: x.options, answer, why };
      if (why && x.options.length > 2) { const r = await this.p.tasks.vet('own-' + x.id, [q]); q = r.questions[0] || { ...q, why: /\\/.test(why) ? '' : why }; }
      else if (/\\/.test(why)) q.why = '';
      qs.push({ x, q: { q: q.q, options: q.options, answer: q.answer, why: q.why, src } });
    }
    await this.change(async items => {
      for (const { x, q } of qs) {
        const it = items.find(i => i.id === x.id); if (!it) continue;                 // deleted meanwhile
        const f = this.bankFile(x), m = await this.p.tasks.readJson(f, { title: 'Own questions', week: null, kind: 'own', source: 'own', questions: [] });
        m.questions.push(q); await this.p.tasks.writeJson(f, m); it.gone = true;
      }
    });
    await this.p.engine('drill');
    if (this.p.settings.autoTranslate) await this.p.queueTranslations();
    this.p.later('link', () => this.p.index.linkQuestions(), 20000);
  }
  remove(id) { return this.change(items => { const x = items.find(x => x.id === id); if (x) x.gone = true; }); }
  async removeSaved(s, text) {
    await this.change(async () => {
      const f = this.bankFile(s), m = await this.p.tasks.readJson(f, null); if (!m) return;
      m.questions = m.questions.filter(q => q.q !== text);
      if (m.questions.length) await this.p.tasks.writeJson(f, m); else await this.a.remove(f);
    });
    this.p.later('drill', () => this.p.engine('drill'), 3000);
  }
}

module.exports = function (obsidian) {
const { Component, Notice } = obsidian;

// a section of the main tab (PanelView); it keeps its element, so redrawing the tab does not lose the drafts
class OwnSection extends Component {
  constructor(plugin, el) { super(); this.plugin = plugin; this.contentEl = el; this.drafts = []; }
  onload() { this.open().catch(e => this.contentEl.setText('Own questions: ' + e.message)); }
  async open() {
    const c = this.contentEl, own = this.plugin.own; c.empty(); c.addClass('sp-own'); const b = this.plugin.section(c, 'Own questions', 'list-plus');
    this.subs = await own.subjects();
    if (!this.subs.length) { b.createDiv({ text: 'The question bank needs at least one subject first.' }); return; }
    const bar = b.createDiv('sp-row sp-wrap');
    this.sel = bar.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Subject' } });
    this.subs.forEach((s, i) => this.sel.createEl('option', { value: String(i), text: `${s.code} (${s.tri})` }));
    this.sel.onchange = () => this.refresh();
    const file = b.createEl('input', { type: 'file', attr: { accept: 'image/png,image/jpeg,image/webp,image/bmp', multiple: 'true', hidden: 'true' } });
    file.onchange = async () => { const fs = [...file.files]; file.value = ''; await this.readAll(fs); };
    bar.createEl('button', { text: 'Choose photos', cls: 'mod-cta' }).onclick = () => file.click();
    bar.createEl('button', { text: 'Type a question' }).onclick = () => { this.drafts.unshift({ q: '', options: ['', '', '', ''] }); this.drawDrafts(); };
    this.info = b.createDiv({ cls: 'sp-muted', text: 'Photos of your notes, a textbook or a problem sheet: choose them, drop them here or paste with Ctrl+V. Gemini reads and solves them, so the photo is sent to Google; without a connection Windows reads the text here. The plugin does not keep the photo.' });
    this.box = b.createDiv(); this.lists = b.createDiv();
    this.registerDomEvent(c, 'paste', e => { const f = [...(e.clipboardData?.files || [])].filter(imageFile); if (f.length) { e.preventDefault(); this.readAll(f); } });
    this.registerDomEvent(c, 'dragover', e => e.preventDefault());
    this.registerDomEvent(c, 'drop', e => { e.preventDefault(); this.readAll([...e.dataTransfer.files].filter(imageFile)); });
    c.tabIndex = -1;
    own.onChange = () => this.refresh();
    await this.refresh();
  }
  onunload() { this.plugin.own.onChange = null; }
  sub() { return this.subs[+this.sel.value]; }
  // the photo upright, on white: a big PNG for the OCR, a smaller JPEG for Gemini
  async image(blob, side, type) {
    const b = await createImageBitmap(blob), k = Math.min(type === 'image/jpeg' ? 1 : 3, side / Math.max(b.width, b.height));
    const cv = document.createElement('canvas'); cv.width = Math.round(b.width * k); cv.height = Math.round(b.height * k);
    const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, cv.width, cv.height); b.close();
    return Buffer.from(await (await new Promise(r => cv.toBlob(r, type, 0.92))).arrayBuffer());
  }
  // sharpness at the size of the photo itself (at most 1600 px): enlarging would blur every edge
  async sharp(blob) {
    const b = await createImageBitmap(blob), k = Math.min(1, 1600 / Math.max(b.width, b.height)), w = Math.max(2, Math.round(b.width * k)), h = Math.max(1, Math.round(b.height * k));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const g = cv.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, w, h); b.close();
    const d = g.getImageData(0, 0, w, h).data, grey = new Uint8Array(w * h);
    for (let i = 0; i < grey.length; i++) grey[i] = (d[4 * i] * 77 + d[4 * i + 1] * 150 + d[4 * i + 2] * 29) >> 8;
    return sharpness(grey, w, h);
  }
  readAll(files, force) {
    const r = (this.reading || Promise.resolve()).then(() => this.readBatch(files, force));
    this.reading = r.catch(e => { this.info.setText('Could not read the photos: ' + e.message); });
    return this.reading;
  }
  async readBatch(files, force) {
    if (!files.length) return;
    const own = this.plugin.own, blurred = [], notes = []; let found = 0, dups = 0, live = 0, none = 0, local = 0, sent = 0, why = ''; const s = this.sub();
    for (const [i, f] of files.entries()) {
      this.info.setText(`Reading photo ${i + 1} of ${files.length}…`);
      try {
        // Sharpness is useful feedback, but it must not prevent a user from adding
        // a photo: OCR or Gemini can still read many images this heuristic rates low.
        if (!force && await this.sharp(f) < SHARP) blurred.push(f);
        const r = await own.readPhoto(await this.image(f, 2600, 'image/png'), await this.image(f, 2000, 'image/jpeg'), s.name);
        if (r.live) { live++; continue; }
        if (r.by === 'windows') { local++; why = r.why; }
        const qs = r.questions, known = await own.known(s); if (!qs.length) { none++; continue; }
        for (const d of qs) {
          if (known.some(k => same(k, d)) || this.drafts.some(k => same(k, d))) { dups++; continue; }
          if (r.by === 'gemini' && !d.msg && !problem(d)) {
            try { await own.add(s, d); sent++; found++; } catch (e) { if (/already exists/.test(e.message)) dups++; else throw e; }
            continue;
          }
          this.drafts.push({ q: d.q, options: d.options.length ? d.options : ['', '', ''], msg: d.msg }); found++;
        }
      } catch (e) { notes.push(`${f.name || 'photo'}: ${e.message}`); }
    }
    this.info.setText([`Questions found: ${found}.`, sent && `Sent to Gemini for solving: ${sent}. They appear in the drill once two solutions agree.`,
      found > sent && `To check in the form below: ${found - sent}.`,
      local && `Read by Windows instead of Gemini (${why}): ${local}. Check the options.`,
      dups && `Repeated questions skipped: ${dups}.`, none && `Photos without questions: ${none}.`, live && `Photos of a quiz in progress skipped: ${live}.`,
      blurred.length && `These photos may be blurred, so check their text carefully: ${blurred.map(f => f.name || 'photo').join(', ')}.`, ...notes].filter(Boolean).join(' '));
    this.drawDrafts();
  }
  // every complete draft goes to Gemini; the others stay in the form with the reason
  async addAll() {
    const s = this.sub(); let n = 0;
    for (const d of [...this.drafts]) {
      d.msg = problem(d); if (d.msg) continue;
      try { await this.plugin.own.add(s, d); this.drafts.splice(this.drafts.indexOf(d), 1); n++; } catch (e) { d.msg = 'Not added: ' + e.message; }
    }
    this.info.setText(`Sent to Gemini: ${n}.${this.drafts.length ? ` Still to correct: ${this.drafts.length}.` : ''} Each question appears in the drill once two solutions agree.`);
    this.drawDrafts();
  }
  drawDrafts() {
    this.box.empty();
    if (this.drafts.length > 1) this.box.createEl('button', { text: `Add all complete questions (${this.drafts.filter(d => !problem(d)).length})`, cls: 'mod-cta' }).onclick = e => { e.target.disabled = true; this.addAll(); };
    for (const d of this.drafts) {
      const card = this.box.createDiv('sp-hit sp-draft');
      const q = card.createEl('textarea', { attr: { rows: '3', placeholder: 'Question. Formulas: \\(x^2\\)', 'aria-label': 'Question' } }); q.value = d.q; q.oninput = () => { d.q = q.value; };
      d.options.forEach((o, i) => {
        const r = card.createDiv('sp-row'); r.createSpan({ cls: 'sp-n', text: L[i] });
        const inp = r.createEl('input', { type: 'text', attr: { 'aria-label': 'Option ' + L[i] } }); inp.value = o; inp.toggleClass('is-empty', !o.trim());
        inp.oninput = () => { d.options[i] = inp.value; inp.toggleClass('is-empty', !inp.value.trim()); };
        r.createEl('button', { text: '×', attr: { 'aria-label': 'Remove option ' + L[i] } }).onclick = () => { d.options.splice(i, 1); this.drawDrafts(); };
      });
      const row = card.createDiv('sp-row sp-wrap');
      if (d.options.length < MAX) row.createEl('button', { text: '+ option' }).onclick = () => { d.options.push(''); this.drawDrafts(); };
      const msg = createSpan({ cls: 'sp-muted', text: d.msg || '' });
      row.createEl('button', { text: 'Add', cls: 'mod-cta' }).onclick = async e => {
        const bad = problem(d); if (bad) { msg.setText(bad); return; }
        e.target.disabled = true;
        try { await this.plugin.own.add(this.sub(), d); this.drafts.splice(this.drafts.indexOf(d), 1); this.drawDrafts(); }
        catch (err) { msg.setText('Not added: ' + err.message); e.target.disabled = false; }
      };
      row.createEl('button', { text: 'Discard' }).onclick = () => { this.drafts.splice(this.drafts.indexOf(d), 1); this.drawDrafts(); };
      row.appendChild(msg);
    }
  }
  async refresh() {
    const own = this.plugin.own, s = this.sub(), items = (await own.list()).filter(x => x.tri === s.tri && x.code === s.code), saved = await own.saved(s);
    if (s !== this.sub()) return;
    this.lists.empty();
    const sec = (t, n) => { if (n) this.lists.createEl('h4', { text: `${t}: ${n}` }); };
    const del = (r, fn) => { r.createEl('button', { text: 'Delete' }).onclick = fn; };
    const choose = (d, x) => x.options.forEach((o, k) => { d.createEl('button', { cls: 'sp-pick', text: `${L[k]}) ${o}` }).onclick = () => own.mark(x.id, k).catch(e => new Notice('Not saved: ' + e.message)); });
    const ask = items.filter(x => x.status === 'ask'), wait = items.filter(x => x.status !== 'ask');
    sec('Gemini is not sure, mark the right answer', ask.length);
    for (const x of ask) { const d = this.lists.createDiv('sp-hit'); d.createDiv({ text: x.q }); choose(d, x); del(d.createDiv('sp-row'), () => own.remove(x.id)); }
    sec('Waiting for Gemini', wait.length);
    for (const x of wait) {
      const d = this.lists.createDiv('sp-hit'); d.createDiv({ text: x.q }); const r = d.createDiv('sp-row');
      r.createEl('button', { text: 'Mark the answer myself' }).onclick = e => { e.target.remove(); choose(d.createDiv(), x); }; del(r, () => own.remove(x.id));
    }
    sec('In the drill', saved.length);
    for (const q of saved) { const d = this.lists.createDiv('sp-hit'); d.createDiv({ text: q.q }); del(d.createDiv('sp-row'), () => own.removeSaved(s, q.q)); }
  }
}
return { Own, OwnSection };
};
Object.assign(module.exports, { parse, rows, bestText, problem, same, liveQuiz, sharpness });
