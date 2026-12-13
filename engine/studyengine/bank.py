"""Modular question bank -> offline drill HTML.

Layout
  _bank/<TRIMESTER>/<CODE>/_subject.json   {"name": "...", "format": [["1","Part","pts"], ...]}   (optional)
  _bank/<TRIMESTER>/<CODE>/<module>.json   one module = one topic / week / test
  _bank/trimesters.json                    {"T1": "1-й триместр (осень 2026)", ...}           (optional)

Module file
  {
    "title":  "W3 Hugging Face Transformers",      shown on the module button
    "week":   3,                                    optional, used for sorting
    "kind":   "lecture|practice|exam|vocab|grammar|terms|other",
    "source": "generated|moodle",                   moodle = copied from a real Moodle test
    "from":   ["AI Essentials.../Week 3/..."],      optional: vault paths the questions were built from
    "questions": [
      {"q": "...", "options": ["...", "..."], "answer": "...", "why": "...",
       "star": true,      optional: appeared in a Moodle test (defaults to source == moodle)
       "keep": true,      optional: do not shuffle options (e.g. "All of the above")
       "src": "..."}      optional: where the answer comes from
    ]
  }

Adding a module = dropping a JSON file in a subject folder and re-running this script.

Usage
  python engine/run.py drill --vault <vault>            build every trimester into one drill + one per trimester
  python engine/run.py drill --vault <vault> --check    validate only
"""
import argparse, glob, json, os, re, sys

ENGINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE = os.path.join(ENGINE, 'drill-template.html')
HERE = VAULT = None          # set by configure(vault): HERE = <vault>/_bank


def configure(vault):
    global HERE, VAULT
    VAULT, HERE = vault, os.path.join(vault, '_bank')
KINDS = {'lecture', 'practice', 'exam', 'vocab', 'grammar', 'terms', 'other'}


def norm(s):
    return re.sub(r'\s+', ' ', str(s)).strip().lower()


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
    good, seen = [], set()
    for i, q in enumerate(m.get('questions', [])):
        where = f'{rel} q{i + 1}'
        opts = q.get('options') or []
        if not q.get('q') or not q.get('answer'):
            problems.append(f'{where}: missing q or answer'); continue
        if len(opts) < 2 or len(opts) > 8:
            problems.append(f'{where}: needs 2–8 options'); continue
        if q['answer'] not in opts:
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
        for k in ('keep', 'src', 'ref'):
            if q.get(k):
                out[k] = q[k]
        good.append(out)
    mid = os.path.splitext(rel)[0]
    return {'id': mid, 'title': m['title'], 'week': m.get('week'), 'kind': m['kind'],
            'source': m.get('source', 'generated'), 'questions': good}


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
            order = list(meta.get('kind_order', ['exam', 'lecture', 'practice', 'grammar', 'vocab', 'terms', 'other']))
            mods.sort(key=lambda m: (order.index(m['kind']) if m['kind'] in order else 99,
                                     m['week'] if isinstance(m['week'], (int, float)) else 999, m['title']))
            subjects[code] = {'name': meta.get('name', code), 'format': meta.get('format', []), 'modules': mods}
        if subjects:
            bank['trimesters'][t] = {'label': labels.get(t, t), 'subjects': subjects}
    return bank


def render(bank, title):
    tpl = open(TEMPLATE, encoding='utf-8').read()
    data = json.dumps(bank, ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/')
    return tpl.replace('__TITLE__', title).replace('__BANK__', data)


def main(vault, check=False, log=print):
    configure(vault)
    problems = []
    bank = collect(problems)
    for t, td in bank['trimesters'].items():
        for c, s in td['subjects'].items():
            n = sum(len(m['questions']) for m in s['modules'])
            st = sum(1 for m in s['modules'] for q in m['questions'] if q.get('star'))
            log(f'{t} {c:5} {len(s["modules"]):3} modules {n:5} questions  ★{st}')
    for p in problems:
        log('  ! ' + p)
    if check:
        return 1 if problems else 0
    tris = list(bank['trimesters'])
    bank['default'] = tris[-1] if tris else None
    bank['vault'] = os.path.basename(os.path.abspath(VAULT))
    out = os.path.join(VAULT, 'Drill (offline).html')
    open(out, 'w', encoding='utf-8').write(render(bank, 'Drill'))
    log('-> ' + os.path.relpath(out, VAULT))
    for t in tris:
        one = {'trimesters': {t: bank['trimesters'][t]}, 'default': t, 'vault': bank['vault']}
        p = os.path.join(VAULT, f'Drill {t} (offline).html')
        open(p, 'w', encoding='utf-8').write(render(one, f'Drill {t}'))
        log('-> ' + os.path.relpath(p, VAULT))
    return 0
