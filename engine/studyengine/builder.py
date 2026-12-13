"""Turn the crawled + extracted course material into Obsidian canvases.

Layout (per course, one canvas for lectures and one for practice):
  * every note is 3 x the default canvas card width (3 x 250 = 750)
  * a week is a group of 3 note columns; notes fill row by row (1,2,3 / 4,5,6 ...) and each note
    sits directly under the note above it in its column (no gaps)
  * groups sit side by side without gaps; a group in the next row starts right under the group above it
  * groups per row: a multiple of 3, whichever gives the most square canvas
  * week colours cycle through Obsidian's 6 canvas colours
  * material that exists in two languages: the minority language goes to a second block that starts
    beneath the longest group of the first block
Heights: measured in Obsidian (_canvas-heights.json written by the measuring script) when known,
otherwise estimated; run the measuring script and "Re-layout" to make every note fit exactly.
"""
import os, re, json, math, hashlib, html

IMG = ('.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg')

DEFAULTS = {
    'note_width': 750,
    'group_padding': 40,
    'split_height': 2400,
    'row_multiple': 3,
    'practice_regex': r'practi|practicum|worksheet|handout|variant|seminar|assign|task|example|exercise|'
                      r'\bppt\b|workshop|project|requirement|quiz|negotiation|case study|self.?study|lab\b|'
                      r'семинар|практи|задани|лаборатор',
    'all_practice_courses': [],      # course ids whose every material is practice (e.g. language courses)
    'separate_practice': True,
    'split_languages': True,
}


# ------------------------------------------------------------------ text helpers
def strip_md(s):
    s = re.sub(r'!\[\[[^\]]*\]\]', '', s)
    s = re.sub(r'\[\[([^\]|]*)(\|([^\]]*))?\]\]', lambda m: m.group(3) or m.group(1), s)
    s = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', s)
    return s.replace('**', '').replace('*', '').replace('`', '')


def rough_h(title, md, vault=None):
    """estimate of the fitted height at width 750 / 16px (exact values come from Obsidian)"""
    L = lambda t, cpl: max(1, math.ceil(len(strip_md(t)) / cpl))
    h = 32 + L(title, 55) * 28 + 16
    code = False
    for ln in md.split('\n'):
        st = ln.strip()
        if st.startswith('```'):
            code = not code
            h += 16
        elif code:
            h += L(ln or ' ', 85) * 22
        elif not st:
            h += 16
        elif st.startswith('![['):
            h += image_h(st, vault)
        elif st.startswith('|'):
            if not re.fullmatch(r'\|( *-+ *\|)+', st):
                cells = st.strip('|').split('|')
                h += max(L(c, max(6, 80 / len(cells))) for c in cells) * 27 + 10
        elif st.startswith('#'):
            h += L(st, 60) * 26 + 20
        else:
            h += L(st, 92) * 24
    return int(h + 8)


def image_h(line, vault):
    m = re.search(r'!\[\[([^\]|#]+)', line)
    if vault and m:
        try:
            from PIL import Image
            w, h = Image.open(os.path.join(vault, m.group(1))).size
            return int(h * min(1, 718 / w)) + 6
        except Exception:
            pass
    return 380


def cyr_ratio(text):
    letters = [c for c in text if c.isalpha()]
    return sum('\u0400' <= c <= '\u04ff' for c in letters) / len(letters) if letters else 0


def md_text(t):
    t = html.unescape(t or '').replace('\r', '')
    t = re.sub(r'[ \t]+\n', '\n', t)
    t = re.sub(r'^\s*[•●▪]\s*', '- ', t, flags=re.M)
    return re.sub(r'\n{3,}', '\n\n', t).strip()


def escape_wiki(md, vault):
    out, code = [], False
    for ln in md.split('\n'):
        if ln.lstrip().startswith('```'):
            code = not code
        elif not code and '[[' in ln:
            ln = re.sub(r'(!?)\[\[([^\]]*)\]\]',
                        lambda m: m.group(0) if os.path.exists(os.path.join(vault, m.group(2).split('|')[0].split('#')[0]))
                        else m.group(1) + '\\[\\[' + m.group(2) + '\\]\\]', ln)
        out.append(ln)
    return '\n'.join(out)


