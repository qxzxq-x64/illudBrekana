"""Cut every course material into search chunks for the embedding index.

Sources (per course in .moodlecanvas/manifest.json, plus local markdown courses <dir>/.moodlecanvas):
  * notes of every file: Gemini notes (.moodlecanvas/extract_ai.json) when present, else the local extraction
  * activity texts (assignment descriptions, pages, labels) and fetched link pages
  * markdown study notes saved inside course folders (summaries, revision, mock exams ...)
Output: .moodlecanvas/embed/chunks.json
  [{"id", "course", "code", "tri", "week", "file", "page", "title", "text"}]
The id is a hash of the text, so an unchanged chunk keeps its embedding across rebuilds.
"""
import glob, hashlib, json, os, re

MAX = 2400          # characters per chunk (well below the embedding model's 8k-token limit)
GROUP = 6000        # with GROUPING on, older terms and local courses merge consecutive slides/pages up to this
GROUPING = False    # size (was needed for Gemini's 1000-texts-a-day embedding quota; the local bge-m3 has none)
MIN = 40


CODE = 600         # characters kept of each code / output block (notebook dumps add nothing to search)


def clean(md):
    md = re.sub(r'!\[\[[^\]]*\]\]', '', md or '')                     # image embeds
    md = re.sub(r'```[^\n]*\n(.*?)```', lambda m: '```\n' + (m.group(1)[:CODE] + (' …' if len(m.group(1)) > CODE else '')) + '\n```', md, flags=re.S)
    md = '\n'.join(l if len(l) <= 600 else l[:600] + ' …' for l in md.split('\n'))
    md = re.sub(r'\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]', lambda m: m.group(2) or os.path.basename(m.group(1)), md)
    md = re.sub(r'<[^>]{1,200}>', ' ', md)
    md = re.sub(r'[ \t]+', ' ', md)
    return re.sub(r'\n{3,}', '\n\n', md).strip()


def pieces(text, limit=MAX):
    """split long text at paragraph boundaries"""
    if len(text) <= limit:
        return [text]
    out, cur = [], ''
    for para in re.split(r'\n\s*\n', text):
        while len(para) > limit:
            out.append(para[:limit]); para = para[limit:]
        if len(cur) + len(para) + 2 > limit and cur:
            out.append(cur); cur = ''
        cur = (cur + '\n\n' + para) if cur else para
    if cur:
        out.append(cur)
    return out


def trimester(cat):
    m = re.search(r'(\d+)', cat or '')
    return 'T' + m.group(1) if m else ''


