/* illudBrekana: Moodle -> notes -> canvases -> weeks -> question bank -> drill, in one Obsidian plugin.
 *
 *  Moodle      a Moodle tab inside Obsidian (webview, your own sign-in) crawls courses and downloads files
 *  Engine      Python steps bundled in ./engine (links, local extraction + slide images, Gemini chunking,
 *              canvas layout, week split, question bank -> offline drill)
 *  Gemini      free-tier API: reads/format lectures into canvas notes, writes test questions, formats notes,
 *              names weeks. A persistent queue spreads requests over the enabled models by their
 *              RPM / TPM / RPD limits and waits for the daily reset (midnight Pacific) when quota runs out.
 *  Obsidian    measures every canvas note's exact auto-fit height, exports canvases to PNG.
 */
'use strict';
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, requestUrl, TFile, setIcon } = require('obsidian');
const path = require('path');
const fs = require('fs');
const child = require('child_process');

const SEARCH_VIEW = 'study-pipeline-search';
let Index, SearchView;          // from search.js, loaded in onload (it needs the Obsidian API passed in)
let OwnSection;           // from own.js
const MOODLE_VIEW = 'study-pipeline-moodle';
const PANEL_VIEW = 'study-pipeline-panel';
const STATE = '.moodlecanvas';
const AI = STATE + '/ai';
const TEXT_EXT = /\.[A-Za-z0-9]{1,5}$/;

const DEFAULTS = {
  moodleUrl: '',                // your Moodle, e.g. https://lms.example.edu/
  python: 'python',
  selected: [],                 // course ids to sync
  geminiKey: '',
  transport: 'auto',            // auto | interactions | generate
  apiRevision: '2026-05-20',
  // Free-tier numbers (AI Studio, Oct–Nov 2026). They change per project: check
  // https://aistudio.google.com/rate-limit and edit here. 429 answers also teach the queue.
  models: [
    { id: 'gemini-3.5-flash-lite', role: 'bulk', rpm: 15, tpm: 250000, rpd: 500, enabled: true },
    { id: 'gemini-3.1-flash-lite', role: 'bulk', rpm: 15, tpm: 250000, rpd: 500, enabled: true },
    { id: 'gemini-3.8-flash', role: 'quality', rpm: 5, tpm: 250000, rpd: 20, enabled: true },
    { id: 'gemini-3.6-flash', role: 'quality', rpm: 5, tpm: 250000, rpd: 20, enabled: true },
    { id: 'gemini-4-hydrogen', role: 'quality', rpm: 5, tpm: 250000, rpd: 20, enabled: false },
  ],
  roles: { read: 'quality', questions: 'quality', answer: 'quality', review: 'quality', check: 'quality', solve: 'quality', solve2: 'quality', photo: 'bulk', translate: 'bulk', format: 'bulk', topics: 'bulk' },
  autoIndex: true,              // keep the local search index (bge-m3 embeddings) up to date
  embedPython: '',              // Python with torch + sentence-transformers (default ~/.study-pipeline/venv)
  autoFit: true,                // fit heights + re-layout whenever Gemini notes rebuild a course
  maxParallel: 3,
  pagesPerChunk: 12,
  questionsPerWeek: 25,
  autoRead: true,               // queue Gemini reading for every synced file
  autoQuestions: true,          // queue questions for every fully read week
  autoTranslate: true,          // translate new drill questions (ru <-> en); a subject opts out with "translate": false in _subject.json
  autoTopics: true,             // queue week names for weeks without a topic
  paused: false,
  folded: {},                   // folded sections of the main tab
  usage: {},                    // model -> { day, count, cooldownUntil, exhaustedDay, disabledDay }
};

// ---------------------------------------------------------------- helpers
const sleep = ms => new Promise(r => setTimeout(r, ms));
function san(s, limit = 90) {               // same rules as engine/studyengine/util.py
  s = String(s || '').replace(/"/g, "'").replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  if (s.length > limit) {
    const m = s.match(/(\.[^.]{1,5})$/);
    s = m ? s.slice(0, limit - m[1].length).replace(/[ .]+$/, '') + m[1] : s.slice(0, limit);
  }
  return s.replace(/[ .]+$/, '') || '_';
}
function ptDay(t = Date.now()) {            // quota day (resets at midnight Pacific)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(t));
}
function nextResetMs() {
  let t = Date.now(); const d = ptDay(t);
  // step forward in 10-minute slices until the Pacific date changes (DST-safe, cheap)
  let step = 10 * 60000; while (ptDay(t) === d) t += step;
  t -= step; step = 60000; while (ptDay(t) === d) t += step;
  return t;
}
function trimester(category) { const m = String(category || '').match(/(\d+)/); return m ? 'T' + m[1] : 'T0'; }
function fill(tpl, vars) { return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] != null ? String(vars[k]) : ''); }
// fingerprint of a question text, the same as qhash in engine/drill-template.html
function qhash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
// the text that identifies a question, the same as ident in the drill and in bank.py
const ident = q => q.q + (q.type === 'mask' ? '\n' + q.text : q.type === 'order' ? '\n' + q.steps.join('\n') : '');
const langOf = q => /[А-Яа-яЁё]{3}/.test(q.q) ? 'ru' : 'en';
const withTypes = d => [...(d.questions || []), ...(d.masks || []).map(x => ({ ...x, type: 'mask' })), ...(d.orders || []).map(x => ({ ...x, type: 'order' }))];
const typedCount = n => `${Math.max(1, Math.round(n / 5))}-${Math.max(2, Math.round(n / 3))}`;
// a question as plain text for Gemini, and the letters of the right answer; steps are listed in an order that depends only on their text
function asTask(q) {
  const L = 'ABCDEFGH', list = o => o.map((x, k) => `${L[k]}) ${x}`).join('\n');
  if (q.type === 'mask') return { text: `${q.q}\n${q.text}\n` + q.blanks.map((b, i) => `Blank ${i + 1}:\n${list(b.options)}`).join('\n'), key: q.blanks.map(b => L[b.options.indexOf(b.answer)]).join('') };
  if (q.type === 'order') {
    const s = q.steps.map((x, i) => [qhash(x), i]).sort((a, b) => a[0] < b[0] ? -1 : 1).map(x => x[1]);
    return { text: `${q.q}\nSteps to put in order:\n${list(s.map(i => q.steps[i]))}`, key: q.steps.map((_, i) => L[s.indexOf(i)]).join('') };
  }
  return { text: `${q.q}\n${list(q.options)}`, key: L[q.options.indexOf(q.answer)] };
}
// what the student chose: an option index, or "1.0.2" for blanks and steps
function chosenText(q, k) {
  const n = String(k).split('.').map(Number);
  if (q.type === 'mask') return q.blanks.map((b, i) => `[_${i + 1}_] = ${b.options[n[i]] || '?'}`).join('; ');
  if (q.type === 'order') return n.map(i => q.steps[i]).filter(Boolean).join(' -> ');
  return q.options[n[0]];
}
function parseJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}'), cut = a >= 0 && b > a ? t.slice(a, b + 1) : t;
  // LaTeX with single backslashes is not JSON ("\(x\)", "\sigma"): double the ones that start no valid escape
  const fixed = x => x.replace(/\\(?:\\|["/bfnrt]|u[0-9a-fA-F]{4}|)/g, m => m === '\\' ? '\\\\' : m);
  let err;
  for (const x of [t, cut, fixed(cut)]) try { return JSON.parse(x); } catch (e) { err = err || e; }
  throw err;
}

// ---------------------------------------------------------------- Moodle tab (webview)
class MoodleView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.web = null; this.ready = null; }
  getViewType() { return MOODLE_VIEW; }
  getDisplayText() { return 'Moodle'; }
  getIcon() { return 'graduation-cap'; }
  async onOpen() {
    const c = this.contentEl; c.empty(); c.addClass('sp-moodle');
    const bar = c.createDiv('sp-bar');
    const url = bar.createEl('input', { type: 'text', value: this.plugin.settings.moodleUrl });
    bar.createEl('button', { text: '←' }).onclick = () => this.web && this.web.goBack();
    bar.createEl('button', { text: '⟳' }).onclick = () => this.web && this.web.reload();
    bar.createEl('button', { text: 'Go' }).onclick = () => this.web && this.web.loadURL(url.value);
    this.status = bar.createSpan({ cls: 'sp-muted', text: '' });
    const w = this.web = document.createElement('webview');
    w.setAttribute('partition', 'persist:study-pipeline');
    w.setAttribute('src', this.plugin.settings.moodleUrl || 'about:blank');
    if (!this.plugin.settings.moodleUrl) new Notice('illudBrekana: set your Moodle URL in Settings → illudBrekana → Setup');
    w.addClass('sp-webview');
    c.appendChild(w);
    this.ready = new Promise(res => w.addEventListener('dom-ready', res, { once: true }));
    w.addEventListener('did-navigate', e => { url.value = e.url; });
    w.addEventListener('did-stop-loading', () => this.checkSignIn());
  }
  async exec(code) { await this.ready; return this.web.executeJavaScript(code, true); }
  async inject() {
    const src = fs.readFileSync(path.join(this.plugin.dir, 'crawler.js'), 'utf8');
    await this.exec(src);
  }
  async checkSignIn() {
    try { await this.inject(); const ok = await this.exec('window.__sp.signedIn()');
      this.status.setText(ok ? 'signed in' : 'not signed in: sign in on this page'); return ok;
    } catch (e) { this.status.setText(''); return false; }
  }
}

