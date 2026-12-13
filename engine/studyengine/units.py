"""Split the canvases that moodlecanvas.localvault built for a local markdown course into one JSON file per
unit, next to the canvases in <course>/Units/.

Names: <CODE>-<L|P><unit> <unit topic>.json, e.g. BUS101-L1 Organizations in Business.json
  L = Lectures canvas, P = Practice canvas; G = general/course intro, SG = study guide, F = final exam.

used by: python run.py local --dir <course folder>  (builds canvases, then splits them into Units)
"""
import glob
import json
import os
import re
import sys

FIXED = {'General': ('G', 'Course Intro & Syllabus'), 'Guide': ('SG', 'Study Guide'),
         'Final': ('F', 'Final Exam')}


def unit_topics(course_dir):
    out = {}
    for d in os.listdir(course_dir):
        m = re.match(r'Unit (\d+) - (.+)', d)
        if m:
            out[f'U{m.group(1)}'] = (m.group(1), m.group(2).strip())
    return out


def split(course_dir, log=print):
    code = os.path.basename(os.path.normpath(course_dir))
    topics = {**unit_topics(course_dir), **FIXED}
    out_dir = os.path.join(course_dir, 'Units')
    os.makedirs(out_dir, exist_ok=True)
    total_in = total_out = 0
    for path in sorted(glob.glob(os.path.join(course_dir, '*.canvas'))):
        kind = 'L' if 'Lectures' in path else 'P'
        canvas = json.load(open(path, encoding='utf-8'))
        nodes = canvas['nodes']
        groups = [n for n in nodes if n['type'] == 'group']
        others = [n for n in nodes if n['type'] != 'group']
        total_in += len(nodes)
        for g in groups:
            num, topic = topics[g['label']]
            if g['label'] == 'Final' and kind == 'L':
                topic = 'Course Conclusion'          # exams are practice; lectures keep the wrap-up
            inside = [n for n in others if g['x'] <= n['x'] < g['x'] + g['width']
                      and g['y'] <= n['y'] < g['y'] + g['height']]
            moved = [dict(n, x=n['x'] - g['x'], y=n['y'] - g['y']) for n in [g] + inside]
            total_out += len(moved)
            name = f'{code}-{kind}{num} {topic}.json'
            json.dump({'nodes': moved, 'edges': []}, open(os.path.join(out_dir, name), 'w', encoding='utf-8'),
                      ensure_ascii=False, indent='\t')
    log(f'{code}: {total_out}/{total_in} nodes -> {out_dir}')


if __name__ == '__main__':
    for d in sys.argv[1:]:
        split(d)
