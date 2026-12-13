import html, os, re

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36'


def san(s, limit=90):
    """file/folder-name safe text (Windows); the plugin's crawler uses the same rules"""
    s = html.unescape(s or '').replace('"', "'")
    s = re.sub(r'[<>:"/\|?*\x00-\x1f]', '_', s)
    s = re.sub(r'\s+', ' ', s).strip()
    if len(s) > limit:
        b, e = os.path.splitext(s)
        s = (b[:limit - len(e)].rstrip(' .') + e) if 1 < len(e) <= 6 else s[:limit]
    return s.rstrip(' .') or '_'
