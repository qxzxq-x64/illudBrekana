"""Extract per-slide / per-page notes (markdown that keeps the source formatting) from course files.

Supported: PDF, PPTX, ODP, DOCX, ODT, IPYNB, TXT.  Slide pictures, SmartArt text, PDF images,
scanned pages (rendered), document images and notebook plots are saved to an `assets` folder
next to each source file and embedded with ![[...]].
Result: {vault-relative path: [{"title": str, "md": str}, ...]}
"""
import sys, os, json, re, zipfile, collections
import xml.etree.ElementTree as ET

ROOT = ''          # vault root, set by run()

BULLETS = '•▪●◦‣∙·■□➢➤►▸✓✔-–—*o§Ø'


def esc(t):
    return t.replace(' ', ' ').replace('\x0b', ' ')


def fmt(text, bold=False, italic=False):
    """wrap text in markdown emphasis, keeping surrounding spaces outside"""
    if not text.strip() or not (bold or italic):
        return text
    m = re.match(r'^(\s*)(.*?)(\s*)$', text, re.S)
    a, core, b = m.groups()
    mark = '***' if bold and italic else '**' if bold else '*'
    return f'{a}{mark}{core}{mark}{b}'


def join_runs(runs):
    """runs: list of (text,bold,italic) -> markdown, merging same-format neighbours"""
    merged = []
    for t, b, i in runs:
        if not t:
            continue
        if merged and merged[-1][1] == b and merged[-1][2] == i:
            merged[-1][0] += t
        else:
            merged.append([t, b, i])
    # whole-line bold is kept (it's a visual sub-heading in slides)
    return ''.join(fmt(t, b, i) for t, b, i in merged).strip()


def clean_title(t):
    t = re.sub(r'\s+', ' ', t.replace('*', '')).strip()
    return t[:160]


# ---------------------------------------------------------------- assets
import hashlib, io


def asset_rel(rel, name):
    base = os.path.dirname(rel)
    stem = re.sub(r'[^\w\- ().]+', '_', os.path.splitext(os.path.basename(rel))[0]).strip()[:30].strip()
    return f'{base}/assets/{stem}/{name}'


def save_asset(rel, name, blob):
    """save image bytes (converted to png when Obsidian can't show the format); returns vault path or None"""
    from PIL import Image
    try:
        im = Image.open(io.BytesIO(blob))
        im.load()
    except Exception:
        return None
    w, h = im.size
    if w < 40 or h < 40:
        return None
    fmt = (im.format or '').upper()
    if fmt in ('PNG', 'JPEG', 'GIF', 'WEBP', 'BMP'):
        ext = {'JPEG': 'jpg'}.get(fmt, fmt.lower())
        data = blob
    else:
        if im.mode not in ('RGB', 'RGBA'):
            im = im.convert('RGBA')
        b = io.BytesIO()
        im.save(b, 'PNG')
        ext, data = 'png', b.getvalue()
    vr = asset_rel(rel, f'{name}.{ext}')
    full = os.path.join(ROOT, vr)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'wb') as f:
        f.write(data)
    return vr


def img_md(vr):
    return f'![[{vr}]]'


def repeated_hashes(occurrences, n_units):
    """hashes that appear on many slides/pages -> logos / backgrounds"""
    cnt = collections.Counter()
    for h, units in occurrences.items():
        cnt[h] = len(units)
    return {h for h, c in cnt.items() if c >= 3 and c >= 0.25 * n_units}


