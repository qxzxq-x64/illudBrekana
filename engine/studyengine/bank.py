"""Modular question bank -> offline drill HTML.

Layout
  _bank/<TRIMESTER>/<CODE>/_subject.json   {"name": "...", "format": [["1","Part","pts"], ...]}   (optional)
  _bank/<TRIMESTER>/<CODE>/<module>.json   one module = one topic / week / test
  _bank/trimesters.json                    {"T1": "1-й триместр (осень 2026)", ...}           (optional)

Module file
  {
    "title":  "W3 Hugging Face Transformers",      shown on the module button
    "week":   3,                                    optional, used for sorting
    "kind":   "lecture|practice|exam|vocab|grammar|terms|own|other",
    "source": "generated|moodle",                   moodle = copied from a real Moodle test
    "from":   ["AI Essentials.../Week 3/..."],      optional: vault paths the questions were built from
    "questions": [
      {"q": "...", "options": ["...", "..."], "answer": "...", "why": "...",
       "star": true,      optional: appeared in a Moodle test (defaults to source == moodle)
       "keep": true,      optional: do not shuffle options (e.g. "All of the above")
       "src": "...",      optional: where the answer comes from
       "ref": {...}}      optional: exact place in the course material, filled by the "locate" step (see locate.py)
      {"type": "mask", "q": "task", "text": "text with [_1_] and [_2_]", "code": true,
       "blanks": [{"options": ["...", "..."], "answer": "..."}, ...], "why": "..."}       fill in the blanks (never inside a formula)
      {"type": "order", "q": "task", "steps": ["first", "second", ...], "why": "..."}      steps in the right order
    ]
  }
Translations: _bank/<TRIMESTER>/<CODE>/_tr/<module>.<ru|en>.json
  {"title": "...", "questions": {<qhash(ident(q))>: {"q", "why", "options" | "text", "blanks": [[options]] | "steps"}}}
  same order as in the original; a changed question loses its translation because its hash changes

Formulas in q, options, answer and why are LaTeX between \\( \\) (inline) or \\[ \\] (display); see mathtext.py. In JSON every
LaTeX backslash is written twice: "\\\\(\\\\theta \\\\le 1\\\\)". A plain $ is just a dollar sign.

Adding a module = dropping a JSON file in a subject folder and re-running this script.

Usage
  python engine/run.py drill --vault <vault>            build every trimester into one drill + one per trimester
  python engine/run.py drill --vault <vault> --check    validate only
"""
import argparse, glob, json, os, re, sys

from . import mathtext

ENGINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE = os.path.join(ENGINE, 'drill-template.html')
HERE = VAULT = None          # set by configure(vault): HERE = <vault>/_bank


def configure(vault):
    global HERE, VAULT
    VAULT, HERE = vault, os.path.join(vault, '_bank')
KINDS = {'lecture', 'practice', 'exam', 'vocab', 'grammar', 'terms', 'algo', 'review', 'own', 'other'}


BLANK = re.compile(r'\[_(\d+)_\]')


def ident(q):
    """the text that identifies a question (the same as ident in the drill and main.js)"""
    return q['q'] + ('\n' + q['text'] if q.get('type') == 'mask' else '\n' + '\n'.join(q['steps']) if q.get('type') == 'order' else '')


def qhash(s):
    h, b = 2166136261, s.encode('utf-16-le', 'surrogatepass')
    for i in range(0, len(b), 2):
        h = ((h ^ (b[i] | b[i + 1] << 8)) * 16777619) & 0xffffffff
    out = ''
    while h:
        h, r = divmod(h, 36); out = '0123456789abcdefghijklmnopqrstuvwxyz'[r] + out
    return out or '0'


def texts(q):
    """every text of a question or of its translation that may hold formulas"""
    out = [q.get('q'), q.get('why'), *(q.get('options') or []), *(q.get('steps') or [])]
    if not q.get('code'):
        out.append(q.get('text'))
        for b in q.get('blanks') or []:
            out += b['options'] if isinstance(b, dict) else b
    return [t for t in out if t]


