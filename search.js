/* Search over the course materials: local embeddings (BAAI/bge-m3) + keywords, and Gemini on top.
 *
 *  chunks   engine step "chunks": every material -> .moodlecanvas/embed/chunks.json (one slide/page each)
 *  vectors  engine step "embed" in the embedding Python (torch + sentence-transformers, GPU when available):
 *           bge-m3, multilingual, normalised -> .moodlecanvas/embed/vectors.{json,f32}. No API, no quota.
 *  queries  engine step "serve" keeps bge-m3 loaded on 127.0.0.1:8766; the plugin starts it on demand
 *  search   cosine similarity + keyword boost (keywords alone while the model is unavailable)
 *  ask      Gemini gets a search_materials tool and calls it itself as often as it needs, then answers
 *           only from the fragments it found, citing them as [n]
 *  refs     every drill question is linked to the fragment of its course that supports it (keywords)
 *  CLI      <embedding python> engine/run.py search --vault <vault> --q "..."  (same index, for scripts/Claude)
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const child = require('child_process');

module.exports = function (obsidian) {
const { ItemView, MarkdownRenderer, Notice, requestUrl } = obsidian;

const SEARCH_VIEW = 'study-pipeline-search';
const DIR = '.moodlecanvas/embed';
const PORT = 8766;
const WORD = /[\p{L}\p{N}_$\\]{3,}/gu;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const defaultEmbedPython = () => path.join(os.homedir(), '.study-pipeline', 'venv', 'Scripts', 'python.exe');

class Index {
  constructor(plugin) { this.p = plugin; this.chunks = null; this.vec = new Map(); this.byId = new Map(); this.meta = null; this.server = null; }
  get a() { return this.p.app.vault.adapter; }
  embedPython() { return this.p.settings.embedPython || defaultEmbedPython(); }

  async load(force) {
    if (this.chunks && !force) return;
    this.chunks = (await this.a.exists(`${DIR}/chunks.json`)) ? JSON.parse(await this.a.read(`${DIR}/chunks.json`)) : [];
    this.byId = new Map(this.chunks.map(c => [c.id, c]));
    for (const c of this.chunks) c.low = c.text.toLowerCase();
    this.vec = new Map(); this.meta = null;
    if ((await this.a.exists(`${DIR}/vectors.json`)) && (await this.a.exists(`${DIR}/vectors.f32`))) {
      const meta = JSON.parse(await this.a.read(`${DIR}/vectors.json`));
      if (!/bge-m3/i.test(meta.model || '')) return;            // old Gemini vectors: ignored until rebuilt
      this.meta = meta;
      const buf = new Float32Array(await this.a.readBinary(`${DIR}/vectors.f32`));
      meta.ids.forEach((id, i) => this.vec.set(id, buf.subarray(i * meta.dim, (i + 1) * meta.dim)));
    }
  }
  stats() { return { chunks: this.chunks ? this.chunks.length : 0, vectors: this.vec.size, model: this.meta ? this.meta.model : '' }; }

  // run an engine step with the embedding Python (torch + sentence-transformers)
  embedEngine(step, onLine) {
    return new Promise((resolve, reject) => {
      const py = this.embedPython();
      if (!fs.existsSync(py)) return reject(new Error(`embedding Python not found (${py}): run "Install local embedding model"`));
      const pr = child.spawn(py, ['-X', 'utf8', '-u', path.join(this.p.dir, 'engine', 'run.py'), step, '--vault', this.a.basePath],
        { cwd: path.join(this.p.dir, 'engine'), windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
      let buf = '';
      const eat = d => { buf += d.toString('utf8'); const ls = buf.split(/\r?\n/); buf = ls.pop(); ls.forEach(l => { if (!l.trim() || /Warning|warn\(|it\/s\]/.test(l)) return; (onLine || (x => this.p.log('  ' + x)))(l); }); };
      pr.stdout.on('data', eat); pr.stderr.on('data', eat);
      pr.on('error', reject);
      pr.on('close', code => code ? reject(new Error(`${step} exited with ${code}`)) : resolve());
      if (step === 'serve') this.server = pr;
    });
  }

  // re-chunk the materials and embed every new or changed fragment locally (resumable, newest term first)
  async update() {
    if (this.updating) return this.updating;
    this.updating = (async () => {
      await this.p.engine('chunks');
      await this.embedEngine('embed');
      await this.load(true);
      this.p.log(`index: ${this.vec.size} / ${this.chunks.length} fragments embedded with ${this.stats().model}`);
      await this.linkQuestions();
    })().finally(() => { this.updating = null; });
    return this.updating;
  }

  // ---- query embeddings through a local server that keeps bge-m3 in memory
  async health() {
    try { const r = await requestUrl({ url: `http://127.0.0.1:${PORT}/`, throw: false }); return r.status === 200; } catch (e) { return false; }
  }
  async ensureServer() {
    if (await this.health()) return;
    if (!this.serverStarting) {
      this.serverStarting = new Promise((resolve, reject) => {
        this.embedEngine('serve', l => { this.p.log('  ' + l); if (/READY/.test(l)) resolve(); }).catch(reject).finally(() => { this.server = null; });
        setTimeout(() => reject(new Error('embedding server did not start in 3 minutes')), 180000);
      }).finally(() => { this.serverStarting = null; });
    }
    await this.serverStarting;
  }
  async queryVector(text) {
    await this.ensureServer();
    const r = await requestUrl({ url: `http://127.0.0.1:${PORT}/embed`, method: 'POST', contentType: 'application/json', body: JSON.stringify({ texts: [text] }) });
    return r.json.vectors[0];
  }
  stopServer() { if (this.server) { try { this.server.kill(); } catch (e) {} this.server = null; } }

  // ---- search
  keyword(q, pool) {
    const terms = [...new Set((q.toLowerCase().match(WORD) || []))];
    const out = new Map(); if (!terms.length) return out;
    const df = terms.map(t => pool.reduce((n, c) => n + (c.low.includes(t) ? 1 : 0), 0));
    let top = 0;
    for (const c of pool) {
      let s = 0;
      terms.forEach((t, i) => { if (c.low.includes(t)) s += Math.log(1 + pool.length / (1 + df[i])) * Math.min(c.low.split(t).length - 1, 3); });
      if (s) { out.set(c.id, s); top = Math.max(top, s); }
    }
    for (const [k, v] of out) out.set(k, v / top);
    return out;
  }
  async search(q, { k = 10, code = '', semantic = true } = {}) {
    await this.load();
    const pool = this.chunks.filter(c => !code || c.code === code);
    let qv = null, mode = 'keyword';
    if (semantic && this.vec.size) {
      try { qv = await this.queryVector(q); mode = 'semantic (bge-m3) + keyword'; }
      catch (e) { this.p.log('search: local model unavailable (' + e.message + '), keywords only'); }
    }
    const kw = this.keyword(q, pool);
    const scored = [];
    for (const c of pool) {
      let sem = 0;
      const v = qv && this.vec.get(c.id);
      if (v) { for (let i = 0; i < v.length; i++) sem += v[i] * qv[i]; }
      const s = qv ? 0.85 * sem + 0.15 * (kw.get(c.id) || 0) : (kw.get(c.id) || 0);
      if (s > 0) scored.push({ c, s, sem });
    }
    scored.sort((x, y) => y.s - x.s);
    const per = new Map(), res = [];          // at most 2 fragments per page
    for (const r of scored) { const key = r.c.file + '#' + r.c.page; if ((per.get(key) || 0) >= 2) continue; per.set(key, (per.get(key) || 0) + 1); res.push(r); if (res.length >= k) break; }
    return { results: res, mode };
  }

  // ---- Gemini answers, calling the search tool itself
  async ask(q, { code = '', k = 8, maxCalls = 5, onStep } = {}) {
    await this.load();
    const pr = JSON.parse(fs.readFileSync(path.join(this.p.dir, 'prompts', 'answer_agent.json'), 'utf8'));
    const codes = [...new Set(this.chunks.map(c => c.code))].sort();
    const tool = { type: 'function', name: 'search_materials', description: pr.tool_description,
      parameters: { type: 'object', properties: {
        query: { type: 'string', description: 'What to look for, in any language (the index is multilingual).' },
        course: { type: 'string', description: 'Optional course code to restrict the search: ' + codes.join(', ') } }, required: ['query'] } };
    const found = [], seen = new Map(), trace = [];
    const run = async (query, course) => {
      const { results, mode } = await this.search(query, { k, code: course || code });
      trace.push({ query, course: course || code || '', n: results.length, mode });
      if (onStep) onStep(trace[trace.length - 1]);
      return results.map(r => {
        if (!seen.has(r.c.id)) { found.push(r); seen.set(r.c.id, found.length); }
        const n = seen.get(r.c.id), c = r.c;
        return `[${n}] ${c.course} · ${c.week} · ${path.basename(c.file)}${c.page ? ' p.' + c.page : ''}\n${c.text}`;
      }).join('\n\n---\n\n') || 'No fragments found for this query.';
    };
    // first search for the question itself, so the model starts with material in hand
    const first = await run(q, code);
    const user = pr.instruction.replace('{{question}}', q).replace('{{course}}', code || 'any').replace('{{context}}', first);
    let history = [{ type: 'user_input', content: [{ type: 'text', text: user }] }], answer = '';
    try {
      for (let turn = 0; turn <= maxCalls; turn++) {
        const j = await this.p.gemini.agentNow({ system: pr.system, input: history, tools: [tool],
          toolChoice: turn === maxCalls ? 'none' : 'auto', est: Math.ceil(JSON.stringify(history).length / 3) + 1500 });
        const steps = j.steps || [];
        history = history.concat(steps);
        const calls = steps.filter(s => s.type === 'function_call');
        if (!calls.length) {
          const out = steps.filter(s => s.type === 'model_output');
          answer = out.length ? out[out.length - 1].content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
          break;
        }
        for (const fc of calls) {
          const args = typeof fc.arguments === 'string' ? JSON.parse(fc.arguments || '{}') : (fc.arguments || {});
          const text = await run(String(args.query || q), args.course ? String(args.course) : '');
          history.push({ type: 'function_result', name: fc.name, call_id: fc.id, result: [{ type: 'text', text }] });
        }
      }
    } catch (e) {
      if (!found.length) throw e;
      this.p.log('ask: tool calling failed (' + e.message + '); answering from the first search');
      const pr2 = JSON.parse(fs.readFileSync(path.join(this.p.dir, 'prompts', 'answer.json'), 'utf8'));
      const text = pr2.instruction.replace('{{question}}', q).replace('{{context}}', first);
      const data = await this.p.gemini.askNow({ system: pr2.system, schema: pr2.schema, parts: [{ text }], est: Math.ceil(text.length / 3) + 1500 });
      answer = data.answer;
    }
    const cited = [...new Set([...String(answer).matchAll(/\[(\d+)\]/g)].map(m => +m[1]))].filter(n => n >= 1 && n <= found.length);
    return { answer: answer || 'No answer.', results: found, sources: cited, trace, mode: trace.map(t => `search “${t.query}”${t.course ? ' in ' + t.course : ''}`).join(' → ') };
  }
  async saveQA(q, res) {
    await this.p.ensureDir('Q&A');
    const name = `Q&A/${new Date().toISOString().slice(0, 10)} ${q.replace(/[\\/:*?"<>|#^[\]]/g, ' ').slice(0, 80).trim()}.md`;
    const src = res.results.map((r, i) => `${i + 1}. ${link(r.c)} — ${r.c.course} · ${r.c.week}`).join('\n');
    await this.a.write(name, `# ${q}\n\n${res.answer}\n\n## Sources\n\n${src}\n`);
    return name;
  }

  // ---- link every drill question without a ref to the best fragment of its own course (keywords, instant)
  async linkQuestions() {
    await this.load();
    if (!(await this.a.exists('_bank'))) return;
    let n = 0, files = 0;
    for (const t of (await this.a.list('_bank')).folders)
      for (const s of (await this.a.list(t)).folders)
        for (const f of (await this.a.list(s)).files) {
          if (!f.endsWith('.json') || f.endsWith('_subject.json')) continue;
          const m = JSON.parse(await this.a.read(f));
          const code = f.split('/')[2];
          const pool = this.chunks.filter(c => c.code === code);
          if (!pool.length) continue;
          const wk = m.week != null ? new RegExp('\\b' + m.week + '\\b') : null;
          let changed = false;
          for (const q of m.questions || []) {
            if (q.ref) continue;
            const kw = this.keyword(`${q.q} ${q.answer}`, pool);
            let best = null, bs = 0;
            for (const [id, sc] of kw) { const c = this.byId.get(id); const s2 = sc + (wk && wk.test(c.week) ? 0.15 : 0); if (s2 > bs) { bs = s2; best = c; } }
            if (!best || bs < 0.3) continue;
            q.ref = { file: best.file, page: best.page, title: best.title, course: best.course, snippet: best.text.slice(0, 700), score: Math.round(bs * 100) / 100 };
            changed = true; n++;
          }
          if (changed) { await this.a.write(f, JSON.stringify(m, null, 1)); files++; }
        }
    if (n) { this.p.log(`index: linked ${n} drill questions in ${files} modules to their material`); this.p.later('drill', () => this.p.engine('drill')); }
  }

  // ---- one-time setup of the embedding Python: venv + torch (CUDA 12.6 build, supports GTX 10xx) + sentence-transformers
  async install() {
    const home = path.join(os.homedir(), '.study-pipeline');
    const venv = path.join(home, 'venv');
    const sh = (cmd, args) => new Promise((resolve, reject) => {
      this.p.log('  $ ' + [cmd, ...args].join(' '));
      const pr = child.spawn(cmd, args, { windowsHide: true });
      const eat = d => d.toString('utf8').split(/\r?\n/).forEach(l => l.trim() && !/already satisfied/i.test(l) && this.p.log('  ' + l));
      pr.stdout.on('data', eat); pr.stderr.on('data', eat);
      pr.on('error', reject); pr.on('close', c => c ? reject(new Error(cmd + ' exited with ' + c)) : resolve());
    });
    fs.mkdirSync(home, { recursive: true });
    if (!fs.existsSync(path.join(venv, 'Scripts', 'python.exe'))) await sh(this.p.settings.python, ['-m', 'venv', venv]);
    const py = path.join(venv, 'Scripts', 'python.exe');
    await sh(py, ['-m', 'pip', 'install', '--upgrade', 'torch', '--index-url', 'https://download.pytorch.org/whl/cu126']);
    await sh(py, ['-m', 'pip', 'install', '--upgrade', 'sentence-transformers']);
    this.p.settings.embedPython = py; await this.p.saveSettings();
    this.p.log('  embedding Python ready: ' + py + ' (bge-m3 downloads on first use, ~2.3 GB)');
  }
}

function link(c) {
  const f = c.file;
  if (/^https?:/.test(f)) return `[${c.title || f}](${f})`;
  const anchor = /\.pdf$/i.test(f) && c.page ? `#page=${c.page}` : '';
  return `[[${f}${anchor}|${(c.title || path.basename(f)).replace(/[|\]]/g, ' ')}]]`;
}

// ---------------------------------------------------------------- search tab
class SearchView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; }
  getViewType() { return SEARCH_VIEW; }
  getDisplayText() { return 'Search materials'; }
  getIcon() { return 'search'; }
  async onOpen() {
    const p = this.plugin, c = this.contentEl; c.empty(); c.addClass('sp-search');
    const bar = c.createDiv('sp-sbar');
    this.q = bar.createEl('input', { type: 'search', placeholder: 'Ask or search the course materials (RU / EN)…' });
    this.course = bar.createEl('select');
    this.course.createEl('option', { value: '', text: 'All courses' });
    await p.index.load();
    const codes = [...new Map(p.index.chunks.map(x => [x.code, x.course])).entries()].sort();
    for (const [code, name] of codes) this.course.createEl('option', { value: code, text: `${code} — ${name}` });
    const b1 = bar.createEl('button', { text: 'Search' }), b2 = bar.createEl('button', { text: 'Ask Gemini', cls: 'mod-cta' });
    this.info = c.createDiv({ cls: 'sp-muted' });
    this.out = c.createDiv('sp-results');
    b1.onclick = () => this.run(false); b2.onclick = () => this.run(true);
    this.q.onkeydown = e => { if (e.key === 'Enter') this.run(e.ctrlKey || e.metaKey); };
    const st = p.index.stats();
    this.info.setText(`${st.chunks} fragments, ${st.vectors} embedded (${st.model || 'no local index yet'}). Enter = search, Ctrl+Enter = ask Gemini.`);
    this.q.focus();
    p.index.ensureServer().catch(() => {});          // warm the model up while the user types
  }
  async run(ask) {
    const p = this.plugin, q = this.q.value.trim(); if (!q) return;
    this.out.empty(); this.info.setText(ask ? 'Gemini is searching the materials…' : 'Searching…');
    try {
      const code = this.course.value;
      const res = ask
        ? await p.index.ask(q, { code, onStep: t => this.info.setText(`Gemini searched “${t.query}”${t.course ? ' in ' + t.course : ''} (${t.n} fragments)…`) })
        : await p.index.search(q, { code, k: 15 });
      this.info.setText(`${res.results.length} fragments · ${res.mode}`);
      if (ask) {
        const box = this.out.createDiv('sp-answer');
        await MarkdownRenderer.render(this.app, res.answer || '', box, '', this);
        const row = box.createDiv('sp-row');
        row.createEl('button', { text: 'Save to Q&A' }).onclick = async () => { const f = await p.index.saveQA(q, res); new Notice('Saved ' + f); this.app.workspace.openLinkText(f, '', true); };
      }
      res.results.forEach((r, i) => { if (!ask || !res.sources.length || res.sources.includes(i + 1)) this.card(r, i + 1, ask); });
    } catch (e) { this.info.setText('Failed: ' + e.message); }
  }
  card(r, n, cited) {
    const c = r.c, d = this.out.createDiv('sp-hit' + (cited ? ' is-cited' : ''));
    const h = d.createDiv('sp-hit-head');
    h.createSpan({ cls: 'sp-n', text: `[${n}]` });
    h.createSpan({ cls: 'sp-hit-title', text: c.title || path.basename(c.file) });
    h.createSpan({ cls: 'sp-muted', text: ` ${(r.s * 100).toFixed(0)}%` });
    d.createDiv({ cls: 'sp-muted', text: `${c.course} · ${c.week} · ${path.basename(c.file)}${c.page ? ' p.' + c.page : ''}` });
    d.createDiv({ cls: 'sp-snip', text: c.text.slice(c.title ? c.title.length : 0, 420).trim() + (c.text.length > 420 ? ' …' : '') });
    const row = d.createDiv('sp-row');
    row.createEl('button', { text: 'Open source' }).onclick = () => openSource(this.app, c);
    row.createEl('button', { text: 'Show in canvas' }).onclick = () => openInCanvas(this.app, c);
    row.createEl('button', { text: 'Copy link' }).onclick = () => { navigator.clipboard.writeText(link(c)); new Notice('Link copied'); };
  }
}

function openSource(app, c) {
  if (/^https?:/.test(c.file)) return window.open(c.file);
  const anchor = /\.pdf$/i.test(c.file) && c.page ? `#page=${c.page}` : '';
  app.workspace.openLinkText(c.file + anchor, '', true);
}
async function openInCanvas(app, c) {
  const head = '## ' + (c.title || '').trim();
  for (const kind of ['Lectures', 'Practice']) {
    const p = `${c.course}/${c.course} — ${kind}.canvas`;
    if (!(await app.vault.adapter.exists(p))) continue;
    const data = JSON.parse(await app.vault.adapter.read(p));
    const node = data.nodes.find(n => n.type === 'text' && n.text.startsWith(head));
    if (!node) continue;
    const leaf = app.workspace.getLeaf('tab');
    await leaf.openFile(app.vault.getAbstractFileByPath(p));
    for (let t = 0; t < 40 && !(leaf.view.canvas && leaf.view.canvas.nodes.get(node.id)); t++) await sleep(100);
    const cv = leaf.view.canvas, cn = cv && cv.nodes.get(node.id);
    if (cn) { cv.zoomToBbox(cn.getBBox()); cv.select(cn); }
    return;
  }
  new Notice('This fragment is not on a canvas');
}

return { Index, SearchView, SEARCH_VIEW };
};