# ---------------------------------------------------------------- PDF
def pdf_notes(path, rel):
    import pymupdf as fitz
    doc = fitz.open(path)
    sizes = collections.Counter()
    pages = []
    # image occurrences per page (to drop repeated logos/backgrounds)
    occ = collections.defaultdict(set)
    page_imgs = []
    for p in doc:
        infos = []
        try:
            for inf in p.get_image_info(hashes=True):
                bb = fitz.Rect(inf['bbox']) & p.rect
                if bb.is_empty:
                    continue
                infos.append((inf.get('digest'), bb))
                occ[inf.get('digest')].add(p.number)
        except Exception:
            pass
        page_imgs.append(infos)
    rep = repeated_hashes(occ, len(doc))
    for p in doc:
        d = p.get_text('dict', flags=fitz.TEXT_PRESERVE_WHITESPACE | fitz.TEXT_MEDIABOX_CLIP)
        lines = []
        for bi, bl in enumerate(d['blocks']):
            if bl.get('type') != 0:
                continue
            for ln in bl['lines']:
                spans = [s for s in ln['spans'] if s['text'].strip() or s['text'] == ' ']
                if not spans or not ''.join(s['text'] for s in spans).strip():
                    continue
                if abs(ln['dir'][1]) > 0.3:  # rotated text
                    continue
                size = max(s['size'] for s in spans if s['text'].strip())
                for s in spans:
                    sizes[round(s['size'], 1)] += len(s['text'])
                lines.append({'b': bi, 'bx': bl['bbox'][0], 'by': bl['bbox'][1], 'x': ln['bbox'][0], 'y': ln['bbox'][1], 'y1': ln['bbox'][3], 'size': size,
                              'runs': [(esc(s['text']), bool(s['flags'] & 16) or 'bold' in s['font'].lower(),
                                        bool(s['flags'] & 2) or 'italic' in s['font'].lower()) for s in spans]})
        pages.append((p, lines))
    body = sizes.most_common(1)[0][0] if sizes else 12
    landscape = doc[0].rect.width > doc[0].rect.height if len(doc) else True
    stem = os.path.splitext(os.path.basename(rel))[0]
    notes = []
    for pno, (p, lines) in enumerate(pages, 1):
        nchars = sum(len(''.join(r[0] for r in l['runs']).strip()) for l in lines)
        if nchars < 15:
            # scanned / picture-only page -> render the whole page
            pix = p.get_pixmap(dpi=110)
            vr = save_asset(rel, f'p{pno}', pix.tobytes('png'))
            if vr:
                notes.append({'title': f'{stem} · {pno}', 'md': img_md(vr)})
            continue
        # meaningful images: not repeated logos, not tiny, not full-page backgrounds
        area = p.rect.width * p.rect.height
        boxes = []
        for dg, bb in page_imgs[pno - 1]:
            if dg in rep or bb.width * bb.height < 0.025 * area or bb.width * bb.height > 0.85 * area:
                continue
            if any((bb & b).get_area() > 0.6 * bb.get_area() for b in boxes):
                continue
            boxes.append(bb)
        for k, bb in enumerate(boxes, 1):
            pix = p.get_pixmap(dpi=144, clip=bb)
            vr = save_asset(rel, f'p{pno}_{k}', pix.tobytes('png'))
            if vr:
                lines.append({'b': -k, 'bx': bb.x0, 'by': bb.y0, 'x': bb.x0, 'y': bb.y0, 'y1': bb.y1, 'size': 0, 'runs': [], 'img': vr})
        # merge lines sitting on the same baseline (pdf splits them)
        band = p.rect.height * 0.04
        lines.sort(key=lambda l: (round(l['by'] / band), l['bx'], l['b'], round(l['y'] / 3), l['x']))
        merged = []
        for l in lines:
            if merged and 'img' not in l and merged[-1]['b'] == l['b'] and abs(merged[-1]['y'] - l['y']) < 2.5 and l['x'] > merged[-1]['x']:
                merged[-1]['runs'] += [(' ', False, False)] + l['runs']
                merged[-1]['size'] = max(merged[-1]['size'], l['size'])
            else:
                merged.append(dict(l))
        lines = merged
        # drop page numbers / footers: tiny lone numbers near bottom
        H = p.rect.height
        lines = [l for l in lines if not (l['y'] > H * 0.9 and re.fullmatch(r'\s*\d{1,3}\s*', ''.join(r[0] for r in l['runs'])))]
        if not lines:
            continue
        # title: largest text in top part of page
        top = [l for l in lines if l['y'] < H * 0.4]
        title_lines = []
        if top:
            mx = max(l['size'] for l in top)
            if mx >= body * 1.15 or landscape:
                first = next(l for l in top if l['size'] >= mx - 0.6)
                idx = lines.index(first)
                title_lines = [first]
                for l in lines[idx + 1:]:
                    if abs(l['size'] - first['size']) < 0.6 and l['y'] - title_lines[-1]['y1'] < first['size'] * 0.9:
                        title_lines.append(l)
                    else:
                        break
        title = clean_title(' '.join(''.join(r[0] for r in l['runs']) for l in title_lines))
        rest = [l for l in lines if l not in title_lines]
        if not title:
            title = f'{stem} · {pno}'
        bminx = {}
        for l in rest:
            if 'img' not in l:
                bminx[l['b']] = min(bminx.get(l['b'], 1e9), l['x'])
        out = []
        prev = None
        for l in rest:
            if 'img' in l:
                out.append(img_md(l['img']))
                prev = None
                continue
            raw = ''.join(r[0] for r in l['runs'])
            s = raw.strip()
            runs = list(l['runs'])
            is_b = bool(s) and (s[0] in BULLETS) and (len(s) == 1 or s[1] == ' ' or s[0] in '•▪●◦‣■□➢➤►▸✓✔§Ø')
            if is_b:
                # strip bullet glyph from first run
                for k, (t, b, i) in enumerate(runs):
                    if t.strip():
                        runs[k] = (t.strip()[1:].lstrip(), b, i)
                        break
            text = join_runs(runs)
            if not text and not is_b:
                continue
            level = 0
            ind = l['x'] - bminx.get(l['b'], l['x'])
            if ind > 30:
                level = 1
            if ind > 60:
                level = 2
            big = l['size'] >= body * 1.3 and len(re.findall(r'[^\W\d_]', text)) >= 3
            cont = (prev is not None and prev.get('b') == l['b'] and not is_b and not big and abs(l['size'] - prev['size']) < 0.6
                    and 0 <= l['y'] - prev['y1'] < l['size'] * 0.8 and l['x'] >= prev['x0'] - 3
                    and out and not out[-1].endswith(':'))
            if cont:
                out[-1] = (out[-1] + ' ' + text).replace('** **', ' ')
            elif text == '' and is_b:
                out.append('  ' * level + '- ')
                prev = {'size': l['size'], 'y1': l['y1'], 'x0': l['x'] + 8, 'b': l['b']}
                continue
            elif out and out[-1].rstrip().endswith('-') and out[-1].lstrip().startswith('-') and out[-1].strip() == '-':
                out[-1] = out[-1] + text
            elif big:
                out.append('### ' + text.replace('**', ''))
            elif is_b:
                out.append('  ' * level + '- ' + text)
            else:
                out.append(('  ' * level + '- ' + text) if level and out and out[-1].lstrip().startswith('- ') else text)
            prev = {'size': l['size'], 'y1': l['y1'], 'x0': l['x'], 'b': l['b']}
        # hyperlinks -> markdown links
        try:
            for lk in p.get_links():
                uri = lk.get('uri')
                if not uri or not uri.startswith('http'):
                    continue
                t = re.sub(r'\s+', ' ', p.get_textbox(lk['from']) or '').strip()
                done = False
                if t:
                    for k, o in enumerate(out):
                        if t in o and '](' not in o:
                            out[k] = o.replace(t, f'[{t}]({uri})', 1)
                            done = True
                            break
                if not done and uri not in '\n'.join(out):
                    out.append(f'[{t or uri}]({uri})')
        except Exception:
            pass
        md = '\n'.join(blockify(out))
        notes.append({'title': title, 'md': md})
    return notes


