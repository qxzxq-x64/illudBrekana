r"""Checks questions written by Gemini before they enter the bank (called by the plugin, step "vet").

in / out: a JSON file {"questions": [{q, options, answer, why, source: {file, page | cell, quote}}]}; masks and step orders have a
"type" (see bank.py)
  * formulas: $...$, $$...$$ and wrongly escaped backslashes are repaired to \( \) and \[ \]; every formula is rendered
    with MathJax; a question whose LaTeX still fails is rejected
  * source: the quote must really be in the file. Found -> ref with the true page / cell. Not found -> the source is
    dropped, and the "locate" step looks for one itself later
The file is rewritten as {"questions": [...], "rejected": ["reason", ...], "sources": {"ok": n, "dropped": n}}.
"""
import json, os, re

from . import bank, locate, mathtext

LOST = {'\x08': '\\b', '\x0c': '\\f', '\t': '\\t', '\r': '\\r'}          # "\beta" written as "\beta" in JSON becomes <BS>eta
CODE = re.compile(r'(`[^`]*`|\\\(.+?\\\)|\\\[.+?\\\])', re.S)
MATHY = re.compile(r'[\\^_=<>+*/|]|^\s*[A-Za-z]\s*$|[A-Za-z]\(|[^\x00-\x7f]')


def unescape(s):
    s = re.sub(r'[\x08\x0c\t\r](?=[A-Za-z])', lambda m: LOST[m.group(0)], s)
    s = re.sub(r'\n(?=(?:abla|eq|otin|ot|u|e)(?![a-z]))', r'\\n', s)
    return re.sub(r'\\\\([()\[\]])(?=)', r'\\\1', s)


def dollars(s):
    """$x$ -> \\(x\\), but only for real formulas: "costs $5 and $6" and `code $HOME` stay"""
    parts = CODE.split(s)
    for i in range(0, len(parts), 2):
        t = re.sub(r'\$\$(.+?)\$\$', lambda m: '\\[' + m.group(1).strip() + '\\]', parts[i], flags=re.S)
        parts[i] = re.sub(r'(?<![\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\w$])',
                          lambda m: '\\(' + m.group(1) + '\\)' if MATHY.search(m.group(1)) else m.group(0), t)
    return ''.join(parts)


def repair(s):
    s = dollars(unescape(str(s or ''))).strip()
    # "\\\\theta" is a line break and the word theta for TeX, not an error: outside matrices it is always a doubled backslash
    return mathtext.MATH.sub(lambda m: m.group(0) if '\\begin' in m.group(0) else re.sub(r'\\\\(?=[A-Za-z])', r'\\', m.group(0)), s)


def single(s):
    """second attempt: commands with a doubled backslash inside formulas"""
    return mathtext.MATH.sub(lambda m: re.sub(r'\\\\(?=[A-Za-z{}|,;!%])', r'\\', m.group(0)), s)


def errors(texts, vault):
    out = [e for t in texts for e in mathtext.lint(t)]
    fs = {f for t in texts for f in mathtext.spans(t)}
    math, _ = mathtext.render(fs, vault, log=lambda *_: None) if fs else ({}, {})
    for t, d in fs:
        r = math.get(('D' if d else 'I') + t)
        if r and 'e' in r:
            out.append(f'{r["e"]} in {t}')
    return out


def source(out, q, m, known):
    """out['ref'] = the true place of the quote, when it is really in the file"""
    s = q.get('source') or {}
    f = known.get(str(s.get('file') or '').strip().lower())
    if f:
        near = next(({k: s[k]} for k in ('page', 'cell') if isinstance(s.get(k), int) and s[k] > 0), None)
        hit = locate.find_quote(m.src.get(f), s.get('quote'), near)
        if hit:
            out['ref'] = m.ref(f, hit[0], hit[1], exact=True)


def typed(q, f):
    """a mask or an order task with every text passed through f"""
    out = {k: q[k] for k in ('type', 'code') if q.get(k)}
    code = bool(q.get('code')) and q['type'] == 'mask'
    same = lambda s: str(s or '').strip('\n')
    g = same if code else f
    out.update(q=f(q.get('q')), why=f(q.get('why')))
    if q['type'] == 'mask':
        out['text'] = g(q.get('text'))
        out['blanks'] = [{'options': [g(o) for o in b.get('options') or []], 'answer': g(b.get('answer'))} for b in q.get('blanks') or [] if isinstance(b, dict)]
    else:
        out['steps'] = [re.sub(r'^\s*(?:\d+[.)]|[-•])\s+', '', f(s)) for s in q.get('steps') or []]
    return out