def answer_text(q):
    if q.get('type') == 'mask':
        return BLANK.sub(lambda m: q['blanks'][int(m.group(1)) - 1]['answer'], q['text'])
    return '; '.join(q['steps']) if q.get('type') == 'order' else q.get('answer', '')


def shape_error(q):
    """why a mask or an order task cannot be used, or None"""
    if q.get('type') == 'mask':
        bl, text = q.get('blanks') or [], q.get('text') or ''
        if not 1 <= len(bl) <= 8 or sorted(int(n) for n in BLANK.findall(text)) != list(range(1, len(bl) + 1)):
            return 'the blanks of the text and of the list differ'
        if not q.get('code') and any(BLANK.search(t) for t, _ in mathtext.spans(text)):
            return 'a blank inside a formula'
        for b in bl:
            o = b.get('options') or []
            if not 2 <= len(o) <= 6 or b.get('answer') not in o or len({norm(v) if not q.get('code') else v for v in o}) != len(o):
                return 'a blank needs 2-6 different options with the answer among them'
    elif q.get('type') == 'order':
        st = q.get('steps') or []
        if not 3 <= len(st) <= 8 or len({norm(v) for v in st}) != len(st):
            return 'needs 3-8 different steps'
    else:
        return 'unknown type ' + repr(q.get('type'))
    return None


def translation_error(q, r):
    """a translation must have the same shape and exactly the same formulas as its question"""
    if not r.get('q') or bool(r.get('why')) != bool(q.get('why')):
        return 'empty text'
    pairs = [(q['q'], r['q']), (q.get('why', ''), r.get('why', ''))]
    for k in ('options', 'steps'):
        if q.get('type') == 'mask' or k not in q or (k == 'options' and q.get('type')):
            continue
        if len(r.get(k) or []) != len(q[k]):
            return f'different number of {k}'
        pairs += zip(q[k], r[k])
        if len({norm(v) for v in r[k]}) != len(r[k]):
            return f'two equal {k}'
    if q.get('type') == 'mask':
        rb = r.get('blanks') or []
        if sorted(BLANK.findall(r.get('text') or '')) != sorted(BLANK.findall(q['text'])) or [len(b) for b in rb] != [len(b['options']) for b in q['blanks']]:
            return 'different blanks'
        if not q.get('code') and any(BLANK.search(t) for t, _ in mathtext.spans(r['text'])):
            return 'a blank inside a formula'
        pairs.append((q['text'], r['text']))
        for a, b in zip(q['blanks'], rb):
            if len(set(b)) != len(b):
                return 'two equal options'
            pairs += zip(a['options'], b)
    if not q.get('code') or not q.get('type'):
        for a, b in pairs:
            if sorted(mathtext.spans(a)) != sorted(mathtext.spans(b)):
                return 'formulas differ from the original'
    bad = [e for t in texts({**r, 'code': q.get('code')}) for e in mathtext.lint(t)]
    return bad[0] if bad else None


def load_translations(path, problems):
    """{lang: {'title', 'questions': {hash: translation}}} of a module"""
    out, base = {}, os.path.splitext(os.path.basename(path))[0]
    for p in glob.glob(glob.escape(os.path.join(os.path.dirname(path), '_tr', base)) + '.*.json'):
        try:
            out[p[:-5].rsplit('.', 1)[1]] = json.load(open(p, encoding='utf-8'))
        except ValueError as e:
            problems.append(f'{p}: not valid JSON ({e})')
    return out


def norm(s):
    # case matters inside formulas: \\Delta is not \\delta, W is not w
    parts = re.split(r'(\\\(.+?\\\)|\\\[.+?\\\])', str(s))
    return re.sub(r'\s+', ' ', ''.join(p if i % 2 else p.lower() for i, p in enumerate(parts))).strip()


