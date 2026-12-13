"""Split each course canvas into one JSON Canvas file per week group.

Output: Weeks/<CODE - Subject>/<CODE>-<L|P><week>[-LANG] <topic>.json
Subject codes and week topics live in <vault>/.moodlecanvas/subjects.json:
  {"<course folder>": {"code": "AML", "name": "Advanced Machine Learning",
                       "topics": {"L": {"W1": "ML Tasks & Naive Bayes"}, "P": {...}}}}
Courses that are missing get an entry with a code made from their initials and empty topics;
the plugin can ask Gemini to fill the topics ("Name weeks").
"""
import glob, json, os, re

GROUP = re.compile(r'(W\d+|General|Announcements|[A-Za-zА-Яа-я][\w .&-]{0,40}?)(?: · ([A-Z]{2}))?')


def initials(name):
    words = [w for w in re.findall(r'[A-Za-zА-Яа-яЁё]+', name) if w.lower() not in ('of', 'and', 'the', 'for', 'in', 'и', 'в')]
    return ''.join(w[0].upper() for w in words)[:5] or 'X'


def contains(g, n):
    return g['x'] <= n['x'] < g['x'] + g['width'] and g['y'] <= n['y'] < g['y'] + g['height']


def load_subjects(vault):
    p = os.path.join(vault, '.moodlecanvas', 'subjects.json')
    return (json.load(open(p, encoding='utf-8')) if os.path.exists(p) else {}), p


def run(vault, log=print, only=None):
    subjects, sp = load_subjects(vault)
    out_root = os.path.join(vault, 'Weeks')
    written, problems, missing = 0, [], []
    canvases = sorted(glob.glob(os.path.join(vault, '*', '* — Lectures.canvas')) + glob.glob(os.path.join(vault, '*', '* — Practice.canvas')))
    by_folder = {}
    for path in canvases:
        by_folder.setdefault(os.path.basename(os.path.dirname(path)), []).append(path)
    man_p = os.path.join(vault, '.moodlecanvas', 'manifest.json')
    moodle = {c['name'] for c in json.load(open(man_p, encoding='utf-8'))['courses'].values()} if os.path.exists(man_p) else set()
    for folder, paths in by_folder.items():
        if only and folder not in only:
            continue
        if folder not in subjects and folder not in moodle:
            continue          # local markdown courses keep their own Units/ split
        if folder not in subjects:
            subjects[folder] = {'code': initials(folder), 'name': folder.replace('_', ':'), 'topics': {'L': {}, 'P': {}}}
            log(f'  new subject {folder} -> {subjects[folder]["code"]} (edit .moodlecanvas/subjects.json to rename)')
        sub = subjects[folder]
        code, name = sub['code'], sub['name']
        out_dir = os.path.join(out_root, f'{code} - {name}')
        os.makedirs(out_dir, exist_ok=True)
        for old in glob.glob(os.path.join(out_dir, f'{code}-*.json')):   # files this step owns
            os.remove(old)
        for path in paths:
            kind = 'L' if path.endswith('Lectures.canvas') else 'P'
            topics = sub.setdefault('topics', {}).setdefault(kind, {})
            canvas = json.load(open(path, encoding='utf-8'))
            nodes = canvas['nodes']
            groups = [n for n in nodes if n['type'] == 'group']
            others = [n for n in nodes if n['type'] != 'group']
            claimed = set()
            for g in groups:
                m = GROUP.fullmatch(g.get('label', ''))
                if not m:
                    problems.append(f'unknown group label {g.get("label")!r} in {os.path.relpath(path, vault)}')
                    continue
                week, lang = m.group(1), m.group(2)
                num = {'General': 'G', 'Announcements': 'A'}.get(week) or (week[1:] if re.fullmatch(r'W\d+', week) else re.sub(r'\W+', '', week)[:6])
                topic = topics.get(week)
                if not topic:
                    missing.append((folder, kind, week))
                short = f'{code}-{kind}{num}' + (f'-{lang}' if lang else '')
                fname = short + (f' {topic}' if topic else '') + (f' ({lang})' if lang else '')
                fname = re.sub(r'[<>:"/\|?*]', '_', fname)
                inside = [n for n in others if contains(g, n)]
                claimed.update(n['id'] for n in inside)
                ids = {g['id']} | {n['id'] for n in inside}
                moved = [dict(n, x=n['x'] - g['x'], y=n['y'] - g['y']) for n in [g] + inside]
                edges = [e for e in canvas.get('edges', []) if e['fromNode'] in ids and e['toNode'] in ids]
                doc = {'nodes': moved, 'edges': edges}
                json.dump(doc, open(os.path.join(out_dir, fname + '.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent='\t')
                written += 1
            orphans = [n['id'] for n in others if n['id'] not in claimed]
            if orphans:
                problems.append(f'{len(orphans)} nodes outside any week in {os.path.relpath(path, vault)}')
    os.makedirs(os.path.dirname(sp), exist_ok=True)
    json.dump(subjects, open(sp, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    log(f'weeks: wrote {written} files to Weeks/')
    if missing:
        log(f'  {len(missing)} week groups have no topic yet (Gemini: "Name weeks" fills them)')
    for p in problems:
        log('  ! ' + p)
    return {'written': written, 'missing': missing}