def vet(vault, questions):
    m = locate.Matcher(vault)
    known = {f.lower(): f for f in m.course}
    good, rejected, ok, dropped = [], [], 0, 0
    questions = [q for q in questions if isinstance(q, dict)]
    seen = [x for q in questions for x in (bank.texts(typed(q, repair)) if q.get('type') in ('mask', 'order') else
            [repair(x) for x in [q.get('q'), q.get('why'), *(q.get('options') or [])]])]
    errors(seen, vault)                                                 # one MathJax run for the whole batch
    for n, q in enumerate(questions, 1):
        if q.get('type'):
            bad = 'unknown type'
            for f in (repair, lambda s: single(repair(s))) if q['type'] in ('mask', 'order') else ():
                out = typed(q, f)
                bad = ('empty question' if not out['q'] else bank.shape_error(out)) or next(iter(errors(bank.texts(out), vault)), None)
                if not bad:
                    break
            if bad:
                rejected.append(f'q{n}: {bad}'); continue
            source(out, q, m, known); ok += 'ref' in out; dropped += 'ref' not in out
            good.append(out); continue
        fields = [q.get('q'), q.get('why'), q.get('answer'), *(q.get('options') or [])]
        bad = None
        for f in (repair, lambda s: single(repair(s))):
            t = [f(x) for x in fields]
            bad = errors(t, vault)
            if not bad:
                break
        if bad:
            rejected.append(f'q{n}: {bad[0]}'); continue
        text, why, answer, opts = t[0], t[1], t[2], t[3:]
        if answer not in opts:                                          # same formula, different spacing or spelling
            same = [o for o in opts if locate.squash(mathtext.plain(o)) == locate.squash(mathtext.plain(answer))
                    and re.sub(r'\s', '', mathtext.plain(o)) == re.sub(r'\s', '', mathtext.plain(answer))]
            answer = same[0] if len(same) == 1 else ''
        if not text or not answer or not 3 <= len(opts) <= 6 or len(set(opts)) != len(opts):
            rejected.append(f'q{n}: answer is not one of 3-6 different options'); continue
        out = {'q': text, 'options': opts, 'answer': answer, 'why': why}
        source(out, q, m, known)
        ok += 'ref' in out
        dropped += 'ref' not in out
        good.append(out)
    return {'questions': good, 'rejected': rejected, 'sources': {'ok': ok, 'dropped': dropped}}


def run(vault, path, log=print):
    p = os.path.join(vault, path)
    res = vet(vault, json.load(open(p, encoding='utf-8')).get('questions') or [])
    json.dump(res, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    log(f'vet: {len(res["questions"])} good, {len(res["rejected"])} rejected; sources {res["sources"]["ok"]} confirmed, '
        f'{res["sources"]["dropped"]} dropped')
    for r in res['rejected']:
        log('  - ' + r)
    return 0


def translations(vault, path, log=print):
    """check a file {"items": [{hash, original, tr}]} of translations; rewrites it as {"good": {hash: tr}, "rejected": [...]}"""
    p = os.path.join(vault, path)
    good, rejected, items = {}, [], json.load(open(p, encoding='utf-8')).get('items') or []
    for x in items:
        q, r = x['original'], x.get('tr') or {}
        code = q.get('code') and q.get('type') == 'mask'
        keep = lambda s: str(s or '').strip('\n')
        g = keep if code else repair
        out = {'q': repair(r.get('q')), 'why': repair(r.get('why'))}
        try:
            if q.get('type') == 'mask':
                out.update(text=g(r.get('text')), blanks=[[g(o) for o in b] for b in r.get('blanks') or []])
            elif q.get('type') == 'order':
                out['steps'] = [repair(s) for s in r.get('steps') or []]
            else:
                out['options'] = [repair(o) for o in r.get('options') or []]
            bad = bank.translation_error(q, out)
        except (TypeError, KeyError, AttributeError) as e:
            bad = repr(e)
        if bad:
            rejected.append(f'{q["q"][:60]}: {bad}')
        else:
            good[x['hash']] = out
    json.dump({'good': good, 'rejected': rejected}, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    log(f'translation: {len(good)} good, {len(rejected)} rejected')
    for r in rejected:
        log('  - ' + r)
    return 0


def check_refs(vault, log=print):
    """every quote stored in the bank must be in its file, at the stored place"""
    import glob
    src, n, bad, places = locate.Sources(vault), 0, 0, {}
    for p in sorted(glob.glob(os.path.join(vault, '_bank', '*', '*', '*.json'))):
        for i, q in enumerate(json.load(open(p, encoding='utf-8')).get('questions') or [], 1):
            r = q.get('ref') or {}
            if not r.get('quote'):
                continue
            n += 1
            segs = src.get(r['file'])
            key = next((k for k in ('page', 'cell', 'line') if k in r), None)
            hit = locate.find_quote(segs, r['quote'], {key: r[key]} if key else None)
            if not hit or (key and segs[hit[0]].get(key) != r[key]):
                bad += 1
                log(f'  ! {os.path.basename(p)} q{i}: quote is not at {key} {r.get(key)} of {os.path.basename(r["file"])}')
    log(f'refs: {n} quotes checked, {bad} wrong')
    return 1 if bad else 0
