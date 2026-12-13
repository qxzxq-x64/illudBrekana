"""Semantic + keyword search over the course materials (the same index the plugin uses).

python run.py search --vault <vault> --q "question" [--k 8] [--course AML] [--json]
The query is embedded with the local model BAAI/bge-m3 (through the plugin's embedding server when it
runs, else loaded here: use the embedding Python, ~/.study-pipeline/venv); without it the search falls back
to keywords. Vectors: .moodlecanvas/embed/vectors.{json,f32} (written by "run.py embed").
"""
import array, json, math, os, re

WORD = re.compile(r'[\w$\\]+', re.U)


def load(vault):
    e = os.path.join(vault, '.moodlecanvas', 'embed')
    chunks = json.load(open(os.path.join(e, 'chunks.json'), encoding='utf-8'))
    meta_p, vec_p = os.path.join(e, 'vectors.json'), os.path.join(e, 'vectors.f32')
    vecs, dim = {}, 0
    if os.path.exists(meta_p) and os.path.exists(vec_p):
        meta = json.load(open(meta_p, encoding='utf-8'))
        dim = meta['dim']
        a = array.array('f')
        with open(vec_p, 'rb') as f:
            a.frombytes(f.read())
        for i, cid in enumerate(meta['ids']):
            vecs[cid] = a[i * dim:(i + 1) * dim]
    return chunks, vecs, dim


def plugin_settings(vault):
    p = os.path.join(vault, '.obsidian', 'plugins', 'study-pipeline', 'data.json')
    return json.load(open(p, encoding='utf-8')) if os.path.exists(p) else {}


def embed_query(vault, q, dim):
    """bge-m3 query vector: via the plugin's running embedding server, else by loading the model here"""
    from . import embedder
    return embedder.query_vector(q, log=lambda s: print('(' + s + ')'))


def keyword_scores(chunks, q):
    terms = [t.lower() for t in WORD.findall(q) if len(t) > 2]
    if not terms:
        return {}
    df = {t: sum(1 for c in chunks if t in c['text'].lower()) for t in terms}
    n = len(chunks)
    out = {}
    for c in chunks:
        low = c['text'].lower()
        s = sum(math.log(1 + n / (1 + df[t])) * min(low.count(t), 3) for t in terms if t in low)
        if s:
            out[c['id']] = s
    top = max(out.values()) if out else 1
    return {k: v / top for k, v in out.items()}


def search(vault, q, k=8, course=None):
    chunks, vecs, dim = load(vault)
    if course:
        cl = course.lower()
        chunks = [c for c in chunks if cl in (c['code'] or '').lower() or cl in c['course'].lower()]
    qv = embed_query(vault, q, dim) if vecs else None
    kw = keyword_scores(chunks, q)
    scored = []
    for c in chunks:
        sem = 0.0
        if qv is not None and c['id'] in vecs:
            v = vecs[c['id']]
            sem = sum(a * b for a, b in zip(qv, v))
        score = (0.8 * sem + 0.2 * kw.get(c['id'], 0)) if qv is not None else kw.get(c['id'], 0)
        if score > 0:
            scored.append((score, sem, c))
    scored.sort(key=lambda x: -x[0])
    return scored[:k], ('semantic+keyword' if qv is not None else 'keyword')


def main(vault, q, k=8, course=None, as_json=False, log=print):
    res, mode = search(vault, q, k, course)
    if as_json:
        log(json.dumps([{'score': round(s, 4), 'semantic': round(sem, 4), **c} for s, sem, c in res], ensure_ascii=False))
        return 0
    log(f'# {q}  ({mode}, {len(res)} results)')
    for i, (s, sem, c) in enumerate(res, 1):
        where = f"{c['course']} · {c['week']} · {os.path.basename(c['file'])}" + (f" p.{c['page']}" if c['page'] else '')
        log(f'\n## [{i}] {c["title"] or "(untitled)"}  — score {s:.3f}\n{where}\n')
        log(c['text'][:1200])
    return 0
