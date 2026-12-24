"""Exact source locations for drill questions.

ref = {"file": vault path, "page": PDF page / slide (1-based), "cell": notebook cell (1-based), "line": markdown line (1-based),
       "title", "course", "quote": the sentence that supports the answer, copied verbatim from the source,
       "before" / "after": the neighbouring text, "score": similarity 0..1, "exact": true when a person or Gemini gave the
       page and it must not be re-matched, "weak": true when only the page is known}

A quote is always cut out of the source text itself, so it exists there by construction; quotes that come from elsewhere
(Gemini, a person) go through find_quote() and are dropped when the source does not contain them.

Matching uses bge-m3 through the local server (engine step "serve") plus keywords; without the server, keywords alone.
A question nothing matches well enough gets no ref: no source is better than a wrong one.
"""
import array, functools, glob, json, math, os, re, unicodedata, urllib.request

from .bank import answer_text
from .mathtext import plain

PORT = 8766
LOW = {'sem': 0.58, 'kw': 0.45}         # below this a sentence does not count as support
WORD = re.compile(r'[^\W_]{3,}')
STOP = set('the and for are that this with from what which when where how why does not but its was were has have can into than then '
           'only each all any one two may must being been also between their there these those they will would about over under more '
           'most following called given used uses use using какой какая какие какое что это как для или при над под его она они так '
           'чем был была были если только также между через после перед'.split())


def words(s):
    return [w for w in (x.lower() for x in WORD.findall(s or '')) if w not in STOP]


@functools.lru_cache(maxsize=None)
def wordset(s):
    return frozenset(words(s))


@functools.lru_cache(maxsize=None)
def cyrillic(s):
    s = s.lower()
    return len(re.findall('[а-яё]', s)) > len(re.findall('[a-z]', s))


def squash(s):
    """text reduced to what survives PDF extraction: no spaces, hyphens, accents of style or case"""
    s = unicodedata.normalize('NFKC', s or '').lower()
    return re.sub(r'[\W_]+', '', s)


# ---------------------------------------------------------------- source text
def _sentences(text):
    text = re.sub(r'[ \t\r\n]+', ' ', text).strip()
    out = []
    for s in re.split(r'(?<=[.!?;])\s+(?=[A-ZА-ЯЁ(“"«\d•])', text):
        while len(s) > 320:
            k = s.rfind(' ', 120, 300)
            k = k if k > 0 else 300
            out.append(s[:k]); s = s[k:].strip()
        if s:
            out.append(s)
    return out


def _bare(md):
    """markdown -> the words a reader sees (images, link targets and heading marks removed)"""
    md = re.sub(r'!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)|<[^>]{1,200}>', ' ', md)
    md = re.sub(r'\[\[(?:[^\]|]*\|)?([^\]]*)\]\]|\[([^\]]*)\]\([^)]*\)', lambda m: m.group(1) or m.group(2) or '', md)
    md = re.sub(r'^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+', '', re.sub(r'\*\*|__|`', '', md))
    md = re.sub(r'(?<![\w*$])\*(?=\S)([^*$]+?)(?<=\S)\*(?![\w*])', r'\1', md)                # *emphasis*
    if md.count('|') > 1 and '$' not in md:                                                # a table row
        md = ' · '.join(c.strip() for c in md.split('|') if re.search(r'\w', c))
    return md.strip()