def btype(ln):
    st = ln.lstrip()
    if re.match(r'(- |\* |\+ |\d+[.)] )', st) or st in ('-', '*'):
        return 'list'
    if ln.startswith(' ') and st:
        return 'list'
    if st.startswith('|'):
        return 'table'
    if re.match(r'#{1,6} ', st):
        return 'heading'
    if st.startswith('![['):
        return 'image'
    return 'para'


def escape_obsidian(s):
    return s.replace('$', '\\$').replace('%%', '\\%\\%').replace('==', '\\==')


def narrow_cells(ln):
    def url(m):
        u = m.group(0).rstrip('.,;)')
        host = re.sub(r'^https?://(www\.)?', '', u).split('/')[0]
        return f'[{host}]({u})' + m.group(0)[len(u):]
    ln = re.sub(r'(?<!\]\()(?<!\()https?://[^\s|)]+', url, ln)

    def brk(m):
        w = m.group(0)
        return re.sub(r'([/_.\-:])', '\\1\u200b', w) if re.search(r'[/_.\-:]', w) else '\u200b'.join(w[i:i + 15] for i in range(0, len(w), 15))
    parts = re.split(r'(\]\([^)]*\))', ln)
    return ''.join(p if p.startswith('](') else re.sub(r'[^\s|\[\]()]{26,}', brk, p) for p in parts)


def normalize(md):
    """same parse in CommonMark and Obsidian: blank line between block types, no accidental code blocks"""
    out, code, prev = [], False, None
    for ln in md.split('\n'):
        if ln.lstrip().startswith('```'):
            if not code and out and out[-1].strip():
                out.append('')
            code = not code
            out.append(ln.strip())
            if not code:
                prev = 'code'
            continue
        if code:
            out.append(ln)
            continue
        if not ln.strip():
            if out and out[-1].strip():
                out.append('')
            prev = None
            continue
        t = btype(ln)
        if t == 'para':
            ln = ln.strip()
        elif t == 'list' and prev != 'list' and ln.startswith(' '):
            ln = ln.lstrip()
            t = btype(ln)
        ln = escape_obsidian(ln)
        if t == 'table':
            ln = narrow_cells(ln)
        if prev is not None and (t != prev or t in ('heading', 'image')) and out and out[-1].strip():
            out.append('')
        out.append(ln)
        prev = t
    if code:
        out.append('```')
    return '\n'.join(out).strip()


def table_too_wide(md, width=718):
    """min-content width of each table: longest word per column + cell padding"""
    rows = []
    for ln in md.split('\n') + ['']:
        if ln.lstrip().startswith('|'):
            if not re.fullmatch(r'\|( *-+ *\|)+', ln.strip()):
                rows.append([c.strip() for c in ln.strip().strip('|').split('|')])
            continue
        if rows:
            ncol = max(len(r) for r in rows)
            need = 0
            for k in range(ncol):
                words = [w for r in rows if k < len(r) for w in strip_md(r[k]).replace('\u200b', ' ').split()]
                need += max([len(w) for w in words] or [1]) * 9.2 + 17
            if need > width:
                return True
            rows = []
    return False


def tables_to_records(md):
    out, tbl = [], []

    def flush():
        if not tbl:
            return
        cells = lambda r: [c.strip() for c in r.strip().strip('|').split('|')]
        head = cells(tbl[0])
        body = tbl[2:] if len(tbl) > 1 and re.fullmatch(r'\|( *-+ *\|)+', tbl[1].strip()) else tbl[1:]
        for r in map(cells, body):
            r = r + [''] * (len(head) - len(r))
            lead = [c for c in r[:2] if c]
            out.append('**' + ' · '.join(lead) + '**' if lead else '**—**')
            for h_, c in list(zip(head, r))[len(lead):]:
                if c:
                    out.append(f'- {h_}: {c}' if h_ else f'- {c}')
            out.append('')
        tbl.clear()
    for ln in md.split('\n'):
        if ln.lstrip().startswith('|'):
            tbl.append(ln)
        else:
            flush()
            out.append(ln)
    flush()
    return re.sub(r'\n{3,}', '\n\n', '\n'.join(out)).strip()