def run(vault, log=print):
    st = os.path.join(vault, '.moodlecanvas')
    J = lambda p, d: json.load(open(p, encoding='utf-8')) if os.path.exists(p) else d
    man = J(os.path.join(st, 'manifest.json'), {'courses': {}})
    ext = J(os.path.join(st, 'extract.json'), {})
    ai = J(os.path.join(st, 'extract_ai.json'), {})
    links = J(os.path.join(st, 'links.json'), {})
    subs = J(os.path.join(st, 'subjects.json'), {})
    out, seen = [], set()

    def add(course, code, tri, week, file, page, title, text, limit=MAX):
        text = clean(text)
        title = clean(title)
        if len(text) < MIN and len(title) < MIN:
            return
        for k, part in enumerate(pieces(text, limit)):
            body = f'{title}\n\n{part}' if title and not part.startswith(title) else part
            cid = hashlib.sha1(f'{file}|{body}'.encode('utf-8')).hexdigest()[:16]
            if cid in seen:
                continue
            seen.add(cid)
            out.append({'id': cid, 'course': course, 'code': code, 'tri': tri, 'week': week, 'file': file,
                        'page': page, 'part': k, 'title': title, 'text': body})

    links_by_mid = {}
    for v in links.values():
        links_by_mid.setdefault(str(v.get('mid')), []).append(v)
    courses = list(man['courses'].values())
    # local markdown courses keep their own manifest inside the course folder
    for p in glob.glob(os.path.join(vault, '*', '.moodlecanvas', 'manifest.json')):
        for c in J(p, {'courses': {}})['courses'].values():
            c = dict(c, local=os.path.basename(os.path.dirname(os.path.dirname(p))))
            courses.append(c)
    latest = max((trimester(c.get('category', '')) for c in courses), default='')
    sec_buf = {}
    for c in courses:
        name = c.get('local') or c['name']
        code = (subs.get(name) or {}).get('code') or name
        tri = trimester(c.get('category', ''))
        fine = not GROUPING or (bool(tri) and tri == latest)   # one chunk per slide/page
        for j in c['jobs']:
            week = j.get('section', '')
            for f in j.get('files', []):
                notes = ai.get(f) or ext.get(f) or []
                if fine:
                    for i, n in enumerate(notes):
                        add(name, code, tri, week, f, i + 1, n.get('title', ''), n.get('md', ''))
                    continue
                buf, first, ftitle = [], 1, ''
                for i, n in enumerate(notes):
                    body = clean(n.get('md', ''))
                    piece = (f"### {clean(n.get('title', ''))}\n{body}").strip()
                    if buf and sum(len(x) for x in buf) + len(piece) > GROUP:
                        add(name, code, tri, week, f, first, ftitle, '\n\n'.join(buf), GROUP); buf, first = [], i + 1
                    if not buf:
                        ftitle = clean(n.get('title', ''))
                    buf.append(piece)
                if buf:
                    add(name, code, tri, week, f, first, ftitle, '\n\n'.join(buf), GROUP)
            txt = j.get('text') or j.get('desc') or ''
            if txt:
                rel = (f"{c['local']}/" if c.get('local') else '') + (j.get('dir') or name)
                if fine:
                    add(name, code, tri, week, rel, 0, j.get('name', ''), txt)
                else:                                   # older terms: activity texts of a section share chunks
                    sb = sec_buf.setdefault((name, week), {'parts': [], 'file': rel, 'title': j.get('name', ''), 'code': code, 'tri': tri})
                    sb['parts'].append(f"### {clean(j.get('name', ''))}\n{clean(txt)}")
                    if sum(len(x) for x in sb['parts']) > GROUP:
                        add(name, code, tri, week, sb['file'], 0, sb['title'], '\n\n'.join(sb['parts']), GROUP)
                        del sec_buf[(name, week)]
            for v in links_by_mid.get(str(j.get('id')), []):
                if v.get('md') and not v.get('file'):
                    add(name, code, tri, week, v.get('url', ''), 0, v.get('title', ''), v['md'])
    for (name, week), sb in sec_buf.items():
        add(name, sb['code'], sb['tri'], week, sb['file'], 0, sb['title'], '\n\n'.join(sb['parts']), GROUP)
    # markdown study notes inside course folders (not generated activity stubs already covered)
    covered = {x['file'] for x in out}
    for c in courses:
        name = c.get('local') or c['name']
        for p in glob.glob(os.path.join(vault, glob.escape(name), '**', '*.md'), recursive=True):
            rel = os.path.relpath(p, vault).replace(os.sep, '/')
            if '/assets/' in rel or '/links/' in rel or rel in covered:
                continue
            text = open(p, encoding='utf-8', errors='replace').read()
            text = re.sub(r'^---\n.*?\n---\n', '', text, flags=re.S)
            sections = re.split(r'\n(?=#{1,3} )', text)
            code = (subs.get(name) or {}).get('code') or name
            t = trimester(c.get('category', ''))
            wk = os.path.dirname(rel).split('/')[-1]
            fine = not GROUPING or (bool(t) and t == latest)
            buf, first = [], 1
            for k, s in enumerate(sections):
                m = re.match(r'#{1,3} (.+)', s)
                title = m.group(1) if m else os.path.basename(rel)[:-3]
                if fine:
                    add(name, code, t, wk, rel, k + 1, title, s[m.end():] if m else s)
                    continue
                if buf and sum(len(x) for x in buf) + len(s) > GROUP:     # older terms: merge sections
                    add(name, code, t, wk, rel, first, os.path.basename(rel)[:-3], '\n\n'.join(buf), GROUP); buf, first = [], k + 1
                buf.append(s)
            if buf:
                add(name, code, t, wk, rel, first, os.path.basename(rel)[:-3], '\n\n'.join(buf), GROUP)
    os.makedirs(os.path.join(st, 'embed'), exist_ok=True)
    json.dump(out, open(os.path.join(st, 'embed', 'chunks.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    by = {}
    for x in out:
        by[x['course']] = by.get(x['course'], 0) + 1
    log(f'chunks: {len(out)} for {len(by)} courses ({sum(len(x["text"]) for x in out) // 1000}k chars)')
    return out