class Sources:
    """segments of a file: [{'t': text, 'page' | 'cell' | 'line': n}], in reading order"""
    def __init__(self, vault):
        self.vault, self.cache, self.notes = vault, {}, None

    def _notes(self, rel):
        if self.notes is None:
            st = os.path.join(self.vault, '.moodlecanvas')
            self.notes = {}
            for f in ('extract.json', 'extract_ai.json'):          # Gemini's notes win over the local extraction
                p = os.path.join(st, f)
                if os.path.exists(p):
                    self.notes.update({k: v for k, v in json.load(open(p, encoding='utf-8')).items() if v})
        return self.notes.get(rel) or []

    def get(self, rel):
        if rel in self.cache:
            return self.cache[rel]
        path, ext, segs = os.path.join(self.vault, rel), os.path.splitext(rel)[1].lower(), []
        try:
            if ext == '.pdf':
                import pymupdf
                with pymupdf.open(path) as d:
                    for n, page in enumerate(d, 1):
                        for b in page.get_text('blocks'):
                            if b[6] == 0:
                                segs += [{'t': s, 'page': n} for s in _sentences(b[4])]
            elif ext == '.ipynb':
                for n, c in enumerate(json.load(open(path, encoding='utf-8')).get('cells', []), 1):
                    src = ''.join(c.get('source', []))
                    if c.get('cell_type') == 'markdown':
                        for l in src.split('\n'):
                            segs += [{'t': s, 'cell': n} for s in _sentences(_bare(l))]
                    else:
                        segs += [{'t': l.strip(), 'cell': n, 'code': True} for l in src.split('\n') if l.strip()]
            elif ext in ('.md', '.txt'):
                for n, l in enumerate(open(path, encoding='utf-8', errors='replace').read().split('\n'), 1):
                    segs += [{'t': s, 'line': n} for s in _sentences(_bare(l))]
        except Exception:
            segs = []
        if not any(len(s['t']) > 20 for s in segs):                 # scanned PDF, pptx, docx, odt, odp: the extracted notes
            segs = []
            for n, note in enumerate(self._notes(rel), 1):
                for l in [note.get('title', '')] + (note.get('md') or '').split('\n'):
                    segs += [{'t': s, 'page': n} for s in _sentences(_bare(l))]
        segs = [s for s in segs if re.search(r'\w', s['t'])]
        for i, s in enumerate(segs):
            s['i'] = i
        self.cache[rel] = segs
        return segs


def place(seg):
    return next(((k, seg[k]) for k in ('page', 'cell', 'line') if k in seg), (None, None))


def around(segs, i, j=None, chars=170):
    """(before, after): neighbouring text of the same page / cell (or nearby lines)"""
    j = i if j is None else j
    same = (lambda a, b: abs(a['line'] - b['line']) <= 6) if 'line' in segs[i] else (lambda a, b: place(a) == place(b))
    nl = '\n' if segs[i].get('code') else ' '
    b, a, k = '', '', i - 1
    while k >= 0 and same(segs[k], segs[i]) and len(b) < chars:
        b = segs[k]['t'] + (nl + b if b else ''); k -= 1
    k = j + 1
    while k < len(segs) and same(segs[k], segs[j]) and len(a) < chars:
        a = (a + nl if a else '') + segs[k]['t']; k += 1
    return b[-2 * chars:], a[:2 * chars]


def find_quote(segs, quote, near=None):
    """(first, last) segment that contains the quote, or None. near = {'page': n} prefers the closest place."""
    want = squash(plain(quote))
    if len(want) < 8:
        return None
    text, owner = '', []
    for s in segs:
        q = squash(s['t']); text += q; owner += [s['i']] * len(q)
    hits, k = [], text.find(want)
    while k >= 0:
        hits.append((owner[k], owner[k + len(want) - 1])); k = text.find(want, k + 1)
    if not hits:
        return None
    key, val = next(iter(near.items())) if near else (None, None)
    return min(hits, key=lambda h: abs(segs[h[0]].get(key, 0) - val) if key and val else 0)


# ---------------------------------------------------------------- matching
class Embedder:
    def __init__(self):
        self.on, self.vec = None, {}

    def __call__(self, texts):
        """unit vectors for texts, or None when the local model is not running"""
        if self.on is None:
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{PORT}/', timeout=3).read(); self.on = True
            except OSError:
                self.on = False
        if not self.on:
            return None
        todo = [t for t in dict.fromkeys(texts) if t not in self.vec]
        for i in range(0, len(todo), 256):
            req = urllib.request.Request(f'http://127.0.0.1:{PORT}/embed', data=json.dumps({'texts': todo[i:i + 256]}).encode(),
                                         headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=300) as r:
                for t, v in zip(todo[i:i + 256], json.load(r)['vectors']):
                    self.vec[t] = array.array('f', v)
        return [self.vec[t] for t in texts]