def blockify(lines):
    """insert blank lines between paragraphs, keep lists tight"""
    res = []
    for ln in lines:
        islist = ln.lstrip().startswith(('- ', '1. ')) or ln.lstrip() == '-'
        if res:
            pl = res[-1]
            plist = pl.lstrip().startswith(('- ', '1. '))
            if not (islist and plist):
                res.append('')
        res.append(ln)
    return res


# ---------------------------------------------------------------- PPTX
def pptx_notes(path, rel):
    from pptx import Presentation
    from pptx.util import Emu
    from pptx.enum.shapes import MSO_SHAPE_TYPE, PP_PLACEHOLDER
    prs = Presentation(path)
    stem = os.path.splitext(os.path.basename(rel))[0]
    notes = []
    A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'

    def para_md(p, bulleted_default):
        runs = []
        for r in p.runs:
            f = r.font
            t = esc(r.text)
            try:
                addr = r.hyperlink.address
            except Exception:
                addr = None
            if addr and t.strip():
                t = f'[{t.strip()}]({addr})'
            runs.append((t, bool(f.bold), bool(f.italic)))
        if not runs:
            runs = [(esc(p.text), False, False)]
        text = join_runs(runs)
        if not text:
            return None
        pPr = p._p.find(A + 'pPr')
        has_bu = pPr is not None and (pPr.find(A + 'buChar') is not None or pPr.find(A + 'buAutoNum') is not None)
        no_bu = pPr is not None and pPr.find(A + 'buNone') is not None
        num = pPr is not None and pPr.find(A + 'buAutoNum') is not None
        bul = (has_bu or (bulleted_default and not no_bu))
        if bul:
            return '  ' * p.level + ('1. ' if num else '- ') + text
        return text

    def walk(shapes, off=(0, 0)):
        items = []
        for sh in shapes:
            try:
                top = (sh.top or 0) + off[1]
                left = (sh.left or 0) + off[0]
            except Exception:
                top = left = 0
            if sh.shape_type == MSO_SHAPE_TYPE.GROUP:
                items += walk(sh.shapes, off)
                continue
            items.append((top, left, sh))
        return items

    def pic_blob(sh):
        try:
            return sh.image.blob
        except Exception:
            return None

    def smartart_text(sh):
        """text of a SmartArt diagram (stored in a separate diagram-data part)"""
        xml = ET.tostring(sh._element).decode('utf-8', 'ignore')
        m = re.search(r'r:dm="(rId\d+)"', xml) or re.search(r'\bdm="(rId\d+)"', xml)
        if not m:
            return []
        try:
            part = sh.part.related_part(m.group(1))
            root = ET.fromstring(part.blob)
        except Exception:
            return []
        D = '{http://schemas.openxmlformats.org/drawingml/2006/diagram}'
        res = []
        for pt in root.iter(D + 'pt'):
            if pt.get('type') in ('parTrans', 'sibTrans', 'pres', 'doc'):
                continue
            t = ' '.join(x.text or '' for x in pt.iter(A + 't')).strip()
            if t:
                res.append('- ' + re.sub(r'\s+', ' ', t))
        return res

    # pictures repeated on many slides are logos / backgrounds
    occ = collections.defaultdict(set)
    for sno, slide in enumerate(prs.slides, 1):
        for _, _, sh in walk(slide.shapes):
            b = pic_blob(sh)
            if b:
                occ[hashlib.md5(b).hexdigest()].add(sno)
    rep = repeated_hashes(occ, len(prs.slides))
    SW, SH = prs.slide_width or 1, prs.slide_height or 1

    for sno, slide in enumerate(prs.slides, 1):
        title = ''
        title_shape = None
        pic_k = 0
        title_para = None
        try:
            if slide.shapes.title is not None and slide.shapes.title.has_text_frame:
                title_shape = slide.shapes.title
                title = clean_title(title_shape.text_frame.text)
        except Exception:
            pass
        items = walk(slide.shapes)
        items.sort(key=lambda t: (round(t[0] / 300000), t[1]))
        if not title:
            # biggest-font text near top
            best = None
            for top, left, sh in items:
                if sh.has_text_frame and sh.text_frame.text.strip():
                    sz = max([r.font.size or 0 for p in sh.text_frame.paragraphs for r in p.runs] or [0])
                    if best is None or (sz, -top) > (best[0], -best[1]):
                        best = (sz, top, sh)
            if best and best[0] and best[1] < prs.slide_height * 0.35:
                paras = [p for p in best[2].text_frame.paragraphs if p.text.strip()]
                if paras and len(paras[0].text) <= 120:
                    title = clean_title(paras[0].text)
                    if len(paras) == 1:
                        title_shape = best[2]
                    else:
                        title_para = paras[0]   # only the first paragraph is the title, the rest stays body
        out = []
        rowtop = None
        for top, left, sh in items:
            if sh is title_shape:
                continue
            if sh.is_placeholder:
                try:
                    if sh.placeholder_format.type in (PP_PLACEHOLDER.SLIDE_NUMBER, PP_PLACEHOLDER.FOOTER, PP_PLACEHOLDER.DATE):
                        continue
                except Exception:
                    pass
            if sh.has_text_frame and re.fullmatch(r'\s*\d{1,3}\s*', sh.text_frame.text) and top > prs.slide_height * 0.85:
                continue
            if getattr(sh, 'has_table', False) and sh.has_table:
                rows = []
                for r in sh.table.rows:
                    rows.append('| ' + ' | '.join(re.sub(r'\s+', ' ', c.text).strip().replace('|', '\\|') for c in r.cells) + ' |')
                if rows:
                    ncol = rows[0].count(' | ') + 1
                    out.append('\n'.join([rows[0], '|' + ' --- |' * ncol] + rows[1:]))
                continue
            b = pic_blob(sh)
            if b:
                h = hashlib.md5(b).hexdigest()
                w_ = (sh.width or 0) / SW
                h_ = (sh.height or 0) / SH
                if h in rep or w_ * h_ < 0.02:
                    continue
                pic_k += 1
                vr = save_asset(rel, f's{sno}_{pic_k}', b)
                if vr:
                    out.append(img_md(vr))
                    rowtop = None
                continue
            if not sh.has_text_frame:
                sa = smartart_text(sh) if 'graphicFrame' in sh._element.tag else []
                if sa:
                    out.append('\n'.join(sa))
                    rowtop = None
                continue
            bdef = False
            if sh.is_placeholder:
                try:
                    bdef = sh.placeholder_format.type in (PP_PLACEHOLDER.BODY, PP_PLACEHOLDER.OBJECT)
                except Exception:
                    bdef = False
            block = []
            for p in sh.text_frame.paragraphs:
                if title_para is not None and p._p is title_para._p:
                    continue
                m = para_md(p, bdef)
                if m:
                    block.append(m)
            if block:
                txt = '\n'.join(block)
                single = len(block) == 1 and len(txt) < 70 and not txt.startswith(('- ', '1. '))
                # short boxes laid out side by side on one row -> one line
                if single and rowtop is not None and abs(top - rowtop) < 160000 and out and out[-1] and '\n' not in out[-1] and len(out[-1]) < 200:
                    out[-1] += ' · ' + txt
                else:
                    out.append(txt)
                rowtop = top if single else None
        if not title:
            title = f'{stem} · {sno}'
        md = '\n\n'.join(out)
        notes.append({'title': title, 'md': md})
    return notes


