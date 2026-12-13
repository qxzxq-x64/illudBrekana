// Runs INSIDE the Moodle page (Obsidian webview, the user's own signed-in session).
// The plugin injects this file and calls window.__sp.* through webview.executeJavaScript.
(() => {
  if (window.__sp) return;
  const sp = window.__sp = { log: [], blobs: {} };
  const say = s => { sp.log.push(s); if (sp.log.length > 400) sp.log.splice(0, 200); };
  const dec = s => { const t = document.createElement('textarea'); t.innerHTML = s || ''; return t.value; };
  const TEXT_MODS = ['assign', 'quiz', 'feedback', 'forum', 'url', 'label', 'page', 'lesson', 'choice', 'workshop'];

  sp.signedIn = () => !!(window.M && M.cfg && M.cfg.sesskey) && !location.href.includes('/login/');

  async function ajax(method, args) {
    const r = await fetch(`/lib/ajax/service.php?sesskey=${M.cfg.sesskey}&info=${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ index: 0, methodname: method, args }]) });
    const j = await r.json();
    if (j[0].error) throw new Error(method + ': ' + ((j[0].exception && j[0].exception.message) || JSON.stringify(j[0])));
    return j[0].data;
  }

  // HTML fragment -> markdown-ish text (same rules as the old Python crawler)
  function textMd(el) {
    if (!el) return '';
    el = el.cloneNode(true);
    el.querySelectorAll('strong, b').forEach(b => { const t = b.textContent.trim(); if (t) b.replaceWith(`**${t}**`); });
    el.querySelectorAll('a[href]').forEach(a => {
      const t = a.textContent.replace(/\s+/g, ' ').trim(), h = a.getAttribute('href');
      if (/^https?:/.test(h) && t) a.replaceWith(`[${t}](${h})`);
    });
    el.querySelectorAll('li').forEach(li => li.prepend('\n- '));
    el.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    el.querySelectorAll('p, div, h1, h2, h3, h4, ul, ol').forEach(p => p.after('\n\n'));
    let t = el.textContent;
    t = t.replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n');
    return t.replace(/\n{3,}/g, '\n\n').trim();
  }

  sp.courses = async () => {
    const d = await ajax('core_course_get_enrolled_courses_by_timeline_classification',
      { offset: 0, limit: 0, classification: 'all', sort: 'fullname' });
    return d.courses.map(c => ({ id: String(c.id), fullname: dec(c.fullname), category: c.coursecategory || '',
      start: c.startdate, end: c.enddate, hidden: !!c.hidden }));
  };

  async function state(cid) {
    const st = JSON.parse(await ajax('core_courseformat_get_state', { courseid: +cid }));
    const cms = {}; st.cm.forEach(c => cms[c.id] = c);
    return st.section.map(s => ({ num: s.number, title: dec(s.title),
      cms: s.cmlist.map(i => cms[i]).filter(Boolean).map(c => ({ id: c.id, mod: c.module, name: dec(c.name),
        visible: c.uservisible !== false, url: c.url })) }));
  }

  async function coursePage(cid) {
    const html = await (await fetch(`/course/view.php?id=${cid}`)).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const mods = {}, sums = {};
    doc.querySelectorAll('li.section, [data-for="section"]').forEach(sec => {
      const num = sec.getAttribute('data-number') || (sec.id || '').replace('section-', '');
      const sm = sec.querySelector('.summarytext');
      if (sm && sm.textContent.trim()) sums[num] = textMd(sm);
    });
    doc.querySelectorAll('li.activity').forEach(a => {
      const mid = (a.id || '').replace('module-', '');
      let d = a.querySelector('.activity-description, .contentafterlink, .description .no-overflow');
      if (a.classList.contains('modtype_label')) d = a.querySelector('.activity-altcontent, .contentwithoutlink, .no-overflow') || d;
      const files = [...a.querySelectorAll('a[href*="pluginfile.php"]')].map(x => x.href.split('?')[0]);
      mods[mid] = { text: d ? textMd(d) : '', files: [...new Set(files)],
        imgs: d ? [...d.querySelectorAll('img[src*="pluginfile.php"]')].map(x => x.src) : [] };
    });
    return { mods, sums };
  }

  async function activity(cm) {
    const ctl = new AbortController();
    const r = await fetch(`/mod/${cm.mod}/view.php?id=${cm.id}`, { signal: ctl.signal });
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('html')) { ctl.abort(); return { files: [r.url.split('?')[0]], text: '', dates: '', ext: null, toCourse: false }; }
    const html = await r.text();
    if (r.url.includes('/course/view.php')) return { files: [], text: '', dates: '', ext: null, toCourse: true };
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const m = (doc.body && doc.body.className || '').match(/\bcontext-(\d+)\b/);
    const ctx = m ? m[1] : null;
    const main = doc.querySelector('#region-main') || doc;
    const files = [];
    main.querySelectorAll('a[href*="pluginfile.php"], img[src*="pluginfile.php"]').forEach(el => {
      const u = new URL(el.getAttribute('href') || el.getAttribute('src'), location.href).href.split('?')[0];
      const mm = u.match(/pluginfile\.php\/(\d+)\//);
      if (ctx && mm && mm[1] !== ctx) return;
      files.push(u);
    });
    let intro = main.querySelector('.activity-description, #intro, .box.generalbox');
    if (cm.mod === 'page') intro = main.querySelector('.box.generalbox, [role="main"]') || intro;
    const dates = [...main.querySelectorAll('[data-region="activity-dates"] div')].map(x => x.textContent.replace(/\s+/g, ' ').trim()).join(' | ');
    let ext = null;
    if (cm.mod === 'url') {
      const a = main.querySelector('.urlworkaround a') || [...main.querySelectorAll('a[href]')].find(x => /^https?:/.test(x.href) && !x.href.startsWith(location.origin));
      ext = a ? a.href : null;
    }
    return { files: [...new Set(files)], text: intro ? textMd(intro) : '', dates, ext, toCourse: false };
  }

  // structure + texts + file URLs of the selected courses (files are downloaded by the plugin)
  sp.crawl = async (cids, includeSubmissions) => {
    sp.log = [];
    const all = Object.fromEntries((await sp.courses()).map(c => [c.id, c]));
    const out = { base: location.origin + '/', courses: {} };
    for (const cid of cids) {
      const c = all[cid];
      if (!c) { say(`! course ${cid} not found`); continue; }
      say(`== ${c.fullname}`);
      const secs = await state(cid);
      const { mods, sums } = await coursePage(cid);
      const jobs = [];
      secs.forEach(s => s.cms.forEach((cm, k) => { if (cm.visible) jobs.push({ cid, sec: s.num, section: s.title, order: k, ...cm }); }));
      let i = 0;
      for (const j of jobs) {
        say(`[${++i}/${jobs.length}] ${j.name}`);
        const page = mods[j.id] || {};
        j.desc = page.text || '';
        let info = { files: [], text: '', dates: '', ext: null, toCourse: true };
        if (!['label', 'attendance'].includes(j.mod)) {
          try { info = await activity(j); } catch (e) { say(`  ! ${j.name}: ${e.message}`); }
        }
        if (info.toCourse || j.mod === 'label') {
          info.files = (page.files || []).concat(page.imgs || []);
          info.text = info.text || page.text || '';
        }
        j.text = info.text; j.dates = info.dates; j.ext = info.ext;
        j.fileUrls = [...new Set(info.files)].filter(u => includeSubmissions || !u.includes('submission_files'));
        j.textMod = TEXT_MODS.includes(j.mod);
        j.link = `${location.origin}/mod/${j.mod}/view.php?id=${j.id}`;
      }
      out.courses[cid] = { fullname: c.fullname, category: c.category, sections: secs, summaries: sums, jobs };
    }
    say('CRAWL DONE');
    return out;
  };

  // downloads are kept in the page and read back in base64 slices (large files cross IPC safely)
  sp.fetchFile = async url => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    sp.blobs[url] = new Uint8Array(buf);
    return buf.byteLength;
  };
  sp.slice = (url, off, len) => {
    const b = sp.blobs[url].subarray(off, off + len);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  };
  sp.drop = url => { delete sp.blobs[url]; };
})();