def dots(q, vecs):
    try:
        import numpy as np
        return (np.frombuffer(b''.join(vecs), dtype='float32').reshape(len(vecs), -1) @ np.frombuffer(q, dtype='float32')).tolist()
    except ImportError:
        return [sum(x * y for x, y in zip(q, v)) for v in vecs]


class Matcher:
    def __init__(self, vault, log=print):
        self.vault, self.log, self.src, self.emb, self.pools = vault, log, Sources(vault), Embedder(), {}
        p = os.path.join(vault, '.moodlecanvas', 'embed', 'chunks.json')
        self.chunks = json.load(open(p, encoding='utf-8')) if os.path.exists(p) else []
        self.titles = {(c['file'], c['page']): c['title'] for c in reversed(self.chunks)}
        self.course = {c['file']: c['course'] for c in self.chunks}
        self.week = {c['file']: c['week'] for c in self.chunks}

    def cands(self, segs):
        """sentences, and pairs of short neighbours on the same page (a heading with its bullet)"""
        out = []
        for s in segs:
            if len(s['t']) >= 12 and len(words(s['t'])) >= 2:
                out.append((s['i'], s['i']))
            n = segs[s['i'] + 1] if s['i'] + 1 < len(segs) else None
            if n and place(n) == place(s) and len(s['t']) + len(n['t']) < 170 and len(words(s['t'] + ' ' + n['t'])) >= 3:
                out.append((s['i'], n['i']))
        return out

    def best(self, q, files, week=None, only=None):
        """[(score, file, first, last)] best first. only = {'page': n}: stay on that page."""
        query = f"{plain(q['q'])} {plain(q['answer'])}. {plain(q.get('why', ''))}"
        pool = []
        for f in files:
            segs = self.src.get(f)
            if f not in self.pools:
                self.pools[f] = [(a, b, ' '.join(s['t'] for s in segs[a:b + 1])) for a, b in self.cands(segs)]
            for a, b, t in self.pools[f]:
                if only and any(segs[a].get(k) != v for k, v in only.items()):
                    continue
                pool.append((f, a, b, t))
        if not pool:
            return []
        qw = set(words(query)); aw = set(words(plain(q['answer'])))
        toks = [wordset(t) for _, _, _, t in pool]
        df = {w: 1 + sum(w in t for t in toks) for w in qw}
        idf = {w: math.log(1 + len(pool) / df[w]) for w in qw}
        full = sum(sorted(idf.values(), reverse=True)[:8]) or 1
        kw = [min(1, (sum(idf[w] for w in t & qw) + 0.5 * sum(idf[w] for w in t & aw)) / full) for t in toks]
        vq, sem = self.emb([query]), None
        if vq:
            sem = dots(vq[0], self.emb([t for _, _, _, t in pool]))
        ru, out = cyrillic(q['q'] + q.get('why', '')), []
        for i, (f, a, b, t) in enumerate(pool):
            s = 0.8 * sem[i] + 0.2 * kw[i] if sem else kw[i]
            if week is not None and re.search(rf'\b{week}\b', self.week.get(f, '')):
                s += 0.02
            if cyrillic(t) != ru:
                s -= 0.05
            out.append((s - 0.01 * (b - a), f, a, b))
        out.sort(key=lambda x: -x[0])
        return out

    def ref(self, f, a, b, score=None, **more):
        segs = self.src.get(f)
        key, n = place(segs[a])
        before, after = around(segs, a, b)
        nl = '\n' if segs[a].get('code') else ' '
        title = self.titles.get((f, n), '') if key == 'page' else ''
        if not title and key == 'page' and not f.endswith('.pdf'):
            title = (self.src._notes(f)[n - 1:n] or [{}])[0].get('title', '')
        r = {'file': f, key: n, 'title': title, 'course': self.course.get(f, f.split('/')[0]),
             'quote': nl.join(s['t'] for s in segs[a:b + 1]), 'before': before, 'after': after}
        if segs[a].get('code'):
            r['code'] = True
        if score is not None:
            r['score'] = round(score, 2)
        r.update(more)
        return {k: v for k, v in r.items() if v not in ('', None)}


    def term(self, q, hits):
        """vocabulary: the best line that contains the answer itself, word for word"""
        want = plain(q['answer']).strip().lower()
        if len(want) < 5 or len(want) > 60:
            return None
        rx = re.compile(r'(?<!\w)' + re.escape(want) + r'(?!\w)')
        return next((h for h in hits if rx.search(' '.join(s['t'] for s in self.src.get(h[1])[h[2]:h[3] + 1]).lower())), None)

    def place_only(self, r):
        """an older ref whose page has no sentence that states the answer: the place stays, no quote is claimed"""
        out = {k: r[k] for k in ('file', 'page', 'title', 'course') if r.get(k)}
        if r['file'].endswith('.md'):                          # 'page' of a note = number of a section: use the line of its heading
            segs = self.src.get(r['file'])
            hit = find_quote(segs, r.get('title', ''))
            out.pop('page', None)
            if hit:
                out['line'] = segs[hit[0]]['line']
        out['weak'] = True
        return out