# ---------------------------------------------------------------- ODF (odp / odt)
NS = {
    'text': 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
    'draw': 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
    'style': 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
    'fo': 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',
    'presentation': 'urn:oasis:names:tc:opendocument:xmlns:presentation:1.0',
    'table': 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
    'office': 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
    'svg': 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
}


def q(tag):
    p, t = tag.split(':')
    return '{%s}%s' % (NS[p], t)


def odf_styles(z):
    st = {}
    for name in ('styles.xml', 'content.xml'):
        try:
            root = ET.fromstring(z.read(name))
        except KeyError:
            continue
        for s in root.iter(q('style:style')):
            tp = s.find(q('style:text-properties'))
            nm = s.get(q('style:name'))
            parent = s.get(q('style:parent-style-name'))
            b = i = None
            if tp is not None:
                fw = tp.get(q('fo:font-weight'))
                fs = tp.get(q('fo:font-style'))
                b = fw in ('bold', '600', '700', '800', '900') if fw else None
                i = fs == 'italic' if fs else None
            st[nm] = (b, i, parent)
    def resolve(nm, depth=0):
        if not nm or nm not in st or depth > 8:
            return False, False
        b, i, par = st[nm]
        pb, pi = resolve(par, depth + 1)
        return (pb if b is None else b), (pi if i is None else i)
    return resolve