def readable(ref):
    """$formulas$ of a notebook or a note as plain text for the drill; 'find' = the longest piece without a formula,
    because a rendered formula has no text the link could search for"""
    tex = re.compile(r'\$\$?(?=\S)([^$]+?)(?<=\S)\$\$?(?!\d)')
    if ref.get('code') or ref['file'].endswith('.pdf') or not any(tex.search(ref.get(k, '')) for k in ('quote', 'before', 'after')):
        return ref
    out = dict(ref)
    parts = tex.split(ref.get('quote', ''))[::2]
    if len(parts) > 1 and len(max(parts, key=len).strip()) >= 12:
        out['find'] = max(parts, key=len).strip()
    for k in ('quote', 'before', 'after'):
        if k in out:
            out[k] = tex.sub(lambda m: mathtext.plain_tex(m.group(1)), out[k])
    return out


def load_module(path, problems):
    try:
        m = json.load(open(path, encoding='utf-8'))
    except Exception as e:
        problems.append(f'{path}: not valid JSON ({e})')
        return None
    rel = os.path.relpath(path, HERE).replace('\\', '/')
    m.setdefault('kind', 'other')
    if m['kind'] not in KINDS:
        problems.append(f'{rel}: unknown kind {m["kind"]!r}')
    m.setdefault('title', os.path.splitext(os.path.basename(path))[0])
    good, seen, tr = [], set(), load_translations(path, problems)
    for i, q in enumerate(m.get('questions', [])):
        where = f'{rel} q{i + 1}'
        opts = q.get('options') or []
        if q.get('type'):
            bad = shape_error(q) if q.get('q') else 'missing q'
            if bad:
                problems.append(f'{where}: {bad}'); continue
            q = {**q, 'answer': answer_text(q)}
            opts = []
        elif not q.get('q') or not q.get('answer'):
            problems.append(f'{where}: missing q or answer'); continue
        if not q.get('type') and not 2 <= len(opts) <= 8:
            problems.append(f'{where}: needs 2–8 options'); continue
        bad = [b for s in texts(q) for b in mathtext.lint(s)]
        if bad:
            problems.append(f'{where}: {bad[0]}')
        if not q.get('type') and q['answer'] not in opts:
            problems.append(f'{where}: answer is not one of the options'); continue
        if len({norm(o) for o in opts}) != len(opts):
            problems.append(f'{where}: duplicate options'); continue
        key = norm(q['q']) + '|' + norm(q['answer'])
        if key in seen:
            problems.append(f'{where}: duplicate question (skipped)'); continue
        seen.add(key)
        out = {'q': q['q'], 'options': opts, 'answer': q['answer'], 'why': q.get('why', '')}
        if q.get('star', m.get('source') == 'moodle'):
            out['star'] = True
        if q.get('type'):
            out.update({k: q[k] for k in ('type', 'code', 'text', 'blanks', 'steps') if q.get(k)})
        for lang, t in tr.items():
            r = (t.get('questions') or {}).get(qhash(ident(q)))
            if r:
                bad = translation_error(q, r)
                if bad:
                    problems.append(f'{where} ({lang}): {bad}'); continue
                out.setdefault('tr', {})[lang] = r
        for k in ('keep', 'src', 'ref'):
            if q.get(k):
                out[k] = q[k]
        if out.get('ref'):
            out['ref'] = readable(out['ref'])
        good.append(out)
    mid = os.path.splitext(rel)[0]
    return {'id': mid, 'title': m['title'], 'week': m.get('week'), 'kind': m['kind'],
            'source': m.get('source', 'generated'), 'questions': good,
            **({'tr': {k: t['title'] for k, t in tr.items() if t.get('title')}} if any(t.get('title') for t in tr.values()) else {})}