// ---------------------------------------------------------------- control panel
class PanelView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; }
  getViewType() { return PANEL_VIEW; }
  getDisplayText() { return 'illudBrekana'; }
  getIcon() { return 'workflow'; }
  async onOpen() { this.render(); this.timer = window.setInterval(() => this.refresh(), 2000); }
  async onClose() { window.clearInterval(this.timer); }
  render() {
    const p = this.plugin, c = this.contentEl; c.empty(); c.addClass('sp-panel');
    const sec = (t, icon) => p.section(c.createDiv('sp-sec'), t, icon);
    const btn = (el, t, fn, tip) => { const b = el.createEl('button', { text: t }); if (tip) b.title = tip; b.onclick = () => fn(); return b; };

    const m = sec('Moodle', 'graduation-cap');
    const row = m.createDiv('sp-row');
    btn(row, 'Open Moodle tab', () => p.openMoodle());
    btn(row, 'List courses', () => p.listCourses().then(() => this.render()));
    const list = m.createDiv('sp-courses');
    for (const c2 of p.courseList || []) {
      const l = list.createEl('label');
      const cb = l.createEl('input', { type: 'checkbox' }); cb.checked = p.settings.selected.includes(c2.id);
      cb.onchange = () => { const s = new Set(p.settings.selected); cb.checked ? s.add(c2.id) : s.delete(c2.id); p.settings.selected = [...s]; p.saveSettings(); };
      l.appendText(` ${c2.fullname.split(' | ')[0]} `); l.createSpan({ cls: 'sp-muted', text: c2.category });
    }
    if (!(p.courseList || []).length) list.createDiv({ cls: 'sp-muted', text: `Selected: ${p.settings.selected.join(', ') || 'none'} — sign in in the Moodle tab, then List courses.` });
    const mr = m.createDiv('sp-row sp-wrap');
    btn(mr, 'Sync selected & run everything', () => p.runAll(), 'download new files, extract, queue Gemini, build canvases, fit heights, split weeks, build drill, update search');
    btn(mr, 'Search / ask', () => p.openSearch(), 'semantic search over the materials; ask Gemini');
    m.createDiv({ cls: 'sp-muted', text: 'Single steps and one-time setup: Settings → illudBrekana.' });

    if (!this.own) this.own = this.addChild(new OwnSection(p, createDiv('sp-sec')));
    c.appendChild(this.own.contentEl);

    const g = sec('Gemini', 'sparkles');
    this.gStat = g.createDiv('sp-gstat');
    const r3 = g.createDiv('sp-row sp-wrap');
    btn(r3, p.settings.paused ? 'Resume queue' : 'Pause queue', () => { p.settings.paused = !p.settings.paused; p.saveSettings(); this.render(); });
    btn(r3, 'Retry failed', () => { p.gemini.retryFailed(); this.refresh(); });
    btn(r3, 'Clear done', () => { p.gemini.clearDone(); this.refresh(); });

    const lg = sec('Log', 'scroll-text');
    this.logEl = lg.createEl('pre', { cls: 'sp-log' });
    this.refresh();
  }
  refresh() {
    const p = this.plugin;
    if (this.logEl) { this.logEl.setText(p.logLines.slice(-300).join('\n')); this.logEl.scrollTop = this.logEl.scrollHeight; }
    if (this.gStat) {
      const st = p.gemini.stats();
      this.gStat.empty();
      this.gStat.createDiv({ text: `${p.settings.geminiKey ? '' : '⚠ no API key (Settings → illudBrekana). '}Queue: ${st.pending} waiting · ${st.running} running · ${st.done} done · ${st.error} failed${p.settings.paused ? ' · PAUSED' : ''}` });
      if (st.byType) this.gStat.createDiv({ cls: 'sp-muted', text: Object.entries(st.byType).map(([k, v]) => `${k}: ${v}`).join(' · ') });
      for (const m of st.models) {
        const d = this.gStat.createDiv('sp-model');
        d.createSpan({ text: m.id });
        const bar = d.createDiv('sp-meter'); bar.createDiv({ attr: { style: `width:${Math.min(100, m.count / m.rpd * 100)}%` } });
        d.createSpan({ cls: 'sp-muted', text: `${m.count}/${m.rpd} today · ${m.state}` });
      }
      if (st.wait) this.gStat.createDiv({ cls: 'sp-muted', text: st.wait });
      const ix = p.index.stats(); if (ix.chunks) this.gStat.createDiv({ cls: 'sp-muted', text: 'Search index: ' + ix.vectors + ' / ' + ix.chunks + ' fragments embedded' });
    }
  }
}

