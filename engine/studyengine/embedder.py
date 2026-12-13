"""Local embeddings with BAAI/bge-m3 (multilingual: a Russian query finds English material and back).

Runs in its own Python environment with torch + sentence-transformers (the plugin setting
"Embedding Python", default ~/.study-pipeline/venv). Uses the GPU when CUDA works, else the CPU.

  python run.py embed --vault <vault>      embed every chunk that has no vector yet (resumable)
  python run.py serve --vault <vault>      keep the model loaded and embed queries over HTTP
                                           (127.0.0.1:8766, POST /embed {"texts": [...]}); exits after 20 idle minutes
Vectors: .moodlecanvas/embed/vectors.json {"model", "dim", "ids"} + vectors.f32 (float32, normalised).
"""
import array, json, os, sys, threading, time

MODEL = os.environ.get('SP_EMBED_MODEL', 'BAAI/bge-m3')
PORT = int(os.environ.get('SP_EMBED_PORT', '8766'))
MAX_TOKENS = 1024          # chunks are <= 2400 characters; keeps memory low on a 4 GB GPU


def load_model(log=print):
    import torch
    from sentence_transformers import SentenceTransformer
    dev = 'cuda' if torch.cuda.is_available() else 'cpu'
    if dev == 'cuda':
        try:                                    # the build must contain kernels for this GPU
            torch.zeros(1, device='cuda').sum().item()
        except Exception as e:
            log(f'CUDA unusable ({e}); using the CPU')
            dev = 'cpu'
    t = time.time()
    m = SentenceTransformer(MODEL, device=dev)
    m.max_seq_length = MAX_TOKENS
    name = torch.cuda.get_device_name(0) if dev == 'cuda' else 'CPU'
    log(f'{MODEL} loaded on {name} in {time.time() - t:.0f}s')
    return m, dev


def encode(m, texts, dev):
    return m.encode(texts, batch_size=8 if dev == 'cuda' else 4, normalize_embeddings=True,
                    convert_to_numpy=True, show_progress_bar=False)


def paths(vault):
    e = os.path.join(vault, '.moodlecanvas', 'embed')
    return e, os.path.join(e, 'chunks.json'), os.path.join(e, 'vectors.json'), os.path.join(e, 'vectors.f32')


def load_vectors(vault):
    _, _, mp, vp = paths(vault)
    if not (os.path.exists(mp) and os.path.exists(vp)):
        return None, 0, {}
    meta = json.load(open(mp, encoding='utf-8'))
    a = array.array('f')
    with open(vp, 'rb') as f:
        a.frombytes(f.read())
    d = meta['dim']
    return meta.get('model'), d, {cid: a[i * d:(i + 1) * d] for i, cid in enumerate(meta['ids'])}


def save_vectors(vault, model, dim, vecs, live=None):
    _, _, mp, vp = paths(vault)
    ids = [i for i in vecs if live is None or i in live]
    a = array.array('f')
    for i in ids:
        a.extend(vecs[i])
    tmp = vp + '.tmp'
    with open(tmp, 'wb') as f:
        a.tofile(f)
    os.replace(tmp, vp)
    json.dump({'model': model, 'dim': dim, 'ids': ids}, open(mp, 'w', encoding='utf-8'))


def embed_all(vault, log=print, batch=64):
    _, cp, _, _ = paths(vault)
    chunks = json.load(open(cp, encoding='utf-8'))
    model, dim, vecs = load_vectors(vault)
    if model != MODEL:
        if vecs:
            log(f'index was built with {model}; rebuilding with {MODEL}')
        vecs = {}
    live = {c['id'] for c in chunks}
    todo = [c for c in chunks if c['id'] not in vecs]
    todo.sort(key=lambda c: (c.get('tri') or ''), reverse=True)          # newest term first
    log(f'embed: {len(chunks)} chunks, {len(chunks) - len(todo)} already embedded, {len(todo)} to do')
    if not todo:
        save_vectors(vault, MODEL, dim or 1024, vecs, live)
        return 0
    m, dev = load_model(log)
    t0, done = time.time(), 0
    for i in range(0, len(todo), batch):
        part = todo[i:i + batch]
        out = encode(m, [c['text'] for c in part], dev)
        dim = out.shape[1]
        for c, v in zip(part, out):
            vecs[c['id']] = array.array('f', v.tolist())
        done += len(part)
        rate = done / max(1e-6, time.time() - t0)
        log(f'  {done}/{len(todo)}  {rate:.1f} chunks/s  ~{(len(todo) - done) / max(rate, 1e-6) / 60:.0f} min left')
        if done % (batch * 8) == 0:
            save_vectors(vault, MODEL, dim, vecs, live)                   # resumable
    save_vectors(vault, MODEL, dim, vecs, live)
    log(f'embed: done, {len(vecs)} vectors ({dim} dims) in {(time.time() - t0) / 60:.1f} min on {dev}')
    return 0


def serve(vault, log=print, idle=20 * 60):
    from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
    m, dev = load_model(log)
    lock, last = threading.Lock(), [time.time()]

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, code, obj):
            b = json.dumps(obj).encode()
            self.send_response(code); self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

        def do_GET(self):
            last[0] = time.time()
            self.reply(200, {'ok': True, 'model': MODEL, 'device': dev})

        def do_POST(self):
            last[0] = time.time()
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
            with lock:
                v = encode(m, body.get('texts', []), dev)
            self.reply(200, {'model': MODEL, 'vectors': v.tolist()})

    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H)

    def watchdog():
        while time.time() - last[0] < idle:
            time.sleep(30)
        log('serve: idle, exiting'); srv.shutdown()
    threading.Thread(target=watchdog, daemon=True).start()
    log(f'serve: READY on 127.0.0.1:{PORT} ({dev})')
    srv.serve_forever()
    return 0


def query_vector(text, log=print):
    """embed one query: through a running server, else by loading the model here (slow start)"""
    import urllib.request
    try:
        req = urllib.request.Request(f'http://127.0.0.1:{PORT}/embed', data=json.dumps({'texts': [text]}).encode(),
                                     headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.load(r)['vectors'][0]
    except Exception:
        pass
    try:
        m, dev = load_model(log)
        return encode(m, [text], dev)[0].tolist()
    except ImportError:
        return None