def odf_runs(el, resolve, inherit=(False, False)):
    """runs of a text:p / text:h / text:span"""
    runs = []
    sb, si = resolve(el.get(q('text:style-name')))
    b, i = inherit[0] or sb, inherit[1] or si
    if el.text:
        runs.append((el.text, b, i))
    for ch in el:
        if ch.tag == q('text:span') or ch.tag == q('text:a'):
            runs += odf_runs(ch, resolve, (b, i))
        elif ch.tag == q('text:s'):
            runs.append((' ' * int(ch.get(q('text:c'), 1)), b, i))
        elif ch.tag == q('text:tab'):
            runs.append((' ', b, i))
        elif ch.tag == q('text:line-break'):
            runs.append((' ', b, i))
        if ch.tail:
            runs.append((ch.tail, b, i))
    return runs


def odf_block(el, resolve, level=0, out=None, numbered=False):
    """convert text container children to md lines"""
    if out is None:
        out = []
    for ch in el:
        if ch.tag in (q('text:p'), q('text:h')) and CTX.get('odt'):
            for im in ch.iter(q('draw:image')):
                href = im.get('{http://www.w3.org/1999/xlink}href', '')
                z = CTX['zip']
                if href in z.namelist():
                    CTX['k'] += 1
                    vr = save_asset(CTX['rel'], f'img{CTX["k"]}', z.read(href))
                    if vr:
                        out.append(img_md(vr))
        if ch.tag in (q('text:p'), q('text:h')):
            t = join_runs([(esc(a), b, i) for a, b, i in odf_runs(ch, resolve)])
            if t:
                if ch.tag == q('text:h'):
                    lv = int(ch.get(q('text:outline-level'), 2))
                    out.append(('#' * min(6, max(3, lv + 2))) + ' ' + t.replace('**', ''))
                else:
                    out.append(t)
        elif ch.tag == q('text:list'):
            for it in ch:
                if it.tag not in (q('text:list-item'), q('text:list-header')):
                    continue
                sub = []
                odf_block(it, resolve, level + 1, sub)
                first = True
                for s in sub:
                    if s.startswith('  ') or s.lstrip().startswith('- '):
                        out.append(s)
                    elif first:
                        out.append('  ' * level + '- ' + s)
                        first = False
                    else:
                        out.append('  ' * (level + 1) + s)
        elif ch.tag == q('table:table'):
            rows = []
            for r in ch.iter(q('table:table-row')):
                cells = []
                for c in r.findall(q('table:table-cell')):
                    sub = odf_block(c, resolve, 0, [])
                    cells.append(' '.join(s.lstrip('- ').strip() for s in sub).replace('|', '\\|'))
                rows.append('| ' + ' | '.join(cells) + ' |')
            if rows:
                n = rows[0].count(' | ') + 1
                out.append('\n'.join([rows[0], '|' + ' --- |' * n] + rows[1:]))
        elif ch.tag == q('text:section') or ch.tag == q('text:soft-page-break'):
            if ch.tag == q('text:section'):
                odf_block(ch, resolve, level, out)
            else:
                out.append('\x0cPAGE')
    return out


