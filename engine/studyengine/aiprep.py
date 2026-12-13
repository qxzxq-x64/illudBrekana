"""Prepare course files for Gemini reading/formatting.

Gemini reads every lecture/practice file and returns clean per-slide notes for the canvases.
To keep each request inside the free-tier limits, PDFs are cut into chunks of N pages
(.moodlecanvas/ai/chunks/*.pdf); other documents are sent whole when small enough, and formats
Gemini cannot read directly (notebooks, text) are sent as the locally extracted text.

Writes .moodlecanvas/ai/plan.json:
  {"<vault-relative file>": {"mtime": ..., "pages": N, "local_notes": K,
                             "chunks": [{"id": "...", "mode": "document|text", "path": "...",
                                         "mime": "...", "first": 1, "last": 12, "text": "..."}]}}
The plugin queues one Gemini job per chunk and stores results in .moodlecanvas/ai/results/<id>.json.
"""
import hashlib, json, os

DOC_MIME = {'.pdf': 'application/pdf',
            '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.odp': 'application/vnd.oasis.opendocument.presentation',
            '.odt': 'application/vnd.oasis.opendocument.text'}
TEXT_EXT = ('.ipynb', '.txt', '.md')
MAX_INLINE = 18 * 1024 * 1024


def run(vault, state, courses=None, pages_per_chunk=12, log=print):
    import pymupdf
    man = json.load(open(os.path.join(state, 'manifest.json'), encoding='utf-8'))
    ext = json.load(open(os.path.join(state, 'extract.json'), encoding='utf-8'))
    ai = os.path.join(state, 'ai')
    os.makedirs(os.path.join(ai, 'chunks'), exist_ok=True)
    plan_p = os.path.join(ai, 'plan.json')
    plan = json.load(open(plan_p, encoding='utf-8')) if os.path.exists(plan_p) else {}
    names = [cd['name'] for cid, cd in man['courses'].items() if not courses or cid in set(map(str, courses))]
    todo = [f for f in ext if f.split('/')[0] in names]
    new = 0
    for rel in todo:
        full = os.path.join(vault, rel)
        if not os.path.exists(full):
            continue
        mt = os.path.getmtime(full)
        if rel in plan and plan[rel]['mtime'] == mt:
            continue
        e = os.path.splitext(rel)[1].lower()
        key = hashlib.md5(rel.encode('utf-8')).hexdigest()[:10]
        notes = ext.get(rel, [])
        entry = {'mtime': mt, 'local_notes': len(notes), 'chunks': []}
        if e == '.pdf':
            doc = pymupdf.open(full)
            entry['pages'] = doc.page_count
            for a in range(0, doc.page_count, pages_per_chunk):
                b = min(a + pages_per_chunk, doc.page_count)
                part = pymupdf.open()
                part.insert_pdf(doc, from_page=a, to_page=b - 1)
                cp = os.path.join(ai, 'chunks', f'{key}-p{a + 1}-{b}.pdf')
                part.save(cp, garbage=3, deflate=True)
                entry['chunks'].append({'id': f'{key}-p{a + 1}-{b}', 'mode': 'document', 'mime': 'application/pdf',
                                        'path': os.path.relpath(cp, vault).replace(os.sep, '/'), 'first': a + 1, 'last': b})
        elif e in DOC_MIME and os.path.getsize(full) <= MAX_INLINE:
            entry['pages'] = len(notes)
            entry['chunks'].append({'id': key, 'mode': 'document', 'mime': DOC_MIME[e], 'path': rel, 'first': 1, 'last': len(notes)})
        else:
            # text mode: the local extraction, a few notes per request
            entry['pages'] = len(notes)
            step = 8
            for a in range(0, len(notes), step):
                part = notes[a:a + step]
                txt = '\n\n'.join(f'<<<NOTE {a + i + 1}: {n["title"]}>>>\n{n["md"]}' for i, n in enumerate(part))
                entry['chunks'].append({'id': f'{key}-n{a + 1}-{a + len(part)}', 'mode': 'text', 'text': txt,
                                        'first': a + 1, 'last': a + len(part)})
        plan[rel] = entry
        new += 1
    json.dump(plan, open(plan_p, 'w', encoding='utf-8'), ensure_ascii=False, indent=0)
    n = sum(len(v['chunks']) for k, v in plan.items() if k.split('/')[0] in names)
    log(f'ai-prep: {new} new/changed files; {n} chunks planned for {len(names)} courses')
    return plan