// ---------------------------------------------------------------- Gemini queue + scheduler
class Gemini {
  constructor(plugin) {
    this.p = plugin; this.jobs = []; this.windows = {}; this.running = 0; this.dirty = false;
    this.qpath = AI + '/queue.json';
  }
  get s() { return this.p.settings; }
  async load() {
    try { this.jobs = JSON.parse(await this.p.app.vault.adapter.read(this.qpath)); } catch (e) { this.jobs = []; }
    this.jobs.forEach(j => { if (j.status === 'running') j.status = 'pending'; });
  }
  async save() {
    await this.p.ensureDir(AI);
    await this.p.app.vault.adapter.write(this.qpath, JSON.stringify(this.jobs));
  }
  add(type, key, payload, priority = 5, units = 1) {
    const ex = this.jobs.find(j => j.key === key);
    if (ex) { if (ex.status === 'error') { ex.status = 'pending'; ex.tries = 0; } return false; }
    this.jobs.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type, key, payload,
      priority, units, status: 'pending', tries: 0, created: Date.now() });
    this.dirty = true; return true;
  }
  retryFailed() { this.jobs.forEach(j => { if (j.status === 'error') { j.status = 'pending'; j.tries = 0; j.err = ''; } }); this.dirty = true; }
  clearDone() { this.jobs = this.jobs.filter(j => j.status !== 'done'); this.dirty = true; }
  use(id) {
    const u = this.s.usage[id] = this.s.usage[id] || {};
    if (u.day !== ptDay()) { u.day = ptDay(); u.count = 0; }
    return u;
  }
  win(id) { return this.windows[id] = this.windows[id] || { starts: [], tokens: [] }; }
  modelState(m, est = 0, units = 1) {
    const u = this.use(m.id), now = Date.now(), w = this.win(m.id), today = ptDay();
    if (!m.enabled) return 'off';
    if (u.disabledDay === today) return 'not available on this key today';
    if (u.exhaustedDay === today || u.count >= m.rpd) return 'daily limit reached';
    if (u.count + units > m.rpd) return 'not enough left today';
    if (u.cooldownUntil > now) return `cooling ${Math.ceil((u.cooldownUntil - now) / 1000)}s`;
    w.starts = w.starts.filter(t => now - t < 60000); w.tokens = w.tokens.filter(x => now - x.t < 60000);
    if (w.starts.length + units > m.rpm) return 'minute limit';
    const gap = 60000 / m.rpm;            // spread requests evenly over the minute
    if (w.starts.length && now - w.starts[w.starts.length - 1] < gap) return 'spacing';
    const used = w.tokens.reduce((a, x) => a + x.n, 0);
    if (used + est > m.tpm) return 'token limit';
    return 'ready';
  }
  stats() {
    const c = { pending: 0, running: 0, done: 0, error: 0 }, byType = {};
    for (const j of this.jobs) { c[j.status] = (c[j.status] || 0) + 1; if (j.status === 'pending') byType[j.type] = (byType[j.type] || 0) + 1; }
    const models = this.s.models.map(m => ({ id: m.id, rpd: m.rpd, count: this.use(m.id).count, state: this.modelState(m) }));
    let wait = '';
    if (c.pending && models.every(m => /daily|off|not available/.test(m.state))) {
      wait = `All models are at their daily limit — the queue waits for the reset at ${new Date(nextResetMs()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (midnight Pacific).`;
    }
    return { ...c, byType: Object.keys(byType).length ? byType : null, models, wait };
  }
  pickModel(job, est) {
    const embedJob = job.type === 'embed' || job.type === 'qref';
    const role = embedJob ? 'embed' : (this.s.roles[job.type] || 'bulk');
    const order = this.s.models.filter(m => (m.role === 'embed') === embedJob)
      .sort((a, b) => (a.role === role ? 0 : 1) - (b.role === role ? 0 : 1));
    return order.find(m => this.modelState(m, est, job.units || 1) === 'ready');
  }
  // interactive calls (search box, ask): same limits and accounting, but no queue; waits up to 45 s for a free model
  async now(type, est, fn, units = 1) {
    const job = { type, units };
    let m = null;
    for (let t = 0; t < 90 && !(m = this.pickModel(job, est)); t++) await sleep(500);
    if (!m) throw new Error('every model is at its limit right now (see the Gemini panel)');
    const w = this.win(m.id), t0 = Date.now(); for (let i = 0; i < units; i++) w.starts.push(t0); const tok = { t: t0, n: est }; w.tokens.push(tok);
    this.use(m.id).count += units; this.p.saveSettings();
    try { const r = await fn(m.id); if (r.inputTokens) tok.n = r.inputTokens; return r; }
    catch (e) { this.handleError({ type, key: 'interactive', status: 'running', units }, m, e); throw e; }
  }
  async embedNow(texts) {
    const r = await this.now('embed', Math.ceil(texts.join('').length / 3.2) + 50, id => this.embed(id, texts), texts.length);
    return r.data.vectors;
  }
  async agentNow(req) {
    const r = await this.now('answer', req.est || 8000, async id => {
      const body = { model: id, store: false, system_instruction: req.system, input: req.input, tools: req.tools,
        generation_config: { tool_choice: req.toolChoice || 'auto' } };
      const j = await this.http('https://generativelanguage.googleapis.com/v1beta/interactions', body);
      return { json: j, inputTokens: j.usage && j.usage.total_input_tokens };
    });
    return r.json;
  }
  async askNow(req) {
    const r = await this.now('answer', req.est || 8000, id => this.call(id, req));
    return parseJson(r.text);
  }
  // a photo sent from the form: not queued, so the photo is never written to disk; a busy model is replaced once
  async photoNow(req) {
    for (let i = 0; ; i++) {
      try { return parseJson((await this.now('photo', req.est, id => this.call(id, req))).text); }
      catch (e) { if (i || !(e.status >= 500 || e.status === 429 || e instanceof SyntaxError)) throw e; }
    }
  }
  async embed(model, texts) {
    const j = await this.http(`https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`,
      { requests: texts.map(t => ({ model: 'models/' + model, content: { parts: [{ text: t }] }, output_dimensionality: 768 })) });
    const vectors = (j.embeddings || []).map(e => e.values);
    if (vectors.length !== texts.length) { const e = new Error(`embedding answer has ${vectors.length} of ${texts.length} vectors`); e.status = 422; throw e; }
    return { data: { vectors }, inputTokens: j.usageMetadata && (j.usageMetadata.promptTokenCount || j.usageMetadata.totalTokenCount) };
  }
  tick() {
    if (this.dirty) { this.dirty = false; this.save(); }
    if (this.s.paused || !this.s.geminiKey) return;
    if (this.offlineUntil > Date.now() || this.running >= this.s.maxParallel) return;
    const now = Date.now();
    const pending = this.jobs.filter(j => j.status === 'pending' && !(j.notBefore > now))
      .sort((a, b) => a.priority - b.priority || a.created - b.created);
    for (const job of pending) {
      if (this.running >= this.s.maxParallel) break;
      const est = job.est || 4000;
      const m = this.pickModel(job, est);
      if (!m) continue;
      this.start(job, m, est);
    }
  }
  async start(job, m, est) {
    job.status = 'running'; job.model = m.id; this.running++; this.dirty = true;
    // reserve the slot now (synchronously), so the same tick cannot start a second request on this model
    const w = this.win(m.id), slot = Date.now(), units = job.units || 1; for (let i = 0; i < units; i++) w.starts.push(slot);
    const tok = { t: slot, n: est }; w.tokens.push(tok);
    const release = () => { w.starts = w.starts.filter(t => t !== slot); w.tokens = w.tokens.filter(x => x !== tok); };
    let counted = false, sent = false;
    try {
      const req = await this.p.tasks.build(job);           // {system, parts, schema, est} | {skip} | {defer}
      if (req.skip) { release(); job.status = 'done'; job.note = req.skip; return; }
      if (req.defer) { release(); job.status = 'pending'; job.notBefore = Date.now() + req.defer; return; }
      const e2 = req.est || est;
      job.est = e2;
      if (e2 > est) {                                   // real size known now: re-check the token budget
        tok.n = 0;
        if (w.tokens.reduce((a, x) => a + x.n, 0) + e2 > m.tpm) { release(); job.status = 'pending'; return; }
        tok.n = e2;
      }
      this.use(m.id).count += units; counted = true; this.p.saveSettings();
      const res = req.embed ? await this.embed(m.id, req.embed) : await this.call(m.id, req, job.noSchema);
      sent = true;
      if (res.inputTokens) tok.n = res.inputTokens;
      let data = res.data;
      if (!req.embed) try { data = parseJson(res.text); } catch (e) { e.message = 'answer is not valid JSON: ' + e.message; e.answer = true; throw e; }
      try { await this.p.tasks.finish(job, data); } catch (e) { e.answer = true; throw e; }
      job.status = 'done'; job.err = '';
      this.p.log(`Gemini ✓ ${job.type} ${job.key} (${m.id})`);
    } catch (e) {
      if (!counted) { e.local = true; release(); }
      this.handleError(job, m, e);
    } finally {
      this.running--; this.dirty = true;
    }
  }
  handleError(job, m, e) {
    const u = this.use(m.id), msg = String(e && e.message || e), st = e.status || 0;
    job.err = msg.slice(0, 300);
    if (e.local) {                                    // failed before any request was sent
      job.tries = (job.tries || 0) + 1; job.status = job.tries >= 3 ? 'error' : 'pending'; job.notBefore = Date.now() + 30000;
      this.p.log(`illudBrekana: ${job.type} ${job.key}: ${msg.slice(0, 200)}`); return;
    }
    if (e.answer) {                                   // the model answered, but the answer was unusable
      job.tries = (job.tries || 0) + 1; job.status = job.tries >= 3 ? 'error' : 'pending'; job.notBefore = Date.now() + 10000;
      this.p.log(`Gemini ✗ ${job.type} ${job.key}: ${msg.slice(0, 200)}${job.status === 'error' ? ' (gave up)' : ' (will retry)'}`); return;
    }
    if (st === 0 && /net::ERR_/.test(msg)) {          // no connection to Google at all: keep the job, try again later
      u.count = Math.max(0, u.count - (job.units || 1));
      job.status = 'pending'; this.offlineUntil = Date.now() + 5 * 60000;
      if (!(this.netNotice > Date.now() - 30 * 60000)) {
        this.netNotice = Date.now();
        this.p.log(`Gemini: no connection (${msg.slice(0, 120)}); the queue tries again every 5 minutes.`);
        new Notice(/CERT/.test(msg) ? 'Gemini is unreachable: this network replaces Google\'s certificate. Connect to another network (for example a phone hotspot); the queue will continue on its own.'
          : 'Gemini is unreachable: no connection. The queue will continue on its own.', 15000);
      }
      this.p.saveSettings(); return;
    }
    if (st === 429) {
      u.count = Math.max(0, u.count - (job.units || 1));
      // Google names the exhausted quota: quotaId "...PerMinute..." / "...PerDay..." (+ quotaValue = the real limit)
      const ids = [...msg.matchAll(/"quotaId"\s*:\s*"([^"]+)"/g)].map(x => x[1]);
      const vals = [...msg.matchAll(/"quotaValue"\s*:\s*"?(\d+)/g)].map(x => +x[1]);
      const daily = ids.length ? ids.some(q => /PerDay/i.test(q)) : /quota_exceeded|per ?day|daily/i.test(msg);
      ids.forEach((q, i) => {                          // learn the real free-tier limits from the answer
        const v = vals[i]; if (!v) return;
        if (/Requests?PerDay/i.test(q)) m.rpd = v;
        else if (/Requests?PerMinute/i.test(q)) m.rpm = v;
        else if (/Tokens?PerMinute/i.test(q)) m.tpm = v;
      });
      if (ids.length) this.p.log(`Gemini: ${m.id} quota ${ids.join(', ')}${vals.length ? ' = ' + vals.join(', ') : ''}`);
      if (daily) { u.exhaustedDay = ptDay(); this.p.log(`Gemini: ${m.id} reached its daily limit; other models continue, then the queue waits for the reset.`); }
      else { const d = (msg.match(/retryDelay"?\s*:\s*"?(\d+)/) || msg.match(/retry in (\d+)/i) || [])[1]; u.cooldownUntil = Date.now() + (d ? +d * 1000 + 500 : 60000); }
      job.status = 'pending';
    } else if (st === 403 || /limit:\s*0|not available|PERMISSION_DENIED/i.test(msg)) {
      u.disabledDay = ptDay(); job.status = 'pending';
      this.p.log(`Gemini: ${m.id} is not available for this key (free tier?) — skipped until tomorrow.`);
    } else if (st === 401 || /API key not valid|API_KEY_INVALID/i.test(msg)) {
      this.s.paused = true; job.status = 'pending';
      new Notice('Gemini: the API key was rejected. Queue paused — check Settings → illudBrekana.');
    } else if (st === 400 && /response_format|schema|responseSchema/i.test(msg) && !job.noSchema) {
      job.noSchema = true; job.status = 'pending';
    } else if (st === 404 && /model/i.test(msg)) {
      u.disabledDay = ptDay(); job.status = 'pending';
      this.p.log(`Gemini: model ${m.id} not found — disable or rename it in settings.`);
    } else if (st >= 500 || st === 408) {             // overloaded / transient: not the job's fault
      u.count = Math.max(0, u.count - (job.units || 1));
      u.cooldownUntil = Date.now() + 30000;
      job.overloads = (job.overloads || 0) + 1;
      job.status = job.overloads >= 40 ? 'error' : 'pending'; job.notBefore = Date.now() + 15000;
      if (job.overloads === 1) this.p.log(`Gemini: ${m.id} is busy (${st}); the job moves to another model.`);
    } else {
      job.tries = (job.tries || 0) + 1;
      if (st === 0) u.cooldownUntil = Date.now() + 15000;
      job.status = job.tries >= 3 ? 'error' : 'pending';
      job.notBefore = Date.now() + 20000 * job.tries;
      this.p.log(`Gemini ✗ ${job.type} ${job.key}: ${msg.slice(0, 200)}${job.status === 'error' ? ' (gave up)' : ' (will retry)'}`);
    }
    this.p.saveSettings();
  }
  async http(url, body) {
    const r = await requestUrl({ url, method: 'POST', throw: false, contentType: 'application/json',
      headers: { 'x-goog-api-key': this.s.geminiKey, 'Api-Revision': this.s.apiRevision }, body: JSON.stringify(body) });
    if (r.status >= 300) { const e = new Error(`${r.status}: ${(r.text || '').slice(0, 8000)}`); e.status = r.status; throw e; }
    return r.json;
  }
  async call(model, req, noSchema) {
    const base = 'https://generativelanguage.googleapis.com/v1beta';
    const t = this.s.transport;
    const viaInteractions = async () => {
      const body = { model, store: false, system_instruction: req.system,
        input: req.parts.map(p => p.text != null ? { type: 'text', text: p.text } : { type: /^image\//.test(p.mime) ? 'image' : 'document', data: p.data, mime_type: p.mime }) };
      if (!noSchema) body.response_format = { type: 'text', mime_type: 'application/json', schema: req.schema };
      const j = await this.http(`${base}/interactions`, body);
      if (j.status && j.status !== 'completed') { const e = new Error(`interaction ${j.status}`); e.status = 422; throw e; }
      const steps = (j.steps || []).filter(s => s.type === 'model_output');
      const text = steps.length ? steps[steps.length - 1].content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
      return { text, inputTokens: j.usage && j.usage.total_input_tokens };
    };
    const viaGenerate = async () => {
      const body = { systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: 'user', parts: req.parts.map(p => p.text != null ? { text: p.text } : { inline_data: { mime_type: p.mime, data: p.data } }) }],
        generationConfig: noSchema ? { responseMimeType: 'application/json' } : { responseMimeType: 'application/json', responseSchema: req.schema } };
      const j = await this.http(`${base}/models/${model}:generateContent`, body);
      const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
      return { text: parts.map(p => p.text || '').join(''), inputTokens: j.usageMetadata && j.usageMetadata.promptTokenCount };
    };
    if (t === 'interactions') return viaInteractions();
    if (t === 'generate') return viaGenerate();
    try { const r = await viaInteractions(); this.s.transport = 'interactions'; this.p.saveSettings(); return r; }
    catch (e) {
      if (e.status === 404 || (e.status === 400 && /interaction|unknown name|Invalid JSON payload/i.test(e.message))) {
        const r = await viaGenerate(); this.s.transport = 'generate'; this.p.saveSettings(); return r;
      }
      throw e;
    }
  }
  async test() {
    const m = this.s.models.find(x => x.enabled && this.modelState(x) !== 'off');
    if (!this.s.geminiKey) throw new Error('No API key in settings');
    const r = await this.call(m.id, { system: 'Reply with JSON only.', parts: [{ text: 'Return {"ok": true}.' }],
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } });
    this.use(m.id).count++; this.p.saveSettings();
    this.p.log(`Gemini test via ${this.s.transport} on ${m.id}: ${r.text}`);
  }
}

// ---------------------------------------------------------------- Gemini task types
class Tasks {
  constructor(plugin) { this.p = plugin; this.prompts = {}; }
  prompt(name) {
    return this.prompts[name] = this.prompts[name] ||
      JSON.parse(fs.readFileSync(path.join(this.p.dir, 'prompts', name + '.json'), 'utf8'));
  }
  async readJson(rel, dflt) { try { return JSON.parse(await this.p.app.vault.adapter.read(rel)); } catch (e) { return dflt; } }
  async writeJson(rel, data) { await this.p.ensureDir(path.posix.dirname(rel)); await this.p.app.vault.adapter.write(rel, JSON.stringify(data, null, 1)); }
  // the notes of a week, each under a header that names its real file and page / notebook cell, so Gemini can cite them
  async sourcedText(canvas, course) {
    const key = s => String(s || '').replace(/!\[\[[^\]]*\]\]/g, '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase().slice(0, 160), at = new Map();
    for (const f of ['extract.json', 'extract_ai.json'])
      for (const [file, notes] of Object.entries(await this.readJson(`${STATE}/${f}`, {}))) {
        if (!file.startsWith(course + '/') || !Array.isArray(notes)) continue;
        let cells = null;
        if (/\.ipynb$/i.test(file)) { const nb = await this.readJson(file, {}); cells = (nb.cells || []).map(c => key([].concat(c.source || []).join(''))); }
        notes.forEach((n, i) => {
          let where = `page ${i + 1}`;
          if (cells) { const k = key(n.title).slice(0, 40), c = k ? cells.findIndex(x => x.includes(k)) : -1; where = c < 0 ? '' : `cell ${c + 1}`; }
          at.set(key(`${n.title} ${n.md}`), `=== SOURCE: ${file}${where ? ' | ' + where : ''} ===`);
        });
      }
    return canvas.nodes.filter(n => n.type === 'text').map(n => {
      const t = n.text.replace(/!\[\[[^\]]*\]\]/g, '').trim(), h = at.get(key(t.replace(/^#+\s*/, '')));
      return t && (h ? h + '\n' + t : t);
    }).filter(Boolean).join('\n\n---\n\n');
  }
  async build(job) {
    const a = this.p.app.vault.adapter, P = job.payload;
    if (job.type === 'embed' || job.type === 'qref') return { skip: 'embeddings are local now' };
    if (job.type === 'read') {
      const pr = this.prompt('read');
      const vars = { file: P.file, first: P.first, last: P.last, what: P.mime === 'application/pdf' ? 'PDF pages' : 'document' };
      if (P.mode === 'document') {
        const buf = Buffer.from(await a.readBinary(P.path));
        return { system: pr.system, schema: pr.schema, est: (P.last - P.first + 1) * 600 + 1500,
          parts: [{ data: buf.toString('base64'), mime: P.mime }, { text: fill(pr.instruction, vars) }] };
      }
      return { system: pr.system, schema: pr.schema, est: Math.ceil(P.text.length / 3) + 1500,
        parts: [{ text: fill(pr.text_instruction, { ...vars, text: P.text }) }] };
    }
    if (job.type === 'questions') {
      const pr = this.prompt('questions');
      if (!(await a.exists(P.week))) return { skip: 'week file gone' };
      const text = (await this.sourcedText(JSON.parse(await a.read(P.week)), P.course)).slice(0, 120000);
      if (text.includes('⏳ Gemini has not read')) return { defer: 30 * 60000 };   // wait until the week is read
      return { system: pr.system, schema: pr.schema, est: Math.ceil(text.length / 3) + 1500,
        parts: [{ text: fill(pr.instruction, { course: P.course, kind: P.kind === 'L' ? 'lecture' : 'practice', week: path.basename(P.week, '.json'), count: P.count, typed: typedCount(P.count), text }) }] };
    }
    if (job.type === 'review') return this.buildReview(P);
    if (job.type === 'translate') return this.buildTranslate(P);
    if (/^solve2?$/.test(job.type)) return this.p.own.build(job, fill);
    if (job.type === 'check') {
      const pr = this.prompt('check'), set = await this.readJson(P.file, null);
      if (!set) return { skip: 'question set gone' };
      const text = set.questions.map((q, i) => `${i + 1}. ${asTask(q).text}`).join('\n\n');
      return { system: pr.system, schema: pr.schema, est: Math.ceil(text.length / 3) + 1500, parts: [{ text: fill(pr.instruction, { course: P.course, questions: text }) }] };
    }
    if (job.type === 'format') {
      const pr = this.prompt('format');
      const text = await a.read(P.file);
      return { system: pr.system, schema: pr.schema, est: Math.ceil(text.length / 3) + 800, parts: [{ text: fill(pr.instruction, { text }) }] };
    }
    if (job.type === 'topics') {
      const pr = this.prompt('topics');
      return { system: pr.system, schema: pr.schema, est: Math.ceil(P.text.length / 3) + 800,
        parts: [{ text: fill(pr.instruction, { course: P.course, kind: P.kind === 'L' ? 'lectures' : 'practice', text: P.text }) }] };
    }
    throw new Error('unknown job type ' + job.type);
  }
  // ---- new questions by the student's mistakes or by topic (asked for in the drill)
  async bankModules(P) {
    const a = this.p.app.vault.adapter, dir = `_bank/${P.tri}/${P.code}`, out = [];
    for (const f of (await a.list(dir)).files) if (f.endsWith('.json') && !f.endsWith('_subject.json')) out.push({ name: path.posix.basename(f, '.json'), ...(await this.readJson(f, {})) });
    return out;
  }
  async buildReview(P) {
    const pr = this.prompt('review'), mods = await this.bankModules(P), wrong = [];
    for (const x of P.missed || []) {
      const find = m => (m.questions || []).find(q => qhash(ident(q)) === x.hash);
      const m = mods.find(m => m.name === x.mod && find(m)) || mods.find(find);
      if (m) { const q = find(m); wrong.push({ q, chosen: x.chosen === '' ? '' : chosenText(q, x.chosen), right: q.type ? (q.type === 'mask' ? chosenText(q, q.blanks.map(b => b.options.indexOf(b.answer)).join('.')) : q.steps.join(' -> ')) : q.answer }); }
    }
    if (P.mode === 'missed' && !wrong.length) return { skip: 'these questions are no longer in the bank' };
    // course fragments: the source of every mistake, then the closest ones for each mistake / the topic
    await this.p.index.load();
    const got = new Map(), add = c => got.set(c.id, c), queries = P.mode === 'missed' ? wrong.map(w => `${w.q.q} ${w.q.text || ''} ${w.right}`) : [P.topic];
    for (const w of wrong) { const r = w.q.ref; if (r && r.page) this.p.index.chunks.filter(c => c.file === r.file && +c.page === r.page).slice(0, 2).forEach(add); }
    for (const q of queries) for (const r of (await this.p.index.search(q, { k: P.mode === 'missed' ? 4 : 16, code: P.code })).results) add(r.c);
    let text = '';
    for (const c of got.values()) {
      const nb = /\.ipynb$/i.test(c.file), t = `=== SOURCE: ${c.file}${c.page && !nb ? ` | page ${c.page}` : ''} ===\n${c.text}\n\n`;
      if (text.length + t.length <= 60000) text += t;
    }
    if (!text && !P.beyond) return { skip: 'no course material found for this topic' };
    // questions on the same subject that exist already
    const words = s => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []), want = words(queries.join(' '));
    const old = mods.flatMap(m => m.questions || []).map(q => ({ q: q.q, n: [...words(ident(q) + ' ' + (q.answer || ''))].filter(w => want.has(w)).length }))
      .filter(x => x.n).sort((x, y) => y.n - x.n).slice(0, 40).map(x => '- ' + x.q.replace(/\s+/g, ' ')).join('\n');
    const mistakes = wrong.map((w, i) => `${i + 1}. ${asTask(w.q).text}\nChosen by the student: ${w.chosen || 'unknown, but wrong'}\nCorrect: ${w.right}\nWhy: ${w.q.why || ''}`).join('\n\n');
    const kind = P.beyond ? 'beyond' : 'lecture', vars = { course: P.course, count: P.count, typed: typedCount(P.count), topic: P.topic, mistakes };
    const msg = fill(pr['instruction_' + kind], { ...vars, task: fill(pr['task_' + P.mode], vars), scope: pr['scope_' + kind], existing: old || '(none)', text: text || '(none)' });
    return { system: pr.system, schema: P.beyond ? pr.schema_beyond : pr.schema, est: Math.ceil(msg.length / 3) + 1500, parts: [{ text: msg }] };
  }
  async finishReview(job, data) {
    const P = job.payload, res = await this.vet(P.id, withTypes(data));
    if (res.questions.length < Math.min(5, P.count / 3)) throw new Error(`only ${res.questions.length} valid questions${res.rejected.length ? ' (' + res.rejected[0] + ')' : ''}`);
    // the self-check must not learn that the right option usually comes first: order the options by their text
    const mix = o => o.sort((x, y) => qhash(x) < qhash(y) ? -1 : 1);
    for (const q of res.questions) { if (q.type === 'mask') q.blanks.forEach(b => mix(b.options)); else if (!q.type) mix(q.options); }
    const file = `${AI}/review/${P.id}.json`;
    await this.writeJson(file, { title: String(data.title || P.topic || '').trim(), model: job.model, questions: res.questions });
    this.p.gemini.add('check', `check:${P.id}`, { ...P, file, missed: undefined }, 1);
  }
  // a second request solved the questions without seeing the answers: keep those where both agree
  async finishCheck(job, data) {
    const P = job.payload, a = this.p.app.vault.adapter, set = await this.readJson(P.file, null);
    if (!set) throw new Error('question set gone');
    const by = new Map((data.answers || []).map(x => [+x.n, String(x.choice || '').trim().toUpperCase()]));
    if (by.size < set.questions.length * 0.8) throw new Error(`self-check answered ${by.size} of ${set.questions.length} questions`);
    const agree = (q, c = '') => q.type ? c.replace(/[^A-Z]/g, '') === asTask(q).key : c[0] === asTask(q).key;
    const qs = set.questions.filter((q, i) => agree(q, by.get(i + 1)));
    this.p.log(`self-check: ${qs.length} of ${set.questions.length} questions kept`);
    if (!qs.length) { await a.remove(P.file); new Notice('Gemini: none of the new questions passed the self-check. Try asking again.', 10000); return; }
    if (P.beyond) for (const q of qs) { q.noref = true; q.src = 'beyond the lectures, general knowledge of Gemini'; }
    const d = new Date(P.at), day = `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
    await this.writeJson(`_bank/${P.tri}/${P.code}/gen-${P.id}.json`, { title: `${day} ${P.mode === 'missed' ? 'Mistakes' : 'Topic'}${P.beyond ? ', beyond the lectures' : ''}: ${set.title}`.slice(0, 100),
      week: null, kind: 'review', source: 'generated', model: set.model, checked: job.model, topic: P.topic || undefined, questions: qs });
    await a.remove(P.file);
    await this.p.engine('drill');
    if (this.p.settings.autoTranslate) await this.p.queueTranslations();
    if (!P.beyond) this.p.later('link', () => this.p.index.linkQuestions(), 20000);
    new Notice(`Drill: ${qs.length} new ${P.code} questions are ready. Reload the drill page.`, 15000);
  }
  // ---- translations: _bank/<T>/<CODE>/_tr/<module>.<lang>.json, keyed by the fingerprint of the question
  async untranslated(P) {
    const m = await this.readJson(P.file, {}), done = (await this.readJson(P.out, {})).questions || {}, want = P.only && new Set(P.only);
    return { m, qs: (m.questions || []).map(q => ({ q, hash: qhash(ident(q)) })).filter(x => langOf(x.q) !== P.lang && !done[x.hash] && (!want || want.has(x.hash))) };
  }
  async buildTranslate(P) {
    const pr = this.prompt('translate'), { m, qs } = await this.untranslated(P);
    if (!qs.length) return { skip: 'already translated' };
    const items = qs.map(({ q }, i) => ({ n: i + 1, q: q.q, why: q.why || '', ...(q.type === 'mask' ? { code: !!q.code, text: q.text, blanks: q.blanks.map(b => b.options) } : q.type === 'order' ? { steps: q.steps } : { options: q.options }) }));
    const text = JSON.stringify(items, null, 1);
    return { system: pr.system, schema: pr.schema, est: Math.ceil(text.length / 3) + 1500,
      parts: [{ text: fill(pr.instruction, { course: P.course, language: P.lang === 'ru' ? 'Russian' : 'English', title: m.title, items: text }) }] };
  }
  async finishTranslate(job, data) {
    const P = job.payload, a = this.p.app.vault.adapter, { qs } = await this.untranslated(P), by = new Map((data.items || []).map(x => [+x.n, x]));
    const tmp = `${AI}/tr-${job.id}.json`;
    await this.writeJson(tmp, { items: qs.map((x, i) => ({ hash: x.hash, original: x.q, tr: by.get(i + 1) })) });
    let res;
    try { await this.p.engine('vet', ['--tr', '--file', tmp]); res = await this.readJson(tmp, {}); } finally { if (await a.exists(tmp)) await a.remove(tmp); }
    const n = Object.keys(res.good || {}).length;
    if (!n) throw new Error('no usable translation' + (res.rejected && res.rejected.length ? ' (' + res.rejected[0] + ')' : ''));
    const old = await this.readJson(P.out, {});                    // read again: another part of this module may have finished meanwhile
    await this.writeJson(P.out, { title: String(data.title || old.title || '').trim(), model: job.model, questions: { ...(old.questions || {}), ...res.good } });
    this.p.later('drill', () => this.p.engine('drill'));
  }
  // LaTeX is repaired and rendered, quotes are looked up in the files (engine/studyengine/vet.py); what fails is dropped
  async vet(id, questions) {
    const a = this.p.app.vault.adapter, tmp = `${AI}/vet-${id}.json`;
    await this.writeJson(tmp, { questions: questions || [] });
    let res;
    try { await this.p.engine('vet', ['--file', tmp]); res = await this.readJson(tmp, {}); } finally { if (await a.exists(tmp)) await a.remove(tmp); }
    if (!Array.isArray(res.rejected)) throw new Error('the questions could not be checked');
    return { questions: [], ...res };
  }
  async finish(job, data) {
    const P = job.payload, a = this.p.app.vault.adapter;
    if (job.type === 'embed' || job.type === 'qref') return;
    if (job.type === 'read') {
      const notes = (data.notes || []).filter(n => n && (n.title || n.md));
      if (!notes.length) throw new Error('no notes in answer');
      await this.writeJson(`${AI}/results/${P.chunk}.json`, notes);
      await this.assemble(P.file);
    } else if (job.type === 'questions') {
      const res = await this.vet(P.short, withTypes(data)), qs = res.questions;
      if (qs.length < Math.min(5, P.count / 3)) throw new Error(`only ${qs.length} valid questions${res.rejected.length ? ' (' + res.rejected[0] + ')' : ''}`);
      const dir = `_bank/${P.tri}/${P.code}`;
      if (!(await a.exists(dir + '/_subject.json'))) await this.writeJson(dir + '/_subject.json', { name: P.course, format: [] });
      await this.writeJson(`${dir}/ai-${P.short}.json`, { title: (P.weekLabel ? P.weekLabel + ' ' : '') + (data.title || path.basename(P.week, '.json')).slice(0, 70),
        week: P.weekNum, kind: P.kind === 'L' ? 'lecture' : 'practice', source: 'generated', model: job.model, from: [P.week], questions: qs });
      this.p.later('drill', () => this.p.engine('drill'));
      this.p.later('link', () => this.p.index.linkQuestions(), 20000);
      if (this.p.settings.autoTranslate) this.p.later('translate', () => this.p.queueTranslations(), 25000);
    } else if (job.type === 'review') {
      await this.finishReview(job, data);
    } else if (job.type === 'translate') {
      await this.finishTranslate(job, data);
    } else if (/^solve2?$/.test(job.type)) {
      await this.p.own.finish(job, data);
    } else if (job.type === 'check') {
      await this.finishCheck(job, data);
    } else if (job.type === 'format') {
      if (!data.md || data.md.length < 0.5 * (await a.read(P.file)).length) throw new Error('formatted note is suspiciously short — kept the original');
      await this.p.ensureDir(`${AI}/backup`);
      await a.write(`${AI}/backup/${Date.now()}-${san(path.basename(P.file))}`, await a.read(P.file));
      await a.write(P.file, data.md);
    } else if (job.type === 'topics') {
      const subs = await this.readJson(`${STATE}/subjects.json`, {});
      const t = ((subs[P.folder] = subs[P.folder] || { code: P.code, name: P.course, topics: {} }).topics[P.kind] = subs[P.folder].topics[P.kind] || {});
      for (const x of data.topics || []) if (x.week && x.topic && !t[x.week]) t[x.week] = san(x.topic, 60);
      await this.writeJson(`${STATE}/subjects.json`, subs);
      this.p.later('split', () => this.p.split());
    }
  }
  // all chunks of a file read -> notes in .moodlecanvas/extract_ai.json (+ slide images from the local extraction)
  async assemble(file) {
    const plan = await this.readJson(`${AI}/plan.json`, {}), e = plan[file];
    if (!e) return;
    const parts = [];
    for (const c of e.chunks) {
      const r = await this.readJson(`${AI}/results/${c.id}.json`, null);
      if (!r) return;                                   // still waiting for other chunks
      parts.push(...r.map((n, i) => ({ ...n, page: Number.isInteger(n.page) ? n.page : c.first + i })));
    }
    parts.sort((x, y) => x.page - y.page);
    const local = (await this.readJson(`${STATE}/extract.json`, {}))[file] || [];
    const aligned = local.length === e.pages;
    const notes = parts.map(n => {
      let md = String(n.md || '').trim();
      if (aligned && local[n.page - 1]) {
        const imgs = (local[n.page - 1].md.match(/!\[\[[^\]]+\]\]/g) || []);
        if (imgs.length) md += '\n\n' + imgs.join('\n');
      }
      return { title: String(n.title || '').trim() || `${path.basename(file)} · ${n.page}`, md };
    });
    const ai = await this.readJson(`${STATE}/extract_ai.json`, {});
    ai[file] = notes;
    await this.writeJson(`${STATE}/extract_ai.json`, ai);
    this.p.log(`Gemini read ${file}: ${notes.length} notes`);
    this.p.markDirty(file.split('/')[0]);
  }
}

// ---------------------------------------------------------------- plugin
module.exports = class StudyPipeline extends Plugin {
  async onload() {
    this.dir = path.join(this.app.vault.adapter.basePath, this.manifest.dir);
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    // keep new default models/roles when the saved settings predate them
    this.settings.roles = Object.assign({}, DEFAULTS.roles, this.settings.roles);
    this.settings.models = this.settings.models.filter(m => m.role !== 'embed');          // embeddings are local now
    this.logLines = []; this.timers = {}; this.dirtyCourses = new Set(); this.engineChain = Promise.resolve();
    const nreq = window.require;                      // Node's require (the plugin one only knows 'obsidian')
    const part = f => { const p = path.join(this.dir, f); delete nreq.cache[nreq.resolve(p)]; return nreq(p)(require('obsidian')); };
    ({ Index, SearchView } = part('search.js'));
    const src = part('source.js'), own = part('own.js');
    ({ OwnSection } = own); this.own = new own.Own(this); this.Notice = Notice;
    this.registerView(src.SOURCE_VIEW, l => new src.SourceView(l));
    // links of the drill: obsidian://study-source?vault=…&file=…&page=…&q=… opens the exact place (see source.js)
    this.openSourceAt = p => src.openSource(this.app, p);
    this.registerObsidianProtocolHandler('study-source', p => this.openSourceAt(p).catch(e => new Notice('Could not open the source: ' + e.message)));
    // buttons of the drill: obsidian://study-generate?vault=…&tri=T2&code=AML&mode=missed|topic&beyond=0|1&… queues new questions
    this.registerObsidianProtocolHandler('study-generate', p => this.queueReview(p).catch(e => new Notice('Could not queue the questions: ' + e.message)));
    this.gemini = new Gemini(this); this.tasks = new Tasks(this); this.index = new Index(this);
    await this.gemini.load();
    this.gemini.jobs = this.gemini.jobs.filter(j => j.type !== 'embed' && j.type !== 'qref');
    this.registerView(MOODLE_VIEW, l => new MoodleView(l, this));
    this.registerView(PANEL_VIEW, l => new PanelView(l, this));
    this.registerView(SEARCH_VIEW, l => new SearchView(l, this));
    this.addRibbonIcon('workflow', 'illudBrekana', () => this.openPanel());
    this.addRibbonIcon('search', 'Search course materials', () => this.openSearch());
    this.later('own', () => this.own.queue(), 15000);          // questions added just before Obsidian was closed
    this.addSettingTab(new SettingsTab(this.app, this));
    this.status = this.addStatusBarItem();
    this.registerInterval(window.setInterval(() => { this.gemini.tick(); this.updateStatus(); }, 1500));

    const cmd = (id, name, fn, check) => this.addCommand({ id, name, callback: fn, checkCallback: check });
    cmd('open-panel', 'Open panel', () => this.openPanel());
    cmd('open-moodle', 'Open Moodle tab', () => this.openMoodle());
    cmd('open-search', 'Search / ask the course materials', () => this.openSearch());
    cmd('open-own', 'Own questions (photo or text)', () => this.openOwn());
    cmd('update-index', 'Update the embedding index of the materials', () => this.task('Index', () => this.index.update()));
    cmd('link-questions', 'Link drill questions to their material', () => this.task('Link questions', () => this.index.linkQuestions()));
    cmd('install-embeddings', 'Install the local embedding model (bge-m3: torch + sentence-transformers)', () => this.task('Install embeddings', () => this.index.install()));
    cmd('run-all', 'Sync selected courses and run everything', () => this.runAll());
    cmd('fit-heights', 'Fit canvas note heights in Obsidian and re-layout', () => this.task('Fit heights', () => this.fitHeights()));
    cmd('build-drill', 'Build drill from question bank', () => this.task('Drill', () => this.engine('drill')));
    cmd('translate-drill', 'Gemini: translate drill questions (ru/en)', () => this.queueTranslations().then(n => new Notice(n ? `Queued ${n} translation requests` : 'Everything is translated')));
    cmd('queue-questions', 'Gemini: queue questions for every read week', () => this.task('Queue questions', () => this.queueQuestions(true)));
    this.addCommand({ id: 'format-note', name: 'Gemini: format current note', checkCallback: c => {
      const f = this.app.workspace.getActiveFile(); if (!f || f.extension !== 'md') return false;
      if (!c) { this.gemini.add('format', 'format:' + f.path + ':' + Date.now(), { file: f.path }, 1); new Notice('Queued for Gemini formatting'); }
      return true; } });
    this.addCommand({ id: 'questions-week', name: 'Gemini: generate questions for this week file', checkCallback: c => {
      const f = this.app.workspace.getActiveFile(); if (!f || !f.path.startsWith('Weeks/') || f.extension !== 'json') return false;
      if (!c) this.queueQuestionsFor(f.path, true).then(n => new Notice(n ? 'Queued' : 'Could not queue this file'));
      return true; } });
    this.addCommand({ id: 'export-canvas', name: 'Export current canvas to PNG (verified tiles)', checkCallback: c => {
      const v = this.app.workspace.getActiveViewOfType(ItemView);
      if (!v || v.getViewType() !== 'canvas') return false;
      if (!c) this.exportCanvas(v.leaf); return true; } });
  }
  onunload() {
    if (this.gemini) this.gemini.save();
    if (this.index) this.index.stopServer();
  }
  async saveSettings() { await this.saveData(this.settings); }
  log(s) { const t = new Date().toLocaleTimeString(); for (const l of String(s).split('\n')) this.logLines.push(`${t} ${l}`); if (this.logLines.length > 2000) this.logLines.splice(0, 1000); console.log('[study-pipeline]', s); }
  updateStatus() {
    const st = this.gemini.stats();
    const n = st.pending + st.running;
    this.status.setText(n ? `Gemini ${st.running}▶ ${st.pending}⏳${st.wait ? ' (until reset)' : ''}${this.settings.paused ? ' ⏸' : ''}` : '');
  }
  async ensureDir(rel) {
    const a = this.app.vault.adapter, parts = rel.split('/'); let cur = '';
    for (const p of parts) { cur = cur ? cur + '/' + p : p; if (!(await a.exists(cur))) await a.mkdir(cur); }
  }
  later(key, fn, ms = 8000) { clearTimeout(this.timers[key]); this.timers[key] = setTimeout(() => this.task(key, fn), ms); }
  markDirty(courseFolder) {
    this.dirtyCourses.add(courseFolder);
    this.later('rebuild', async () => {
      const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
      const ids = Object.entries(man.courses).filter(([, c]) => this.dirtyCourses.has(c.name)).map(([k]) => k);
      this.dirtyCourses.clear();
      if (!ids.length) return;
      await this.engine('build', ['--courses', ids.join(',')]);
      if (this.settings.autoFit) await this.fitHeights(ids);
      await this.split();
      if (this.settings.autoIndex) this.later('index', () => this.index.update(), 60000);
    }, 15000);
  }
  async task(name, fn) {
    this.log(`── ${name}`);
    try { await fn(); this.log(`── ${name}: done`); }
    catch (e) { this.log(`── ${name}: FAILED ${e.message || e}`); new Notice(`illudBrekana: ${name} failed — see the panel log`); }
  }
  // a section of the main tab: icon + title, folded by a click on the title; the state is remembered. Returns its body
  section(el, title, icon) {
    const h = el.createEl('h4', { cls: 'sp-sec-head', attr: { role: 'button', tabindex: '0' } }), body = el.createDiv('sp-sec-body');
    setIcon(h.createSpan('sp-sec-icon'), icon); h.createSpan({ text: title }); setIcon(h.createSpan('sp-sec-arrow'), 'chevron-down');
    const show = () => { const f = !!this.settings.folded[title]; el.toggleClass('is-folded', f); h.setAttr('aria-expanded', String(!f)); };
    const flip = () => { this.settings.folded = { ...this.settings.folded, [title]: !this.settings.folded[title] }; show(); this.saveSettings(); };
    h.onclick = flip; h.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } };
    show(); return body;
  }
  async openPanel() {
    let leaf = this.app.workspace.getLeavesOfType(PANEL_VIEW)[0];
    if (!leaf) { leaf = this.app.workspace.getRightLeaf(false); await leaf.setViewState({ type: PANEL_VIEW, active: true }); }
    this.app.workspace.revealLeaf(leaf);
  }
  async openSearch() {
    let leaf = this.app.workspace.getLeavesOfType(SEARCH_VIEW)[0];
    if (!leaf) { leaf = this.app.workspace.getLeaf('tab'); await leaf.setViewState({ type: SEARCH_VIEW, active: true }); }
    this.app.workspace.revealLeaf(leaf);
  }
  async openOwn() {
    await this.openPanel();
    const el = this.app.workspace.getLeavesOfType(PANEL_VIEW)[0]?.view.own?.contentEl;
    if (el) { if (el.hasClass('is-folded')) el.querySelector('.sp-sec-head')?.click(); el.scrollIntoView({ block: 'start' }); el.focus(); }
  }
  async openMoodle() {
    let leaf = this.app.workspace.getLeavesOfType(MOODLE_VIEW)[0];
    if (!leaf) { leaf = this.app.workspace.getLeaf('tab'); await leaf.setViewState({ type: MOODLE_VIEW, active: true }); }
    this.app.workspace.revealLeaf(leaf);
    return leaf.view;
  }
  courseArgs() { return this.settings.selected.length ? ['--courses', this.settings.selected.join(',')] : []; }

  // ---------- Python engine
  engine(step, args = []) {
    const run = () => new Promise((resolve, reject) => {
      const py = path.join(this.dir, 'engine', 'run.py');
      const pr = child.spawn(this.settings.python, ['-X', 'utf8', '-u', py, step, '--vault', this.app.vault.adapter.basePath, ...args],
        { cwd: path.join(this.dir, 'engine'), windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
      let buf = '';
      const eat = d => { buf += d.toString('utf8'); const ls = buf.split(/\r?\n/); buf = ls.pop(); ls.forEach(l => l.trim() && !/FutureWarning|warnings\.warn/.test(l) && this.log('  ' + l)); };
      pr.stdout.on('data', eat); pr.stderr.on('data', eat);
      pr.on('error', e => reject(new Error(`cannot start Python (${this.settings.python}): ${e.message}`)));
      pr.on('close', code => { if (buf.trim()) this.log('  ' + buf); code ? reject(new Error(`engine ${step} exited with ${code}`)) : resolve(); });
    });
    const p = this.engineChain.then(run, run);
    this.engineChain = p.catch(() => {});
    return p;
  }

  pipInstall() {
    const pkgs = ['requests', 'beautifulsoup4', 'pymupdf', 'python-pptx', 'python-docx', 'pillow'];
    return new Promise((resolve, reject) => {
      const pr = child.spawn(this.settings.python, ['-m', 'pip', 'install', '--user', '--upgrade', ...pkgs], { windowsHide: true });
      const eat = d => d.toString('utf8').split(/\r?\n/).forEach(l => l.trim() && !/already satisfied/i.test(l) && this.log('  ' + l));
      pr.stdout.on('data', eat); pr.stderr.on('data', eat);
      pr.on('error', reject);
      pr.on('close', code => code ? reject(new Error('pip exited with ' + code)) : resolve());
    });
  }

  // ---------- Moodle
  async moodleView() {
    const v = await this.openMoodle();
    await v.ready; await sleep(500);
    if (!(await v.checkSignIn())) throw new Error('Not signed in to Moodle: sign in in the Moodle tab, then run again.');
    return v;
  }
  async listCourses() {
    const v = await this.moodleView();
    this.courseList = await v.exec('window.__sp.courses()');
    this.log(`${this.courseList.length} courses: ` + this.courseList.map(c => `${c.id} ${c.fullname.split(' | ')[0]} (${c.category})`).join('; '));
    if (!this.settings.selected.length) {               // default: the latest term
      const cats = [...new Set(this.courseList.map(c => c.category))].sort();
      const last = cats[cats.length - 1];
      this.settings.selected = this.courseList.filter(c => c.category === last).map(c => c.id);
      await this.saveSettings();
    }
  }
  async crawl() {
    const ids = this.settings.selected;
    if (!ids.length) throw new Error('Select courses first (List courses)');
    const v = await this.moodleView();
    const a = this.app.vault.adapter;
    const poll = window.setInterval(async () => { try { const l = await v.exec('window.__sp.log.splice(0)'); l.forEach(x => this.log('  ' + x)); } catch (e) {} }, 1000);
    let data;
    try { data = await v.exec(`window.__sp.crawl(${JSON.stringify(ids)}, false)`); }
    finally { window.clearInterval(poll); (await v.exec('window.__sp.log.splice(0)')).forEach(x => this.log('  ' + x)); }
    const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
    man.base = data.base;
    let added = 0;
    for (const [cid, c] of Object.entries(data.courses)) {
      const cname = san(c.fullname.split(' | ')[0]);
      for (const j of c.jobs) {
        j.dir = `${cname}/${san(j.section)}/${san(j.name)}`;
        await this.ensureDir(j.dir);
        j.files = [];
        for (const u of j.fileUrls) {
          const name = san(decodeURIComponent(u.replace(/\/$/, '').split('/').pop()));
          if (!TEXT_EXT.test(name)) continue;
          const rel = `${j.dir}/${name}`;
          if (!((await a.exists(rel)) && (await a.stat(rel)).size > 0)) {
            try {
              const size = await v.exec(`window.__sp.fetchFile(${JSON.stringify(u)})`);
              const bufs = [];
              for (let off = 0; off < size; off += 4 << 20) bufs.push(Buffer.from(await v.exec(`window.__sp.slice(${JSON.stringify(u)}, ${off}, ${4 << 20})`), 'base64'));
              await v.exec(`window.__sp.drop(${JSON.stringify(u)})`);
              const b = Buffer.concat(bufs);
              await a.writeBinary(rel, b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
              this.log(`  + ${rel}`); added++;
            } catch (e) { this.log(`  ! download failed ${name}: ${e.message}`); continue; }
          }
          j.files.push(rel);
        }
        if (j.textMod && (j.text || j.desc || j.dates || j.ext)) {
          const dates = (j.dates || '').split('|').map(d => d.trim()).filter(Boolean).map(d => '- ' + d).join('\n');
          const body = [j.text || j.desc, dates, j.ext ? `<${j.ext}>` : '', `Moodle: ${j.link}`].filter(Boolean).join('\n\n');
          await a.write(`${j.dir}/${san(j.name)}.md`, `# ${j.name}\n\n${body}\n`);
        }
        delete j.fileUrls; delete j.textMod; delete j.link;
      }
      man.courses[cid] = { fullname: c.fullname, name: cname, category: c.category, sections: c.sections, summaries: c.summaries, jobs: c.jobs };
    }
    await this.tasks.writeJson(`${STATE}/manifest.json`, man);
    this.log(`downloaded ${added} new files`);
    if (this.settings.geminiKey && this.settings.autoRead) {      // these courses are read by Gemini
      const opts = await this.tasks.readJson(`${STATE}/options.json`, {});
      opts.ai_courses = [...new Set([...(opts.ai_courses || []), ...ids])];
      await this.tasks.writeJson(`${STATE}/options.json`, opts);
    }
  }

  // ---------- Gemini queueing
  async queueReading() {
    await this.engine('aiprep', [...this.courseArgs(), '--pages', String(this.settings.pagesPerChunk)]);
    const plan = await this.tasks.readJson(`${AI}/plan.json`, {});
    const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
    const names = new Set(Object.entries(man.courses).filter(([id]) => !this.settings.selected.length || this.settings.selected.includes(id)).map(([, c]) => c.name));
    const a = this.app.vault.adapter; let n = 0;
    for (const [file, e] of Object.entries(plan)) {
      if (!names.has(file.split('/')[0])) continue;
      for (const c of e.chunks) {
        if (await a.exists(`${AI}/results/${c.id}.json`)) continue;
        if (this.gemini.add('read', `read:${c.id}:${e.mtime}`, { file, chunk: c.id, mode: c.mode, path: c.path, mime: c.mime, text: c.text, first: c.first, last: c.last }, 3)) n++;
      }
    }
    this.log(`queued ${n} reading jobs`);
  }
  async split() {
    await this.engine('split');
    if (this.settings.geminiKey && this.settings.autoTopics) await this.queueTopics();
    if (this.settings.geminiKey && this.settings.autoQuestions) await this.queueQuestions(false);
  }
  async queueTopics() {
    const subs = await this.tasks.readJson(`${STATE}/subjects.json`, {});
    const files = this.app.vault.getFiles().filter(f => f.extension === 'canvas' && / — (Lectures|Practice)\.canvas$/.test(f.name));
    for (const f of files) {
      const folder = f.path.split('/')[0], s = subs[folder]; if (!s) continue;
      const kind = f.name.endsWith('Lectures.canvas') ? 'L' : 'P';
      const have = (s.topics || {})[kind] || {};
      const cv = JSON.parse(await this.app.vault.read(f));
      const groups = cv.nodes.filter(n => n.type === 'group');
      const lines = [];
      for (const g of groups) {
        const wk = (g.label || '').split(' · ')[0];
        if (have[wk] || lines.some(l => l.startsWith(wk + ':'))) continue;
        const inside = cv.nodes.filter(n => n.type === 'text' && n.x >= g.x && n.x < g.x + g.width && n.y >= g.y && n.y < g.y + g.height);
        const titles = inside.map(n => (n.text.match(/^#+ (.+)$/m) || [, n.text.split('\n')[0]])[1]).slice(0, 25);
        lines.push(`${wk}: ${titles.join(' | ')}`);
      }
      if (lines.length) this.gemini.add('topics', `topics:${folder}:${kind}:${lines.map(l => l.split(':')[0]).join(',')}`, { folder, kind, code: s.code, course: s.name, text: lines.join('\n') }, 4);
    }
  }
  // translate what the other language of the drill still misses, 15 questions per request
  async queueTranslations() {
    const a = this.app.vault.adapter; let n = 0;
    if (!(await a.exists('_bank'))) return 0;
    for (const t of (await a.list('_bank')).folders) for (const s of (await a.list(t)).folders) {
      const subj = await this.tasks.readJson(`${s}/_subject.json`, {});
      if (subj.translate === false) continue;
      for (const f of (await a.list(s)).files.filter(f => f.endsWith('.json') && !f.endsWith('_subject.json'))) for (const lang of ['ru', 'en']) {
        const P = { file: f, lang, out: `${s}/_tr/${path.posix.basename(f, '.json')}.${lang}.json`, course: subj.name || path.posix.basename(s) };
        const waiting = new Set(this.gemini.jobs.filter(j => j.type === 'translate' && j.status !== 'done' && j.payload.out === P.out).flatMap(j => j.payload.only));
        const todo = (await this.tasks.untranslated(P)).qs.map(x => x.hash).filter(h => !waiting.has(h));
        for (let i = 0; i < todo.length; i += 15) { this.gemini.add('translate', `translate:${f}:${lang}:${todo[i]}:${Date.now()}`, { ...P, only: todo.slice(i, i + 15) }, 7); n++; }
      }
    }
    this.log(`queued ${n} translation jobs`);
    return n;
  }
  // new questions by mistakes ("module~hash~chosen option", comma separated) or by topic; anyone can open such a link, so check everything
  async queueReview(p) {
    const tri = String(p.tri || ''), code = String(p.code || ''), mode = p.mode === 'missed' ? 'missed' : 'topic', beyond = p.beyond === '1';
    if (!/^T\d$/.test(tri) || !/^[A-Za-z0-9]+$/.test(code) || !(await this.app.vault.adapter.exists(`_bank/${tri}/${code}`))) throw new Error('unknown subject');
    const topic = String(p.topic || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const missed = String(p.missed || '').split(',').map(x => x.split('~')).filter(x => x.length === 3).slice(0, 12).map(([mod, hash, k]) => ({ mod, hash, chosen: /^\d+(\.\d+)*$/.test(k) ? k : '' }));
    if (mode === 'missed' ? !missed.length : topic.length < 3) throw new Error(mode === 'missed' ? 'no mistakes' : 'no topic given');
    if (this.gemini.jobs.filter(j => /^(review|check)$/.test(j.type) && /pending|running/.test(j.status)).length >= 3) throw new Error('three requests are already waiting');
    const at = Date.now(), id = at.toString(36), subj = await this.tasks.readJson(`_bank/${tri}/${code}/_subject.json`, {});
    const count = Math.min(20, Math.max(5, +p.count || 10));
    this.gemini.add('review', `review:${id}`, { id, at, tri, code, course: subj.name || code, mode, beyond, topic: mode === 'topic' ? topic : '', missed: mode === 'missed' ? missed : [], count }, 1);
    this.log(`queued ${count} new ${code} questions (${mode === 'missed' ? missed.length + ' mistakes' : topic}${beyond ? ', beyond the lectures' : ''})`);
    new Notice(!this.settings.geminiKey ? 'Queued, but the Gemini key is not set (Settings → illudBrekana).' : this.settings.paused ? 'Queued, but the Gemini queue is paused.' : `Gemini is writing ${count} questions for ${code}. Obsidian will tell you when they are ready.`, 8000);
    return id;
  }
  async queueQuestions(force) {
    const a = this.app.vault.adapter, files = [];      // list from disk: split just rewrote these files
    if (await a.exists('Weeks')) for (const d of (await a.list('Weeks')).folders) files.push(...(await a.list(d)).files.filter(f => f.endsWith('.json')));
    let n = 0;
    for (const f of files) { try { if (await this.queueQuestionsFor(f, force)) n++; } catch (e) { this.log('  ! ' + f + ': ' + e.message); } }
    this.log(`queued ${n} question jobs`);
  }
  async queueQuestionsFor(weekPath, force) {
    const subs = await this.tasks.readJson(`${STATE}/subjects.json`, {});
    const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
    const opts = await this.tasks.readJson(`${STATE}/options.json`, {});
    const base = path.basename(weekPath, '.json');
    const m = base.match(/^([A-Za-z]+)-([LP])([0-9A-Z]+)(-[A-Z]{2})?/);
    if (!m) return false;
    const [, code, kind, num, lang] = m;
    const folder = Object.keys(subs).find(k => subs[k].code === code); if (!folder) return false;
    const entry = Object.entries(man.courses).find(([, c]) => c.name === folder);
    if (!entry) return false;
    const [cid, course] = entry;
    if (!force && !(opts.ai_courses || []).includes(cid)) return false;   // only courses Gemini reads
    const tri = trimester(course.category);
    const short = `${code}-${kind}${num}${lang || ''}`;
    if (!force && (await this.app.vault.adapter.exists(`_bank/${tri}/${code}/ai-${short}.json`))) return false;
    const text = await this.app.vault.adapter.read(weekPath);
    if (text.includes('⏳ Gemini has not read')) return false;
    if (text.length < 1500) return false;                                   // nothing to ask about
    const weekNum = /^\d+$/.test(num) ? +num : null;
    return this.gemini.add('questions', `questions:${short}:${force ? Date.now() : text.length}`, { week: weekPath, tri, code, course: subs[folder].name,
      kind, short, weekNum, weekLabel: weekNum ? `W${weekNum}` : num, count: this.settings.questionsPerWeek }, 6);
  }

  // ---------- everything
  async runAll() {
    await this.task('Sync & run everything', async () => {
      await this.crawl();
      await this.engine('links', this.courseArgs());
      await this.engine('extract');
      if (this.settings.geminiKey && this.settings.autoRead) await this.queueReading();
      await this.engine('build', this.courseArgs());
      if (this.settings.autoFit) await this.fitHeights();   // fit + re-layout
      await this.split();
      await this.engine('drill');
      if (this.settings.autoIndex) await this.index.update();
      this.log('Next: Gemini works through the queue (see the panel); each course is rebuilt and its heights refitted as its files are read.');
    });
  }

  // measure how tall text nodes really are, in a hidden container with the canvas node markup:
  // no tab is opened and nothing is drawn on screen; works with the window minimized.
  async measureHidden(file, nodes, wide) {
    const { MarkdownRenderer, Component } = require('obsidian');
    const host = document.body.createDiv();
    host.style.cssText = 'position:fixed;left:-30000px;top:0;visibility:hidden;pointer-events:none;';
    host.innerHTML = '<div class="workspace-leaf-content" data-type="canvas"><div class="view-content"><div class="canvas-wrapper"><div class="canvas"></div></div></div></div>';
    const canvasEl = host.querySelector('.canvas'), comp = new Component(), out = {};
    comp.load();
    try {
      for (const n of nodes) {
        const nd = canvasEl.createDiv('canvas-node'); nd.style.cssText = `width:${n.width}px;height:${n.height}px;`;
        const pv = nd.createDiv('canvas-node-container').createDiv('canvas-node-content markdown-embed')
          .createDiv('markdown-embed-content node-insert-event')
          .createDiv('markdown-preview-view markdown-rendered node-insert-event allow-fold-headings show-indentation-guide allow-fold-lists');
        const sz = pv.createDiv('markdown-preview-sizer markdown-preview-section');
        await MarkdownRenderer.render(this.app, n.text, sz, file.path, comp);
        await Promise.all([...sz.querySelectorAll('img')].map(im => im.complete ? 0 : new Promise(r => { im.onload = im.onerror = r; setTimeout(r, 6000); })));
        let last = -1; for (let t = 0; t < 20; t++) { if (pv.scrollHeight === last) break; last = pv.scrollHeight; await sleep(30); }
        out[n.id] = Math.ceil(pv.scrollHeight + (n.height - pv.clientHeight));
        if (wide && pv.scrollWidth > pv.clientWidth + 1) wide.push(n.id);
        nd.remove();
      }
    } finally { comp.unload(); host.remove(); }
    return out;
  }

  // verify heights with Obsidian's own rendering (current font/theme/plugins), hidden: store corrections, re-layout.
  // Exact for the current font, theme, plugins and Obsidian version (formulas included).
  async verifyHeights(folders) {
    const OUT = '_canvas-heights.json', a = this.app.vault.adapter;
    const out = JSON.parse(await a.read(OUT).catch(() => '{}'));
    const files = this.app.vault.getFiles().filter(f => f.extension === 'canvas' && / — (Lectures|Practice)\.canvas$/.test(f.name) && (!folders || folders.includes(f.path.split('/')[0])));
    const touched = new Set();
    let checked = 0, fixed = 0;
    for (const f of files) {
      const nodes = JSON.parse(await this.app.vault.read(f)).nodes.filter(n => n.type === 'text');
      const need = await this.measureHidden(f, nodes);
      let n = 0;
      for (const node of nodes) { checked++; if (Math.abs(need[node.id] - node.height) > 2) { (out[f.path] = out[f.path] || {})[node.id] = need[node.id]; n++; } }
      if (n) { fixed += n; touched.add(f.path.split('/')[0]); this.log(`  ${f.path}: corrected ${n} note heights`); }
    }
    await a.write(OUT, JSON.stringify(out));
    this.log(`verify: checked ${checked} notes, corrected ${fixed}`);
    if (!touched.size) return;
    const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
    const ids = Object.entries(man.courses).filter(([, c]) => touched.has(c.name)).map(([k]) => k);
    if (ids.length) { await this.engine('build', ['--courses', ids.join(',')]); await this.engine('split'); }
    for (const t of touched) if (!Object.values(man.courses).some(c => c.name === t) && (await a.exists(`${t}/.moodlecanvas`))) await this.engine('local', ['--dir', t]);
  }

  // ---------- verified PNG export (tiles are checked to be fresh frames)
  // fit heights = measure every note of the given courses in Obsidian (hidden), then re-layout
  async fitHeights(ids) {
    ids = ids || (this.settings.selected.length ? this.settings.selected : null);
    const man = await this.tasks.readJson(`${STATE}/manifest.json`, { courses: {} });
    return this.verifyHeights(Object.entries(man.courses).filter(([id]) => !ids || ids.includes(id)).map(([, c]) => c.name));
  }
  exportCanvas(leaf) {
    window.__CANVAS_EXPORT_NO_AUTORUN = true;
    if (!window.__exportCanvasVerified) (0, eval)(fs.readFileSync(path.join(this.dir, 'export-canvas.js'), 'utf8'));
    return window.__exportCanvasVerified(leaf);
  }
};

// ---------------------------------------------------------------- settings
class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const p = this.plugin, s = p.settings, c = this.containerEl; c.empty(); c.addClass('sp-settings');
    const save = () => p.saveSettings();
    const head = (t, d) => { const h = new Setting(c).setName(t).setHeading(); if (d) h.setDesc(d); };
    // buttons run through the panel's task runner: progress in the panel log, a notice when done
    const run = (name, fn) => { new Notice(`illudBrekana: ${name}…`); p.openPanel(); p.task(name, async () => { await fn(); new Notice(`illudBrekana: ${name} — done`); }); };
    const step = (name, desc, label, fn) => new Setting(c).setName(name).setDesc(desc).addButton(b => b.setButtonText(label).onClick(() => run(name, fn)));
    const toggle = (k, name, desc) => new Setting(c).setName(name).setDesc(desc || '').addToggle(t => t.setValue(s[k]).onChange(v => { s[k] = v; save(); }));

    // ---------- setup: what has to exist before anything runs
    head('Setup', 'One-time installs and paths. Progress shows in the panel log.');
    new Setting(c).setName('Moodle URL').setDesc('Address of your Moodle; you sign in once in the Moodle tab.').addText(t => t.setPlaceholder('https://lms.example.edu/').setValue(s.moodleUrl).onChange(v => { s.moodleUrl = v.trim(); save(); }));
    new Setting(c).setName('Python').setDesc('Python 3.11+ for the engine (requests, beautifulsoup4, pymupdf, python-pptx, python-docx, pillow).')
      .addText(t => t.setValue(s.python).onChange(v => { s.python = v.trim() || 'python'; save(); }))
      .addButton(b => b.setButtonText('Check').onClick(() => run('Check Python', () => p.engine('deps'))))
      .addButton(b => b.setButtonText('Install packages').onClick(() => run('pip install', () => p.pipInstall())));
    new Setting(c).setName('Local embedding model').setDesc('Python with torch (CUDA) + sentence-transformers and BAAI/bge-m3 for search. Empty path = ~/.study-pipeline/venv.')
      .addText(t => t.setPlaceholder('~/.study-pipeline/venv/Scripts/python.exe').setValue(s.embedPython).onChange(v => { s.embedPython = v.trim(); save(); }))
      .addButton(b => b.setButtonText('Install').onClick(() => run('Install embeddings', () => p.index.install())));

    // ---------- Gemini: key, then models and limits, then how it is used
    head('Gemini (free API)');
    new Setting(c).setName('API key').setDesc('aistudio.google.com → Get API key. Stored in this vault’s plugin data.')
      .addText(t => { t.inputEl.type = 'password'; t.setValue(s.geminiKey).onChange(v => { s.geminiKey = v.trim(); save(); }); })
      .addButton(b => b.setButtonText('Test').onClick(() => run('Gemini test', () => p.gemini.test())));
    new Setting(c).setName('API').setDesc('auto tries the Interactions API, then generateContent.').addDropdown(d => d.addOptions({ auto: 'auto', interactions: 'Interactions', generate: 'generateContent' }).setValue(s.transport).onChange(v => { s.transport = v; save(); }));
    new Setting(c).setName('Models and free-tier limits').setDesc('Limits are per Google Cloud project and change often: compare with aistudio.google.com/rate-limit. Daily counters reset at midnight Pacific time; the queue waits for that when every model is used up.');
    const grid = c.createDiv('setting-item sp-models-box').createDiv('sp-models');
    for (const h of ['Model', 'RPM', 'RPD', 'TPM', 'Role', 'Today', 'On', '']) grid.createDiv({ cls: 'sp-mh', text: h });
    s.models.forEach((m, i) => {
      const inp = (key, w, num) => { const e = grid.createEl('input', { type: 'text' }); e.value = String(m[key]); e.style.width = w; e.onchange = () => { m[key] = num ? (+e.value || num) : e.value.trim(); save(); }; };
      inp('id', '100%'); inp('rpm', '52px', 1); inp('rpd', '60px', 1); inp('tpm', '80px', 1000);
      const sel = grid.createEl('select', { cls: 'dropdown' }); for (const o of ['quality', 'bulk']) sel.createEl('option', { text: o, value: o }); sel.value = m.role; sel.onchange = () => { m.role = sel.value; save(); };
      grid.createDiv({ cls: 'sp-muted', text: String(p.gemini.use(m.id).count) });
      const cb = grid.createEl('input', { type: 'checkbox' }); cb.checked = m.enabled; cb.onchange = () => { m.enabled = cb.checked; save(); };
      const del = grid.createEl('button', { cls: 'clickable-icon', text: '✕' }); del.title = 'Remove'; del.onclick = () => { s.models.splice(i, 1); save(); this.display(); };
    });
    new Setting(c).addButton(b => b.setButtonText('Add model').onClick(() => { s.models.push({ id: 'gemini-flash-lite-latest', role: 'bulk', rpm: 10, tpm: 250000, rpd: 100, enabled: false }); save(); this.display(); }));
    const roleName = { read: 'Reading lectures', format: 'Formatting notes', topics: 'Week names', questions: 'Test questions', review: 'Questions by mistakes / topic', check: 'Self-check of those questions', photo: 'Reading photos of your own questions', solve: 'Answers to your own questions', solve2: 'Second solution of your own questions', translate: 'Translation of drill questions', answer: 'Answers in search' };
    for (const k of Object.keys(roleName).filter(k => k in DEFAULTS.roles).concat(Object.keys(DEFAULTS.roles).filter(k => !(k in roleName))))
      new Setting(c).setName(roleName[k] || k).setDesc('Which models are tried first.').addDropdown(d => d.addOptions({ quality: 'Flash first (better)', bulk: 'Flash-Lite first (more per day)' }).setValue(s.roles[k]).onChange(v => { s.roles[k] = v; save(); }));
    new Setting(c).setName('Parallel requests').addSlider(x => x.setLimits(1, 8, 1).setValue(s.maxParallel).setDynamicTooltip().onChange(v => { s.maxParallel = v; save(); }));
    new Setting(c).setName('PDF pages per reading request').setDesc('Smaller = more requests, each lighter on the per-minute token limit.').addSlider(x => x.setLimits(4, 30, 1).setValue(s.pagesPerChunk).setDynamicTooltip().onChange(v => { s.pagesPerChunk = v; save(); }));
    new Setting(c).setName('Questions per week').addSlider(x => x.setLimits(5, 60, 5).setValue(s.questionsPerWeek).setDynamicTooltip().onChange(v => { s.questionsPerWeek = v; save(); }));

    // ---------- automation, in pipeline order
    head('Automation', 'What happens on its own after a sync and as Gemini results arrive.');
    toggle('autoRead', 'Gemini reads every synced file', 'Canvas notes show a placeholder until it does.');
    toggle('autoFit', 'Fit note heights after a course is rebuilt', 'Obsidian measures every note as it really renders, hidden.');
    toggle('autoTopics', 'Name weeks without a topic');
    toggle('autoQuestions', 'Questions for every fully read week');
    toggle('autoTranslate', 'Translate new drill questions', 'Russian ↔ English; the drill has a language switch.');
    toggle('autoIndex', 'Keep the search index up to date');

    // ---------- single steps, in pipeline order
    head('Steps', 'All of these run by themselves from "Sync selected & run everything" on the panel and in the background as Gemini finishes. Use a single step to redo one part.');
    c.createEl('div', { cls: 'sp-sub', text: 'Sources' });
    step('Download', 'New files of the selected courses from Moodle (needs the Moodle tab signed in).', 'Run', () => p.crawl());
    step('Links', 'Links from the course pages.', 'Run', () => p.engine('links', p.courseArgs()));
    c.createEl('div', { cls: 'sp-sub', text: 'Reading' });
    step('Extract', 'Slide images, page numbers and text, locally.', 'Run', () => p.engine('extract'));
    step('Queue Gemini reading', 'Gemini reads new files and writes per-slide notes.', 'Queue', () => p.queueReading());
    c.createEl('div', { cls: 'sp-sub', text: 'Canvases' });
    step('Build canvases', 'Lectures / Practice canvas per course.', 'Run', () => p.engine('build', p.courseArgs()));
    step('Fit heights', 'Obsidian measures every note as it really renders, hidden, and corrects the layout. Run after changing the font or theme.', 'Run', () => p.verifyHeights());
    step('Split weeks', 'Per-week canvases in Weeks/.', 'Run', () => p.split());
    c.createEl('div', { cls: 'sp-sub', text: 'Questions & drill' });
    step('Queue questions', 'Gemini writes test questions for every lecture that has none.', 'Queue', () => p.queueQuestions(true));
    step('Translate questions', 'Gemini translates every drill question that has no Russian or English version yet.', 'Queue', () => p.queueTranslations());
    step('Build drill', 'Rebuild the offline drill HTML from the question bank.', 'Run', () => p.engine('drill'));
    c.createEl('div', { cls: 'sp-sub', text: 'Search' });
    step('Update search index', 'Cut materials into fragments and embed new ones locally with bge-m3.', 'Run', () => p.index.update());
  }
}