def split_body(title, body, limit):
    if rough_h(title, body) <= limit:
        return [body]
    parts, cur, header = [], [], None
    for ln in body.split('\n'):
        st = ln.lstrip()
        if st.startswith('|') and re.fullmatch(r'\|( *-+ *\|)+', st) and cur and cur[-1].lstrip().startswith('|'):
            header = [cur[-1], ln]
        elif not st.startswith('|') and st:
            header = None
        if cur and rough_h(title, '\n'.join(cur + [ln])) > limit:
            parts.append('\n'.join(cur).strip())
            cur = (list(header) if header and st.startswith('|') else []) + [ln]
        else:
            cur.append(ln)
    if '\n'.join(cur).strip():
        parts.append('\n'.join(cur).strip())
    fixed, carry = [], False
    for p in parts:
        if carry:
            p = '```python\n' + p
        carry = p.count('```') % 2 == 1
        fixed.append(p + ('\n```' if carry else ''))
    return [p for p in fixed if p.strip()]


def hid_of(text):
    return hashlib.md5(text.encode()).hexdigest()


def render(n, vault, opts, wide):
    title = re.sub(r'\s+', ' ', n['title']).strip().replace('[[', '[').replace(']]', ']')
    if n.get('ai'):          # Gemini notes are clean markdown with LaTeX: keep $...$ and formatting
        lines = escape_wiki(n['md'].strip(), vault).split('\n')
    else:
        title = escape_obsidian(title)
        lines = normalize(escape_wiki(n['md'].strip(), vault)).split('\n')
    norm = lambda s: re.sub(r'[\W_]+', '', strip_md(s)).lower()
    while lines and (not lines[0].strip() or norm(lines[0]) == norm(title)):
        lines.pop(0)
    while lines and (not lines[-1].strip() or re.fullmatch(r'\s*\d{1,3}\s*', lines[-1])):
        lines.pop()
    body = '\n'.join(lines).strip()
    probe = hid_of(f'## {title}' + (f'\n\n{body}' if body else ''))
    if table_too_wide(body, opts['note_width'] - 32) or probe in wide:
        body = tables_to_records(body)
    out = []
    for k, b in enumerate(split_body(title, body, opts['split_height'])):
        t = title if k == 0 else f'{title} (cont. {k + 1})'
        text = f'## {t}' + (f'\n\n{b}' if b else '')
        out.append({'title': t, 'text': text, 'hid': hid_of(text), 'est': rough_h(t, b, vault)})
    return out


# ------------------------------------------------------------------ material -> notes
def week_label(title):
    m = re.match(r'(?:week|неделя|апта)\s*(\d+)', title, re.I)
    return f'W{m.group(1)}' if m else title