def files_of(m, code, tri):
    fs = sorted({c['file'] for c in m.chunks if c['code'] == code and c['tri'] == tri and os.path.isfile(os.path.join(m.vault, c['file']))})
    return [f for f in fs if not f.endswith('.md')] or fs          # .md next to real materials = activity stubs and own notes


def run(vault, log=print, only=None):
    """give every question without a quote its exact place; questions that already have one are left alone"""
    m = Matcher(vault, log)
    total = none = weak = 0
    for path in sorted(glob.glob(os.path.join(vault, '_bank', '*', '*', '*.json'))):
        rel = os.path.relpath(path, os.path.join(vault, '_bank')).replace(os.sep, '/')
        if rel.endswith('_subject.json') or (only and not any(rel.startswith(o) for o in only)):
            continue
        raw = open(path, encoding='utf-8').read()
        mod = json.loads(raw)
        tri, code = rel.split('/')[:2]
        files, changed = None, 0
        for q in mod.get('questions', []):
            r, typed = q.get('ref'), {**q, 'answer': answer_text(q)} if q.get('type') else q
            if q.get('noref') or (r and (r.get('quote') or r.get('exact') or r.get('weak'))):
                continue
            low, known = LOW['sem' if m.emb(['x']) else 'kw'], False
            if r and r.get('file') and os.path.splitext(r['file'])[1] and r.get('page') and tri != 'T2':
                known = True
                hit = m.best(typed, [r['file']], only={'page': r['page']} if not r['file'].endswith(('.md', '.ipynb')) else None)
            else:
                files = files if files is not None else files_of(m, code, tri)
                hit = m.best(typed, files, week=mod.get('week'))
            total += 1; changed += 1
            if hit and hit[0][0] >= low:
                q['ref'] = m.ref(hit[0][1], hit[0][2], hit[0][3], hit[0][0])
            elif known:
                t = m.term(typed, hit) if mod.get('kind') in ('vocab', 'terms') else None
                q['ref'] = m.ref(t[1], t[2], t[3], t[0]) if t else m.place_only(r); weak += not t
            else:
                q.pop('ref', None); q['noref'] = True; none += 1
        if changed:
            if json.load(open(path, encoding='utf-8')) != json.loads(raw):
                log(f'  ! {rel} changed meanwhile, skipped'); continue
            save(path, mod)
            log(f'  {rel}: {changed} located')
    log(f'locate: {total} questions, {weak} with a page but no sentence, {none} without a reliable source')
    return total


def save(path, mod):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(mod, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)
