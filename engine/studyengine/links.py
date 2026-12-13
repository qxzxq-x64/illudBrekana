"""Fetch the content behind links: Moodle URL activities and links inside activity descriptions.

Colab notebooks (shared Drive files) -> .ipynb in the activity folder (extracted like any notebook)
Google Docs                          -> .docx in the activity folder
YouTube                              -> title, channel and thumbnail
Web pages                            -> readable text saved as .md in <activity>/links/
PDF links                            -> .pdf in <activity>/links/ (extracted like any PDF)
"""
import os, re, json, html, urllib.parse
from html.parser import HTMLParser
import requests
from .util import san, UA

SKIP = ('google.com/search', 'mailto:')


class _Article(HTMLParser):
    BLOCK = {'p': '', 'h1': '### ', 'h2': '### ', 'h3': '#### ', 'h4': '#### ', 'li': '- '}
    SKIP = {'script', 'style', 'nav', 'footer', 'header', 'aside', 'form', 'noscript', 'svg', 'button'}

    def __init__(self):
        super().__init__()
        self.out, self.cur, self.tag, self.skip, self.title, self.in_title, self.meta = [], [], None, 0, '', False, {}

    def handle_starttag(self, t, a):
        a = dict(a)
        if t in self.SKIP:
            self.skip += 1
        if t == 'title':
            self.in_title = True
        if t == 'meta' and a.get('content'):
            self.meta[a.get('property') or a.get('name') or ''] = a['content']
        if t in self.BLOCK and not self.skip:
            self.flush()
            self.tag = t
        if t in ('strong', 'b') and self.tag:
            self.cur.append('**')

    def handle_endtag(self, t):
        if t in self.SKIP and self.skip:
            self.skip -= 1
        if t == 'title':
            self.in_title = False
        if t in ('strong', 'b') and self.tag:
            self.cur.append('**')
        if t in self.BLOCK and t == self.tag:
            self.flush()

    def handle_data(self, d):
        if self.in_title:
            self.title += d
        elif self.tag and not self.skip:
            self.cur.append(d)

    def flush(self):
        if self.tag:
            txt = re.sub(r'\s+', ' ', ''.join(self.cur)).replace('** **', ' ').replace('****', '').strip()
            if len(txt.replace('*', '')) > 2:
                self.out.append(self.BLOCK[self.tag] + txt)
        self.tag, self.cur = None, []


def _get(url, **kw):
    r = requests.get(url, headers={'User-Agent': UA, 'Accept-Language': 'en'}, timeout=90, **kw)
    r.raise_for_status()
    return r


def fetch_one(url, folder, vault, label=''):
    """returns {'title', 'kind', 'md'?, 'file'?}; files are written below vault/folder"""
    rel = lambda p: os.path.relpath(p, vault).replace(os.sep, '/')
    m = re.search(r'colab\.research\.google\.com/drive/([\w-]+)', url) or re.search(r'drive\.google\.com/file/d/([\w-]+)', url)
    if m:
        data = _get(f'https://drive.google.com/uc?export=download&id={m.group(1)}').content
        if b'"cells"' in data[:400000]:
            os.makedirs(folder, exist_ok=True)
            p = os.path.join(folder, san(label or m.group(1), 80) + '.ipynb')
            open(p, 'wb').write(data)
            return {'title': label, 'kind': 'file', 'file': rel(p)}
        raise RuntimeError('shared file is not a notebook or is not public')
    m = re.search(r'docs\.google\.com/document/d/([\w-]+)', url)
    if m:
        data = _get(f'https://docs.google.com/document/d/{m.group(1)}/export?format=docx').content
        if data[:2] != b'PK':
            raise RuntimeError('Google Doc is not public')
        os.makedirs(folder, exist_ok=True)
        p = os.path.join(folder, san(label or 'Google Doc', 80) + '.docx')
        open(p, 'wb').write(data)
        return {'title': label, 'kind': 'file', 'file': rel(p)}
    m = re.search(r'(?:youtube\.com/watch\?v=|youtu\.be/|youtube\.com/shorts/)([\w-]{11})', url)
    if m:
        vid = m.group(1)
        meta = _get('https://www.youtube.com/oembed?format=json&url=' + urllib.parse.quote(f'https://www.youtube.com/watch?v={vid}')).json()
        d = os.path.join(folder, 'links')
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, f'youtube_{vid}.jpg')
        open(p, 'wb').write(_get(f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg').content)
        return {'title': meta.get('title', 'YouTube'), 'kind': 'video',
                'md': f"*{meta.get('author_name', '')}* · [Watch on YouTube]({url})\n\n![[{rel(p)}]]"}
    r = _get(url)
    ct = r.headers.get('content-type', '')
    d = os.path.join(folder, 'links')
    if 'pdf' in ct:
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, san(urllib.parse.unquote(r.url.rstrip('/').split('/')[-1]), 60).removesuffix('.pdf') + '.pdf')
        open(p, 'wb').write(r.content)
        return {'title': os.path.basename(p), 'kind': 'file', 'file': rel(p)}
    a = _Article()
    a.feed(r.text)
    a.flush()
    title = html.unescape((a.meta.get('og:title') or a.title).strip()) or label or url
    desc = html.unescape(a.meta.get('og:description') or a.meta.get('description') or '')
    body = [l for l in a.out if len(l) > 25 or l.startswith('#')]
    if not body and not desc:
        raise RuntimeError('page has no readable text (probably needs JavaScript)')
    md = (desc + '\n\n' if desc else '') + '\n\n'.join(body[:120]) + f'\n\n[Source]({url})'
    os.makedirs(d, exist_ok=True)
    open(os.path.join(d, san(title, 70) + '.md'), 'w', encoding='utf-8').write(f'# {title}\n\n{md}\n')
    return {'title': title, 'kind': 'page', 'md': md}


def run(manifest, vault, state_dir, log=print, progress=None, stop=None):
    """fetch every external link of every activity; results in state_dir/links.json keyed by url"""
    path = os.path.join(state_dir, 'links.json')
    data = json.load(open(path, encoding='utf-8')) if os.path.exists(path) else {}
    todo = []
    for cid, cd in manifest['courses'].items():
        for j in cd['jobs']:
            urls = []
            if j.get('ext'):
                urls.append((j['ext'], j['name']))
            for t, u in re.findall(r'\[([^\]]*)\]\((https?://[^)\s]+)\)', (j.get('text') or '') + '\n' + (j.get('desc') or '')):
                urls.append((u, t))
            for u, t in urls:
                if any(s in u for s in SKIP) or urllib.parse.urlparse(u).hostname == urllib.parse.urlparse(manifest['base']).hostname:
                    continue
                todo.append((u, t, j))
    for k, (u, t, j) in enumerate(todo):
        if stop and stop():
            break
        if progress:
            progress(k, len(todo), u)
        key = f"{j['id']}|{u}"
        if key in data and data[key].get('kind') != 'fail':
            continue
        try:
            v = fetch_one(u, os.path.join(vault, j['dir']), vault, t if t and not t.startswith('http') else j['name'])
            log(f'  + {v["kind"]}: {v["title"]}')
        except Exception as e:
            v = {'title': t or u, 'kind': 'fail', 'md': f'[{t or u}]({u})'}
            log(f'  ! {u}: {e}')
        v.update(mid=j['id'], url=u)
        data[key] = v
    json.dump(data, open(path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    log(f'links: {sum(1 for v in data.values() if v["kind"] != "fail")} fetched, {sum(1 for v in data.values() if v["kind"] == "fail")} kept as plain links')
    return data