def build(vault, state_dir, opts=None, log=print, courses=None):
    """courses: optional list of course ids to rebuild (others keep their canvases)"""
    o = dict(DEFAULTS, **(opts or {}))
    S = lambda n, d: json.load(open(os.path.join(state_dir, n), encoding='utf-8')) if os.path.exists(os.path.join(state_dir, n)) else d
    man, ext, links = S('manifest.json', None), S('extract.json', {}), S('links.json', {})
    if not man:
        raise RuntimeError('No manifest yet: run the Moodle step first.')
    # Gemini-read notes. Courses listed in opts['ai_courses'] use only them: a file Gemini has not
    # read yet becomes a placeholder note until its queue job is done (no fallback to local text).
    ai = S('extract_ai.json', {})
    ai_courses = set(map(str, o.get('ai_courses', [])))
    if courses:
        man = dict(man, courses={k: v for k, v in man['courses'].items() if k in set(map(str, courses))})
    by_text = S('heights_by_text.json', {})
    real_p = os.path.join(vault, '_canvas-heights.json')
    real = json.load(open(real_p, encoding='utf-8')) if os.path.exists(real_p) else {}
    # learn from the last measurement: heights by note text, and notes that were too wide
    wide = set(by_text.get('__wide__', []))
    for path, hs in real.items():
        cp = os.path.join(vault, path)
        if not os.path.exists(cp) or path == '__wide__':
            continue
        nodes = {n['id']: n for n in json.load(open(cp, encoding='utf-8'))['nodes'] if n['type'] == 'text'}
        for nid, h in hs.items():
            if nid in nodes:
                by_text[hid_of(nodes[nid]['text'])] = h
        for nid in real.get('__wide__', {}).get(path, []):
            if nid in nodes:
                wide.add(hid_of(nodes[nid]['text']))
    by_text['__wide__'] = sorted(wide)
    json.dump(by_text, open(os.path.join(state_dir, 'heights_by_text.json'), 'w'), indent=0)

    prx = re.compile(o['practice_regex'], re.I)
    links_by_mid = {}
    for v in links.values():
        links_by_mid.setdefault(v['mid'], []).append(v)

    def practice(cid, j, fname=''):
        if not o['separate_practice']:
            return False
        if cid in o['all_practice_courses'] or j['mod'] in ('assign', 'quiz', 'feedback', 'url', 'workshop'):
            return True
        if prx.search(j['name']):
            return True
        # an activity named as a lecture stays a lecture even if its file name has a practice word
        # (e.g. "Lecture" -> Lecture01_Machine_Learning_Tasks.pdf)
        if re.search(r'lecture|лекци', j['name'], re.I):
            return False
        return bool(prx.search(fname))

    def job_notes(cid, j):
        res = []
        body = md_text(j.get('text') or j.get('desc') or '')
        parts = [body] if body else []
        if j.get('dates'):
            parts.append('\n'.join('- ' + d.strip() for d in j['dates'].split('|') if d.strip()))
        if j['mod'] == 'url' and j.get('ext'):
            parts.append(f"[{j['ext']}]({j['ext']})")
        files = list(j.get('files', []))
        for f in [f for f in files if f.lower().endswith(IMG)]:
            parts.append(f'![[{f}]]')
        files = [f for f in files if not f.lower().endswith(IMG)]
        if parts:
            res.append((practice(cid, j), None, {'title': j['name'], 'md': '\n\n'.join(parts)}))
        for v in links_by_mid.get(j['id'], []):
            if v.get('file'):
                files.append(v['file'])
            elif v.get('md'):
                res.append((practice(cid, j), None, {'title': v['title'], 'md': v['md']}))
        for f in files:
            pr = practice(cid, j, os.path.basename(f))
            src = ai if cid in ai_courses else ext
            if cid not in ai_courses and f in ai:
                src = ai
            if cid in ai_courses and f in ext and f not in ai:
                res.append((pr, None, {'title': os.path.basename(f), 'md': '⏳ Gemini has not read this file yet.\n\n' + f'[[{f}]]'}))
                continue
            if f in src:
                notes = src[f]
                lang = 'ru' if cyr_ratio(' '.join(n['title'] + n['md'] for n in notes)) > 0.4 else 'en'
                res += [(pr, lang, {'title': n['title'], 'md': n['md'], 'ai': src is ai}) for n in notes if n['md'].strip() or n['title'].strip()]
            else:
                res.append((pr, None, {'title': os.path.basename(f), 'md': f'[[{f}]]'}))
        return res

    W, P = o['note_width'], o['group_padding']
    GW = 3 * W + 2 * P
    uid = lambda *p: hashlib.md5('|'.join(map(str, p)).encode()).hexdigest()[:16]
    summary, measured, total = [], 0, 0

    for cid, cd in man['courses'].items():
        cname = cd['name']
        weeks = {}
        for j in sorted(cd['jobs'], key=lambda j: (j['sec'], j['order'])):
            # the General section is used only when it holds real material (syllabus, extra reading ...)
            if j['sec'] == 0 and j['mod'] not in ('resource', 'folder', 'url', 'page', 'book'):
                continue
            for pr, lang, n in job_notes(cid, j):
                for r in render(n, vault, o, wide):
                    weeks.setdefault(j['sec'], {'lec': [], 'pra': [], 'title': j['section']})['pra' if pr else 'lec'].append((lang, r))
        for kind, label in (('lec', 'Lectures'), ('pra', 'Practice')):
            secs = sorted(s for s in weeks if weeks[s][kind])
            if not secs:
                continue
            rel = o.get('canvas_rel', '{c}/{c} — {l}.canvas').format(c=cname, l=label)
            langs = {}
            for s in secs:
                for lang, _ in weeks[s][kind]:
                    if lang:
                        langs[lang] = langs.get(lang, 0) + 1
            main = max(langs, key=langs.get) if langs else None
            dup = [s for s in secs if len({l for l, _ in weeks[s][kind] if l}) > 1]
            bilingual = o['split_languages'] and len(dup) >= max(2, len(secs) // 3)
            primary, secondary = [], []
            for idx, s in enumerate(secs):
                color = str(idx % 6 + 1)
                lab = week_label(weeks[s]['title'])
                p = [n for l, n in weeks[s][kind] if not (bilingual and l and l != main)]
                q = [n for l, n in weeks[s][kind] if bilingual and l and l != main]
                if p:
                    primary.append((lab, color, p))
                if q:
                    secondary.append((f'{lab} · {[l for l in langs if l != main][0].upper()}', color, q))

            def height(n):
                return by_text.get(n['hid']) or n['est']

            def place(per_row):
                nodes, y, w = [], 0, 0
                for bi, groups in enumerate([primary, secondary]):
                    if not groups:
                        continue
                    col_bottom = [y] * per_row
                    for gi, (glabel, color, notes) in enumerate(groups):
                        c = gi % per_row
                        gx, gy = c * GW, col_bottom[c]
                        ncol = [gy + P] * 3
                        for i, n in enumerate(notes):
                            k = i % 3
                            h = height(n)
                            nodes.append({'id': uid(bi, gi, i, n['hid']), 'type': 'text', 'text': n['text'],
                                          'x': gx + P + k * W, 'y': ncol[k], 'width': W, 'height': h, 'color': color})
                            ncol[k] += h
                        gh = max(ncol) - gy + P
                        nodes.append({'id': uid(bi, 'group', gi, glabel), 'type': 'group', 'label': glabel,
                                      'x': gx, 'y': gy, 'width': GW, 'height': gh})
                        col_bottom[c] = gy + gh
                    y = max(col_bottom)                 # next block starts beneath the longest group
                    w = max(w, min(len(groups), per_row) * GW)
                return nodes, w, y

            n = max(len(primary), len(secondary))
            m = o['row_multiple']
            best = min((place(g) + (g,) for g in range(m, max(m, math.ceil(n / m) * m) + 1, m)),
                       key=lambda t: abs(math.log(t[1] / t[2])))
            nodes, w, h, g = best
            nodes = [x for x in nodes if x['type'] == 'group'] + [x for x in nodes if x['type'] != 'group']
            json.dump({'nodes': nodes, 'edges': []}, open(os.path.join(vault, rel), 'w', encoding='utf-8'),
                      ensure_ascii=False, indent='\t')
            texts = [x for x in nodes if x['type'] == 'text']
            mm = sum(1 for x in texts if hid_of(x['text']) in by_text)
            measured += mm
            total += len(texts)
            log(f'  {rel}: {len(texts)} notes, {len(primary)}+{len(secondary)} groups, {g} per row, '
                f'{mm}/{len(texts)} heights measured in Obsidian')
            summary.append(rel)
    log(f'canvases: {len(summary)}; heights measured in Obsidian for {measured}/{total} notes'
        + ('' if measured == total else ' -> run the measuring script in Obsidian, then Re-layout'))
    return summary