def collect(problems):
    labels = {}
    tp = os.path.join(HERE, 'trimesters.json')
    if os.path.exists(tp):
        labels = json.load(open(tp, encoding='utf-8'))
    bank = {'trimesters': {}}
    for tdir in sorted(glob.glob(os.path.join(HERE, 'T*'))):
        if not os.path.isdir(tdir):
            continue
        t = os.path.basename(tdir)
        subjects = {}
        for sdir in sorted(glob.glob(os.path.join(tdir, '*'))):
            if not os.path.isdir(sdir):
                continue
            code = os.path.basename(sdir)
            meta = {}
            mp = os.path.join(sdir, '_subject.json')
            if os.path.exists(mp):
                meta = json.load(open(mp, encoding='utf-8'))
            mods = [load_module(p, problems) for p in sorted(glob.glob(os.path.join(sdir, '*.json')))
                    if os.path.basename(p) != '_subject.json']
            mods = [m for m in mods if m and m['questions']]
            if not mods:
                continue
            order = list(meta.get('kind_order', ['review', 'own', 'exam', 'lecture', 'practice', 'algo', 'grammar', 'vocab', 'terms', 'other']))
            mods.sort(key=lambda m: (order.index(m['kind']) if m['kind'] in order else 99,
                                     m['week'] if isinstance(m['week'], (int, float)) else 999, m['title']))
            subjects[code] = {'name': meta.get('name', code), 'format': meta.get('format', []), 'modules': mods}
        if subjects:
            bank['trimesters'][t] = {'label': labels.get(t, t), 'subjects': subjects}
    return bank


def formulas(bank):
    """{(tex, display): 'module qN' of its first use}"""
    out = {}
    for td in bank['trimesters'].values():
        for s in td['subjects'].values():
            for m in s['modules']:
                for i, q in enumerate(m['questions']):
                    for t in texts(q) + [t for r in (q.get('tr') or {}).values() for t in texts({**r, 'code': q.get('code')})]:
                        for f in mathtext.spans(t):
                            out.setdefault(f, f'{m["id"]} q{i + 1}')
    return out


def render(bank, title, math, glyphs):
    tpl = open(TEMPLATE, encoding='utf-8').read()
    js = lambda x: json.dumps(x, ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/')
    used = {}
    for t, d in formulas(bank):
        h = (math.get(('D' if d else 'I') + t) or {}).get('h')
        if h:
            wide = max(float(w) for w in re.findall(r'width:([\d.]+)em', h)) > 15        # a piece that may not fit a phone: scrolls
            used[('D' if d else 'I') + t] = [h, mathtext.plain_tex(t)] + ([1] if wide else [])
    ids = sorted({g for v in used.values() for g in re.findall(r'href="#(g\w+)"', v[0])})
    fill = {'__TITLE__': title, '__BANK__': js(bank), '__MATH__': js(used),
            '__GLYPHS__': ''.join(f'<path id="{g}" d="{glyphs[g]}"/>' for g in ids)}
    return re.sub('|'.join(fill), lambda m: fill[m.group(0)], tpl)


def write(path, text):
    # the drill may be open right now: replace it in one step, never leave it half written
    with open(path + '.tmp', 'w', encoding='utf-8') as f:
        f.write(text)
    os.replace(path + '.tmp', path)


def main(vault, check=False, log=print):
    configure(vault)
    problems = []
    bank = collect(problems)
    for t, td in bank['trimesters'].items():
        for c, s in td['subjects'].items():
            n = sum(len(m['questions']) for m in s['modules'])
            st = sum(1 for m in s['modules'] for q in m['questions'] if q.get('star'))
            log(f'{t} {c:5} {len(s["modules"]):3} modules {n:5} questions  ★{st}')
    fs = formulas(bank)
    math, glyphs = mathtext.render(fs, VAULT, log=log) if fs else ({}, {})
    for (t, d), where in fs.items():
        e = math.get(('D' if d else 'I') + t, {'e': 'not rendered'}).get('e')
        if e:
            problems.append(f'{where}: LaTeX error: {e} in {t}')
    for p in problems:
        log('  ! ' + p)
    if check:
        return 1 if problems else 0
    tris = list(bank['trimesters'])
    bank['default'] = tris[-1] if tris else None
    bank['vault'] = os.path.basename(os.path.abspath(VAULT))
    out = os.path.join(VAULT, 'Drill (offline).html')
    write(out, render(bank, 'Drill', math, glyphs))
    log('-> ' + os.path.relpath(out, VAULT))
    for t in tris:
        one = {'trimesters': {t: bank['trimesters'][t]}, 'default': t, 'vault': bank['vault']}
        p = os.path.join(VAULT, f'Drill {t} (offline).html')
        write(p, render(one, f'Drill {t}', math, glyphs))
        log('-> ' + os.path.relpath(p, VAULT))
    return 0
