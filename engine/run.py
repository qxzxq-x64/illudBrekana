"""illudBrekana engine CLI (the Obsidian plugin calls this; it also works from a shell).

python run.py <step> --vault <vault> [--courses id,id] [...]
steps:
  links     fetch content behind links (Colab, Google Docs, PDFs, YouTube, web pages)
  extract   local per-slide/page extraction with images (only new files)
  aiprep    cut files into Gemini-sized chunks (.moodlecanvas/ai/plan.json)
  build     build Lectures/Practice canvases (uses Gemini notes where present, measured heights)
  split     split canvases into Weeks/<CODE - Subject>/*.json
  drill     validate the question bank (_bank) and build the offline drill HTML (--check: only validate)
  locate    give drill questions their exact source sentence, page / cell / line (--only T2/AML,...; --check: verify stored quotes)
  vet       check a file of questions written by Gemini: LaTeX and source quotes (--file <vault path>; --tr: a file of translations)
  local     build canvases for a local course folder (markdown notes) and split them into Units (--dir <folder>)
  chunks    cut all materials into search chunks (.moodlecanvas/embed/chunks.json)
  embed     embed every chunk with the local model BAAI/bge-m3 (run with the embedding Python: torch + sentence-transformers)
  serve     keep bge-m3 loaded and embed search queries over HTTP (127.0.0.1:8766)
  search    semantic + keyword search over the materials (--q "..." [--k 8] [--course CODE] [--json])
  deps      check Python packages
"""
import argparse, json, os, sys, traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def log(s):
    print(s, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('step')
    ap.add_argument('--vault', required=True)
    ap.add_argument('--courses', default='')
    ap.add_argument('--dir', default='')
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--pages', type=int, default=12)
    ap.add_argument('--q', default='')
    ap.add_argument('--k', type=int, default=8)
    ap.add_argument('--course', default='')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--only', default='')
    ap.add_argument('--file', default='')
    ap.add_argument('--tr', action='store_true')
    a = ap.parse_args()
    vault = os.path.abspath(a.vault)
    state = os.path.join(vault, '.moodlecanvas')
    os.makedirs(state, exist_ok=True)
    courses = [c for c in a.courses.split(',') if c] or None
    opts_p = os.path.join(state, 'options.json')
    opts = json.load(open(opts_p, encoding='utf-8')) if os.path.exists(opts_p) else {}

    if a.step == 'deps':
        missing = []
        for mod in ('requests', 'bs4', 'pymupdf', 'pptx', 'docx', 'PIL'):
            try:
                __import__(mod)
            except ImportError:
                missing.append(mod)
        log('missing: ' + ', '.join(missing) if missing else 'all Python packages present')
        return 1 if missing else 0
    if a.step == 'links':
        from studyengine import links
        man = json.load(open(os.path.join(state, 'manifest.json'), encoding='utf-8'))
        if courses:
            man = dict(man, courses={k: v for k, v in man['courses'].items() if k in courses})
        links.run(man, vault, state, log=log)
    elif a.step == 'extract':
        from studyengine import extractor
        extractor.run(vault, os.path.join(state, 'extract.json'), log=log)
    elif a.step == 'aiprep':
        from studyengine import aiprep
        aiprep.run(vault, state, courses, a.pages, log=log)
    elif a.step == 'build':
        from studyengine import builder
        builder.build(vault, state, opts, log=log, courses=courses)
    elif a.step == 'split':
        from studyengine import split
        split.run(vault, log=log)
    elif a.step == 'drill':
        from studyengine import bank
        return bank.main(vault, a.check, log=log)
    elif a.step == 'locate':
        from studyengine import locate, vet
        if a.check:
            return vet.check_refs(vault, log=log)
        locate.run(vault, log=log, only=[o for o in a.only.split(',') if o] or None)
    elif a.step == 'vet':
        from studyengine import vet
        return (vet.translations if a.tr else vet.run)(vault, a.file, log=log)
    elif a.step == 'chunks':
        from studyengine import chunks
        chunks.run(vault, log=log)
    elif a.step == 'embed':
        from studyengine import embedder
        return embedder.embed_all(vault, log=log)
    elif a.step == 'serve':
        from studyengine import embedder
        return embedder.serve(vault, log=log)
    elif a.step == 'search':
        from studyengine import search
        return search.main(vault, a.q, a.k, a.course or None, a.json, log=log)
    elif a.step == 'local':
        from studyengine import localvault
        d = os.path.join(vault, a.dir)
        # heights measured in this vault are keyed "<dir>/<canvas>"; the course folder is its own vault
        hv = os.path.join(vault, '_canvas-heights.json')
        if os.path.exists(hv):
            src = json.load(open(hv, encoding='utf-8'))
            hp = os.path.join(d, '_canvas-heights.json')
            dst = json.load(open(hp, encoding='utf-8')) if os.path.exists(hp) else {}
            pre = a.dir.rstrip('/') + '/'
            for k, v in src.items():
                if k.startswith(pre):
                    dst[k[len(pre):]] = v
            wide = {k[len(pre):]: v for k, v in src.get('__wide__', {}).items() if k.startswith(pre)}
            if wide:
                dst.setdefault('__wide__', {}).update(wide)
            json.dump(dst, open(hp, 'w', encoding='utf-8'))
        localvault.run(d, log=log)
        from studyengine import units
        units.split(d, log=log)
    else:
        log('unknown step ' + a.step)
        return 2
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main() or 0)
    except Exception as e:
        log('ERROR: ' + repr(e))
        log(traceback.format_exc())
        sys.exit(1)