def odp_notes(path, rel):
    z = zipfile.ZipFile(path)
    resolve = odf_styles(z)
    root = ET.fromstring(z.read('content.xml'))
    stem = os.path.splitext(os.path.basename(rel))[0]
    notes = []
    XL = '{http://www.w3.org/1999/xlink}href'
    pages_ = list(root.iter(q('draw:page')))
    occ = collections.defaultdict(set)
    for k, pg in enumerate(pages_):
        for im in pg.iter(q('draw:image')):
            occ[im.get(XL, '')].add(k)
    rep = repeated_hashes(occ, len(pages_))
    for sno, page in enumerate(pages_, 1):
        title = ''
        out = []
        frames = []
        for fr in page.iter(q('draw:frame')):
            frames.append(fr)
        for cs in page.iter(q('draw:custom-shape')):
            frames.append(cs)

        def num(v):
            m = re.match(r'([-\d.]+)', v or '0')
            return float(m.group(1)) if m else 0
        frames.sort(key=lambda f: (round(num(f.get(q('svg:y'))) * 2), num(f.get(q('svg:x')))))
        pic_k = 0
        for fr in frames:
            cls = fr.get(q('presentation:class'))
            im = fr.find(q('draw:image')) if fr.tag == q('draw:frame') else None
            if im is not None and fr.find(q('draw:text-box')) is None:
                href = im.get('{http://www.w3.org/1999/xlink}href', '')
                wcm = num(fr.get(q('svg:width'))) * (2.54 if 'in' in (fr.get(q('svg:width')) or '') else 1)
                hcm = num(fr.get(q('svg:height'))) * (2.54 if 'in' in (fr.get(q('svg:height')) or '') else 1)
                if href in rep or wcm * hcm < 9 or href not in z.namelist():
                    continue
                pic_k += 1
                vr = save_asset(rel, f's{sno}_{pic_k}', z.read(href))
                if vr:
                    out.append(img_md(vr))
                continue
            tb = fr.find(q('draw:text-box')) if fr.tag == q('draw:frame') else fr
            if fr.tag == q('draw:frame') and fr.find(q('table:table')) is not None:
                lines = odf_block(fr, resolve)
                out.append('\n'.join(lines))
                continue
            if tb is None:
                continue
            lines = [l for l in odf_block(tb, resolve) if l != '\x0cPAGE']
            if not lines:
                continue
            if cls == 'title' and not title:
                title = clean_title(' '.join(lines))
                continue
            if cls == 'outline':
                lines = [l if l.lstrip().startswith('- ') else '- ' + l for l in lines]
            out.append('\n'.join(lines))
        if not title and out:
            first = out[0].split('\n')[0]
            if len(first) < 120:
                title = clean_title(first.lstrip('#- '))
                rest0 = out[0].split('\n')[1:]
                out = (['\n'.join(rest0)] if rest0 else []) + out[1:]
        if not title:
            title = f'{stem} · {sno}'
        notes.append({'title': title, 'md': '\n\n'.join(o for o in out if o.strip())})
    return notes


