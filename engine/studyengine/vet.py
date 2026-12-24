r"""Checks questions written by Gemini before they enter the bank (called by the plugin, step "vet").

in / out: a JSON file {"questions": [{q, options, answer, why, source: {file, page | cell, quote}}]}
  * formulas: $...$, $$...$$ and wrongly escaped backslashes are repaired to \( \) and \[ \]; every formula is rendered
    with MathJax; a question whose LaTeX still fails is rejected
  * source: the quote must really be in the file. Found -> ref with the true page / cell. Not found -> the source is
    dropped, and the "locate" step looks for one itself later
The file is rewritten as {"questions": [...], "rejected": ["reason", ...], "sources": {"ok": n, "dropped": n}}.
"""
import json, os, re

from . import locate, mathtext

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


def vet(vault, questions):
    m = locate.Matcher(vault)
    known = {f.lower(): f for f in m.course}
    good, rejected, ok, dropped = [], [], 0, 0
    seen = [repair(x) for q in questions for x in [q.get('q'), q.get('why'), *(q.get('options') or [])]]
    errors(seen, vault)                                                 # one MathJax run for the whole batch
    for n, q in enumerate(questions, 1):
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
        s = q.get('source') or {}
        f = known.get(str(s.get('file') or '').strip().lower())
        if f:
            near = next(({k: s[k]} for k in ('page', 'cell') if isinstance(s.get(k), int) and s[k] > 0), None)
            segs = m.src.get(f)
            hit = locate.find_quote(segs, s.get('quote'), near)
            if hit:
                out['ref'] = m.ref(f, hit[0], hit[1], exact=True)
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
