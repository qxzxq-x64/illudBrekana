"""Build MoodleCanvas canvases from a folder of markdown notes (e.g. an exported online course)
instead of a Moodle download.

Folder layout expected:
    <course>/00 Course Introduction/...      -> group "General"
    <course>/Unit N - <name>/...             -> group "UN"
    <course>/0x Study Guide/...              -> group "Guide"
    <course>/0x Course Conclusion | Final Exam .../ -> group "Final"
    <course>/_attachments/                   -> images referenced as ![[name.ext]]
Every .md file becomes one activity; its text is cleaned (front matter, navigation lines,
"Contents" link lists and logo footers removed, note links turned into plain text) and handed
to builder.build, which lays out the Lectures / Practice canvases the same way as for Moodle.

usage: python -m moodlecanvas.localvault <course folder> [<course folder> ...]
"""
import json
import os
import re
import sys

from . import builder

SKIP_DIRS = ('_attachments', '.obsidian', '.moodlecanvas')


def section_of(top):
    m = re.match(r'Unit (\d+)\b', top)
    if m:
        return int(m.group(1)), f'U{m.group(1)}'
    low = top.lower()
    if 'introduction' in low:
        return 0, 'General'
    if 'study guide' in low:
        return 90, 'Guide'
    if 'feedback survey' in low:
        return None, None
    return 95, 'Final'          # conclusion, certificate / credit final exams


def front_matter(text):
    m = re.match(r'---\n(.*?)\n---\n', text, re.S)
    if not m:
        return {}, text
    meta = {}
    for ln in m.group(1).split('\n'):
        k, _, v = ln.partition(':')
        meta[k.strip()] = v.strip().strip('"')
    return meta, text[m.end():]


def clean(body, att):
    out, skip_level = [], None
    for ln in body.replace('\r', '').split('\n'):
        h = re.match(r'(#{1,6}) ', ln)
        if skip_level is not None:
            if h and len(h.group(1)) <= skip_level:
                skip_level = None
            else:
                continue
        if h and ln[len(h.group(0)):].strip().lower() == 'contents':
            skip_level = len(h.group(1))
            continue
        st = ln.strip()
        if st.startswith(('⬆ Up:', '⬅', '➡')) or 'monologo' in st:
            continue
        out.append(ln)
    md = '\n'.join(out)

    def embed(m):
        name = m.group(1).split('|')[0].split('#')[0]
        if os.path.exists(os.path.join(att, name)):
            return f'![[_attachments/{name}]]'
        return ''
    md = re.sub(r'!\[\[([^\]]+)\]\]', embed, md)
    md = re.sub(r'!\[([^\]]*)\]\((https?://[^)\s]+)\)',
                lambda m: f'[{m.group(1) or ("Video" if "youtu" in m.group(2) else "Image")}]({m.group(2)})', md)
    md = re.sub(r'(?<!!)\[\[([^\]|]+)\|([^\]]+)\]\]', r'\2', md)
    md = re.sub(r'(?<!!)\[\[([^\]]+)\]\]', lambda m: os.path.basename(m.group(1)), md)
    md = re.sub(r'\*\((page|url|book|quiz|section)\)\*', '', md)
    return re.sub(r'\n{3,}', '\n\n', md).strip()


def sort_key(root, path):
    """folder index note (same name as its folder) first, then numbered order"""
    rel = os.path.relpath(path, root).replace('\\', '/').split('/')
    stem = os.path.splitext(rel[-1])[0]
    is_index = len(rel) > 1 and stem == rel[-2]
    return [p.lower() for p in rel[:-1]] + [('0' if is_index else '1') + rel[-1].lower()]


def manifest_for(course_dir):
    cname = os.path.basename(os.path.normpath(course_dir))
    att = os.path.join(course_dir, '_attachments')
    jobs, order = [], 0
    for top in sorted(os.listdir(course_dir)):
        full = os.path.join(course_dir, top)
        if top in SKIP_DIRS:
            continue
        if os.path.isfile(full):
            if not top.endswith('.md'):
                continue
            sec, label = 0, 'General'            # course overview page
            files = [full]
        else:
            sec, label = section_of(top)
            if sec is None:
                continue
            files = [os.path.join(d, f) for d, _, fs in os.walk(full) for f in fs if f.endswith('.md')]
        for p in sorted(files, key=lambda p: sort_key(course_dir, p)):
            meta, body = front_matter(open(p, encoding='utf-8').read())
            title = meta.get('title') or os.path.splitext(os.path.basename(p))[0]
            md = clean(body, att)
            md = re.sub(r'^#\s+[^\n]*\n?', '', md, count=1).strip()   # duplicate of the title
            if len(re.sub(r'\W', '', md)) < 40:                      # navigation-only page
                continue
            kind = meta.get('type', '')
            mod = 'quiz' if kind in ('quiz', 'assign') or re.search(r'assessment|final exam', title, re.I) else 'page'
            order += 1
            jobs.append({'id': order, 'sec': sec, 'section': label, 'order': order, 'mod': mod,
                         'name': title, 'text': md})
    return cname, {'courses': {cname: {'name': cname, 'jobs': jobs}}}


def build_course(course_dir, log=print):
    course_dir = os.path.abspath(course_dir)
    cname, man = manifest_for(course_dir)
    state = os.path.join(course_dir, '.moodlecanvas')
    os.makedirs(state, exist_ok=True)
    json.dump(man, open(os.path.join(state, 'manifest.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    log(f'{cname}: {len(man["courses"][cname]["jobs"])} notes from markdown')
    # the course folder is the vault: canvases sit at its top level, embeds resolve from it
    opts = {'canvas_rel': '{c} — {l}.canvas',
            # local course names: only real activities are practice (Moodle keywords like "negotiation"
            # or "case study" are lecture readings here)
            'practice_regex': r'^practice\b|journal|^exercises?$|assessment|quiz|final exam|prompts'}
    return builder.build(course_dir, state, opts, log=log)


def run(course_dir, log=print):
    """Build canvases for a local markdown course folder. Exact heights come from the
    plugin's "Measure note heights" command (Obsidian's own auto-fit), stored in the vault's
    _canvas-heights.json; run this again afterwards to re-layout."""
    course_dir = os.path.abspath(course_dir)
    return build_course(course_dir, log)


if __name__ == '__main__':
    for d in sys.argv[1:]:
        run(d)