def paginate(stem, items, page_chars=1800):
    """items: md lines with '\x0cPAGE' markers -> notes per page/heading"""
    pages = [[]]
    for it in items:
        if it == '\x0cPAGE':
            if pages[-1]:
                pages.append([])
        else:
            pages[-1].append(it)
    if len(pages) == 1:  # no page info -> chunk by length at headings / paragraphs
        pages = [[]]
        n = 0
        for it in items:
            if it == '\x0cPAGE':
                continue
            if pages[-1] and (n + len(it) > page_chars or (it.startswith('#') and n > page_chars * 0.4)):
                pages.append([])
                n = 0
            pages[-1].append(it)
            n += len(it)
    # a page holding only a heading is merged into the next one
    pages = [p for p in pages if p]
    merged = []
    for p in pages:
        if merged and all(l.startswith('#') for l in merged[-1]):
            merged[-1] = merged[-1] + p
        else:
            merged.append(p)
    pages = merged
    notes = []
    for k, pg in enumerate(pages):
        title = ''
        body = list(pg)
        for j, l in enumerate(body[:4]):
            if l.startswith('#'):
                title = clean_title(l.lstrip('# '))
                body.pop(j)
                break
        if not title:
            f = body[0]
            plain = clean_title(f.lstrip('- '))
            if len(plain) <= 90 and (f.startswith('**') and f.endswith('**') or len(plain) < 60):
                title = plain
                body = body[1:]
            else:
                title = f'{stem} · {k + 1}'
        notes.append({'title': title, 'md': '\n'.join(blockify(body))})
    return notes


CTX = {}


def odt_notes(path, rel):
    z = zipfile.ZipFile(path)
    resolve = odf_styles(z)
    root = ET.fromstring(z.read('content.xml'))
    body = root.find(q('office:body')).find(q('office:text'))
    CTX.update(odt=True, zip=z, rel=rel, k=0)
    try:
        items = odf_block(body, resolve)
    finally:
        CTX.clear()
    return paginate(os.path.splitext(os.path.basename(rel))[0], items)


# ---------------------------------------------------------------- DOCX
def docx_notes(path, rel):
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    d = docx.Document(path)
    W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
    items = []
    seen_imgs = set()
    for el in d.element.body.iterchildren():
        if el.tag == W + 'p':
            p = Paragraph(el, d)
            brk = el.findall('.//' + W + 'lastRenderedPageBreak') or [b for b in el.findall('.//' + W + 'br') if b.get(W + 'type') == 'page']
            if brk:
                items.append('\x0cPAGE')
            # inline pictures
            for blip in el.iter('{http://schemas.openxmlformats.org/drawingml/2006/main}blip'):
                rid = blip.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed')
                try:
                    blob = d.part.related_parts[rid].blob
                except Exception:
                    continue
                hsh = hashlib.md5(blob).hexdigest()
                if hsh in seen_imgs:
                    continue
                seen_imgs.add(hsh)
                vr = save_asset(rel, f'img{len(seen_imgs)}', blob)
                if vr:
                    items.append(img_md(vr))
            runs = []
            inner = p.iter_inner_content() if hasattr(p, 'iter_inner_content') else p.runs
            for r in inner:
                if hasattr(r, 'address'):   # hyperlink
                    t = esc(r.text)
                    if t.strip():
                        runs.append((f'[{t.strip()}]({r.address})' if r.address else t, False, False))
                    continue
                runs.append((esc(r.text), bool(r.bold or (r.style is not None and r.style.font.bold)), bool(r.italic)))
            t = join_runs(runs) if runs else ''
            if not t:
                continue
            sname = (p.style.name if p.style is not None else '') or ''
            numPr = el.find(W + 'pPr/' + W + 'numPr')
            if sname.lower().startswith('heading') or sname == 'Title':
                m = re.search(r'(\d)', sname)
                lv = int(m.group(1)) if m else 1
                items.append('#' * min(6, lv + 2) + ' ' + t.replace('**', ''))
            elif numPr is not None or 'list' in sname.lower():
                ilvl = el.find(W + 'pPr/' + W + 'numPr/' + W + 'ilvl')
                lv = int(ilvl.get(W + 'val')) if ilvl is not None else 0
                items.append('  ' * lv + '- ' + t)
            else:
                items.append(t)
        elif el.tag == W + 'tbl':
            tb = Table(el, d)
            rows = []
            try:
                for r in tb.rows:
                    cells = []
                    prev = None
                    for c in r.cells:
                        if c._tc is prev:
                            continue
                        prev = c._tc
                        cells.append(re.sub(r'\s+', ' ', c.text).strip().replace('|', '\\|'))
                    rows.append('| ' + ' | '.join(cells) + ' |')
            except Exception:
                pass
            if rows:
                n = max(r.count(' | ') for r in rows) + 1
                items.append('\n'.join([rows[0], '|' + ' --- |' * n] + rows[1:]))
    return paginate(os.path.splitext(os.path.basename(rel))[0], items)


