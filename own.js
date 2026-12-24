/* The student's own questions: typed in, or read from a photo with the OCR of Windows (ocr.ps1, offline).
 *
 *  draft    photo -> OCR lines -> question + options, corrected by the student in the form
 *  waiting  .moodlecanvas/own.json; Gemini chooses the right option and explains it (job "solve"), then a second
 *           request solves the question again without seeing that answer (job "solve2", prompt "check")
 *  bank     both agree -> _bank/<T>/<CODE>/own.json (kind "own"); otherwise the student marks the answer
 * The tab never shows Gemini's answer: the student meets it in the drill, after answering. Photos are not kept.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const child = require('child_process');

const L = 'ABCDEFGH', FILE = '.moodlecanvas/own.json', MAX = 6;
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
function parse(text) {
  const out = []; let q = null, last = null;
  const abc = { lat: 'abcdefgh', cyr: 'абвгдежз' }, look = { 'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e' };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const s = raw.trim(); if (!s) continue;
    const o = s.match(/^(?:[○◯●•©]\s*)?\(?([A-Ha-hА-ЗСа-зс])[.)](?:\s+|$)(.*)$/), num = s.match(/^(?:\d{1,3}|[lI])[.)]\s+(.*)$/);
    if (o && q) {
      const c = o[1].toLowerCase(), n = q.options.length;
      let i = abc.lat.indexOf(c);
      if (i < 0) { i = abc.cyr.indexOf(c); if (look[c] && (q.lat || i < 0)) i = abc.lat.indexOf(look[c]); } else q.lat = true;
      if (i >= n && i < MAX) {
        while (q.options.length < i) q.options.push('');           // a letter the OCR missed stays visible as an empty field
        q.options.push(o[2]); last = 'o'; continue;
      }
    }
    if (num && (!q || q.options.length)) { q = { q: num[1], options: [] }; out.push(q); last = 'q'; continue; }
    if (!q) { q = { q: s, options: [] }; out.push(q); last = 'q'; continue; }
    if (last === 'o') q.options[q.options.length - 1] = (q.options[q.options.length - 1] + ' ' + s).trim(); else q.q += ' ' + s;
  }
  return out.map(({ q, options }) => ({ q, options }));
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

  // ---- OCR
  ocr(png) {
    if (process.platform !== 'win32') return Promise.reject(new Error('text recognition works only on Windows; you can type the text instead'));
    const tmp = path.join(os.tmpdir(), `own-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
    fs.writeFileSync(tmp, png);
    return new Promise((resolve, reject) => {
      const pr = child.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.p.dir, 'ocr.ps1'), '-Image', tmp], { windowsHide: true });
      const out = [], err = [], timer = setTimeout(() => pr.kill(), 60000);
      pr.stdout.on('data', d => out.push(d)); pr.stderr.on('data', d => err.push(d));
      pr.on('error', reject);
      pr.on('close', code => {
        clearTimeout(timer);
        if (code) return reject(new Error(Buffer.concat(err).toString('utf8').trim().split('\n')[0] || 'text recognition was interrupted'));
        try {
          const r = JSON.parse(Buffer.concat(out).toString('utf8'));
          if (!Object.keys(r.results).length) throw new Error('Windows has no language pack for text recognition');
          resolve(bestText(r.results));
        } catch (e) { reject(e); }
      });
    }).finally(() => fs.rmSync(tmp, { force: true }));
  }

  // ---- questions
  async add(s, d) {
    const x = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), tri: s.tri, code: s.code, course: s.name, q: d.q.trim(), options: d.options.map(o => o.trim()), status: 'waiting', at: Date.now() };
    const dup = (await this.saved(s)).some(q => q.q === x.q) || (await this.list()).some(q => q.q === x.q && q.code === x.code && q.tri === x.tri);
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
const { ItemView, Notice } = obsidian;
const OWN_VIEW = 'study-pipeline-own';

class OwnView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.drafts = []; }
  getViewType() { return OWN_VIEW; }
  getDisplayText() { return 'Own questions'; }
  getIcon() { return 'list-plus'; }
  async onOpen() {
    const c = this.contentEl, own = this.plugin.own; c.empty(); c.addClass('sp-own');
    this.subs = await own.subjects();
    if (!this.subs.length) { c.createDiv({ text: 'The question bank needs at least one subject first.' }); return; }
    const bar = c.createDiv('sp-row sp-wrap');
    this.sel = bar.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Subject' } });
    this.subs.forEach((s, i) => this.sel.createEl('option', { value: String(i), text: `${s.code} (${s.tri})` }));
    this.sel.onchange = () => this.refresh();
    const file = c.createEl('input', { type: 'file', attr: { accept: 'image/png,image/jpeg,image/webp,image/bmp', multiple: 'true', hidden: 'true' } });
    file.onchange = async () => { const fs = [...file.files]; file.value = ''; for (const f of fs) await this.read(f); };
    bar.createEl('button', { text: 'Choose photos', cls: 'mod-cta' }).onclick = () => file.click();
    bar.createEl('button', { text: 'Type a question' }).onclick = () => { this.drafts.unshift({ q: '', options: ['', '', '', ''] }); this.drawDrafts(); };
    this.info = c.createDiv({ cls: 'sp-muted', text: 'Photos of your notes, a textbook or a problem sheet: choose them, drop them here or paste with Ctrl+V. The text is read on this computer and the photo is not kept.' });
    this.box = c.createDiv(); this.lists = c.createDiv();
    this.registerDomEvent(c, 'paste', e => { const f = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/')); if (f.length) { e.preventDefault(); (async () => { for (const x of f) await this.read(x); })(); } });
    this.registerDomEvent(c, 'dragover', e => e.preventDefault());
    this.registerDomEvent(c, 'drop', e => { e.preventDefault(); (async fs => { for (const x of fs) await this.read(x); })([...e.dataTransfer.files].filter(f => f.type.startsWith('image/'))); });
    c.tabIndex = -1; c.focus();
    own.onChange = () => this.refresh();
    await this.refresh();
  }
  async onClose() { this.plugin.own.onChange = null; }
  sub() { return this.subs[+this.sel.value]; }
  // the photo as PNG: upright, on white, big enough for the OCR
  async png(blob) {
    const b = await createImageBitmap(blob), k = Math.min(3, Math.max(0.2, 2600 / Math.max(b.width, b.height)));
    const cv = document.createElement('canvas'); cv.width = Math.round(b.width * k); cv.height = Math.round(b.height * k);
    const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, cv.width, cv.height); b.close();
    return Buffer.from(await (await new Promise(r => cv.toBlob(r, 'image/png'))).arrayBuffer());
  }
  async read(blob) {
    this.info.setText('Reading the photo…');
    try {
      const found = parse(await this.plugin.own.ocr(await this.png(blob)));
      if (!found.length) { this.info.setText('No text found. Try a closer, straighter photo.'); return; }
      this.drafts.unshift(...found.map(d => ({ q: d.q, options: d.options.length ? d.options : ['', '', ''] })));
      this.info.setText(`Questions found: ${found.length}. Compare them with the photo: formulas and short options (0, 1, x) are often misread.`);
      this.drawDrafts();
    } catch (e) { this.info.setText('Could not read the photo: ' + e.message); }
  }
  drawDrafts() {
    this.box.empty();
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
      const msg = createSpan({ cls: 'sp-muted' });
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
return { Own, OwnView, OWN_VIEW };
};
Object.assign(module.exports, { parse, rows, bestText, problem });