# ---------------------------------------------------------------- notebooks / text
def ipynb_notes(path, rel):
    nb = json.load(open(path, encoding='utf-8'))
    cells = nb.get('cells', [])
    stem = os.path.splitext(os.path.basename(rel))[0]
    notes = []
    cur = None
    nimg = [0]
    for c in cells:
        src = ''.join(c.get('source', []))
        if not src.strip():
            continue
        if c['cell_type'] == 'markdown':
            m = re.match(r'^\s*(#{1,3})\s+(.+)', src)
            if m and (cur is None or len(cur['md']) > 300 or len(m.group(1)) <= 2):
                rest = src[m.end():].strip()
                cur = {'title': clean_title(m.group(2)), 'md': rest}
                notes.append(cur)
                continue
            if cur is None:
                cur = {'title': stem, 'md': ''}
                notes.append(cur)
            cur['md'] += ('\n\n' if cur['md'] else '') + src.strip()
        else:
            if cur is None:
                cur = {'title': stem, 'md': ''}
                notes.append(cur)
            cur['md'] += ('\n\n' if cur['md'] else '') + '```python\n' + src.rstrip() + '\n```'
            # plots / images produced by the cell
            import base64
            for o in c.get('outputs', []) or []:
                png = (o.get('data') or {}).get('image/png')
                if png:
                    if isinstance(png, list):
                        png = ''.join(png)
                    nimg[0] += 1
                    vr = save_asset(rel, f'out{nimg[0]}', base64.b64decode(png))
                    if vr:
                        cur['md'] += '\n\n' + img_md(vr)
    # a heading section with no content is folded into the next section as a sub-heading
    folded = []
    for n in notes:
        if folded and not folded[-1]['md'].strip():
            folded[-1]['md'] = '### ' + n['title'] + (2 * chr(10) + n['md'] if n['md'].strip() else '')
        else:
            folded.append(n)
    notes = folded
    # split notes that became huge
    res = []
    for n in notes:
        if len(n['md']) > 3500:
            parts = re.split(r'\n\n(?=```python)', n['md'])
            buf = ''
            k = 1
            for p in parts:
                if buf and len(buf) + len(p) > 3000:
                    res.append({'title': n['title'] + ('' if k == 1 else f' ({k})'), 'md': buf})
                    k += 1
                    buf = ''
                buf += ('\n\n' if buf else '') + p
            if buf:
                res.append({'title': n['title'] + ('' if k == 1 else f' ({k})'), 'md': buf})
        else:
            res.append(n)
    return res


def txt_notes(path, rel):
    raw = open(path, 'rb').read()
    for enc in ('utf-8', 'cp1251', 'latin-1'):
        try:
            t = raw.decode(enc)
            break
        except Exception:
            pass
    stem = os.path.basename(rel)
    lines = t.splitlines()
    if len(lines) > 40:
        t = '\n'.join(lines[:40]) + f'\n… ({len(lines)} lines)'
    return [{'title': stem, 'md': '```\n' + t.strip() + '\n```'}]


HANDLERS = {'.pdf': pdf_notes, '.pptx': pptx_notes, '.odp': odp_notes, '.docx': docx_notes,
            '.odt': odt_notes, '.ipynb': ipynb_notes, '.txt': txt_notes}

def run(root, cache_path, log=print, progress=None, force=False, stop=None):
    """extract every supported file under root; results are cached in cache_path (only new files are parsed)"""
    global ROOT
    ROOT = root
    res = {} if force or not os.path.exists(cache_path) else json.load(open(cache_path, encoding='utf-8'))
    res = {k: v for k, v in res.items() if os.path.exists(os.path.join(root, k))}
    todo = []
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if not d.startswith('.') and d != 'assets']
        for f in fn:
            rel = os.path.relpath(os.path.join(dp, f), root).replace(os.sep, '/')
            if os.path.splitext(f)[1].lower() in HANDLERS and rel not in res:
                todo.append(rel)
    for k, rel in enumerate(todo):
        if stop and stop():
            break
        if progress:
            progress(k, len(todo), rel)
        try:
            res[rel] = HANDLERS[os.path.splitext(rel)[1].lower()](os.path.join(root, rel), rel)
        except Exception as e:
            res[rel] = [{'title': os.path.basename(rel), 'md': f'[[{rel}]]', 'error': repr(e)}]
            log(f'  ! could not parse {rel}: {e!r}')
        if k % 20 == 0:
            json.dump(res, open(cache_path, 'w', encoding='utf-8'), ensure_ascii=False)
    json.dump(res, open(cache_path, 'w', encoding='utf-8'), ensure_ascii=False)
    log(f'extracted {len(todo)} new files; {len(res)} files / {sum(len(v) for v in res.values())} notes in total')
    return res
