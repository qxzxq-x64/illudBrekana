r"""LaTeX in drill questions.

Convention: inline \( ... \), display \[ ... \]. A plain $ is always just a dollar sign, so prices, shell and
Python code are never mistaken for mathematics.

Formulas are rendered once, at build time, by the MathJax that ships with the native renderer (renderer/js) into
SVG. Every glyph is stored once per drill file (<defs>) and only referenced, so the drill needs no script, no font
and no network. Rendered formulas are cached in .moodlecanvas/math-cache.json: Node runs only for new ones.
"""
import json, os, re, subprocess

ENGINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(os.path.dirname(ENGINE), 'renderer', 'js', 'drill-math.mjs')
MATH = re.compile(r'\\\((.+?)\\\)|\\\[(.+?)\\\]', re.S)
VERSION = 2            # part of the cache: raise it when drill-math.mjs changes its output

SUP = dict(zip('0123456789-+()Tkptnmijlaexd', '⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺⁽⁾ᵀᵏᵖᵗⁿᵐⁱʲˡᵃᵉˣᵈ'))
SUB = dict(zip('0123456789-+aehijklmnptx', '₀₁₂₃₄₅₆₇₈₉₋₊ₐₑₕᵢⱼₖₗₘₙₚₜₓ'))
WORDS = {'alpha': 'α', 'beta': 'β', 'gamma': 'γ', 'delta': 'δ', 'varepsilon': 'ε', 'epsilon': 'ε', 'eta': 'η', 'theta': 'θ',
         'lambda': 'λ', 'mu': 'μ', 'sigma': 'σ', 'varphi': 'φ', 'phi': 'φ', 'omega': 'ω', 'pi': 'π', 'rho': 'ρ', 'tau': 'τ', 'sum': 'Σ',
         'prod': 'Π', 'Sigma': 'Σ', 'Delta': 'Δ', 'Theta': 'Θ', 'Omega': 'Ω', 'cdot': '·', 'times': '×', 'ne': '≠', 'neq': '≠',
         'le': '≤', 'leq': '≤', 'ge': '≥', 'geq': '≥', 'approx': '≈', 'in': '∈', 'notin': '∉', 'iff': '⇔', 'to': '→',
         'rightarrow': '→', 'leftarrow': '←', 'gets': '←', 'mapsto': '↦', 'subseteq': '⊆', 'supset': '⊃', 'odot': '⊙', 'll': '≪',
         'propto': '∝', 'sim': '~', 'pm': '±', 'partial': '∂', 'nabla': '∇', 'lfloor': '⌊', 'rfloor': '⌋', 'infty': '∞', 'dots': '…',
         'ldots': '…', 'cdots': '…', 'ell': 'ℓ', 'circ': '°', 'top': 'T', 'mid': '|', 'arg': 'arg', 'quad': ' ', 'qquad': ' '}


def spans(s):
    """[(tex, display)] of every formula in a string"""
    return [(m.group(1) or m.group(2), m.group(1) is None) for m in MATH.finditer(s or '')]


def _script(body, table, mark):
    body = body.strip()
    return ''.join(table[c] for c in body) if body and all(c in table for c in body) else mark + (body if len(body) == 1 else '{' + body + '}')


def plain_tex(t):
    """readable Unicode for a formula: used for search, tooltips and screen readers"""
    t = re.sub(r'\\begin\{(?:array)\}\{[^{}]*\}|\\(?:begin|end)\{[^{}]*\}|\\(?:left|right|displaystyle|bigl?|bigr|Bigl?|Bigr)(?![A-Za-z])', ' ', t)
    t = re.sub(r'\\tfrac12|\\frac12', '½', t)
    t = re.sub(r'\\(?:operatorname\*?|mathrm|text|mathbf|boldsymbol|mathcal)\{([^{}]*)\}', r' \1', t)
    t = re.sub(r'\\mathbb\{R\}', 'ℝ', t)
    t = re.sub(r'\\hat\s*\{?(\w)\}?', '\\1\u0302', t)
    t = t.replace('\\\\', '; ').replace('\\|', '‖').replace('\\{', '⦃').replace('\\}', '⦄').replace('\\%', '%').replace('{,}', ',')
    t = re.sub(r'\\[,;:! ]', ' ', t).replace('&', ' ')
    t = re.sub(r'\\([A-Za-z]+) ?', lambda m: WORDS.get(m.group(1), '\\frac' if m.group(1) == 'frac' else '√' if m.group(1) == 'sqrt' else m.group(1)), t)
    for _ in range(6):                                     # innermost braces first
        n = re.sub(r'√\{([^{}]*)\}', lambda m: '√' + (m.group(1) if len(m.group(1)) == 1 or m.group(1).isdigit() else f'({m.group(1)})'), t)
        n = re.sub(r'\\frac\{([^{}]*)\}\{([^{}]*)\}', lambda m: '/'.join(x if re.fullmatch(r'[\w∂.]+', x) else f'({x})' for x in m.groups()), n)
        n = re.sub(r'\^\{([^{}]*)\}', lambda m: _script(m.group(1), SUP, '^').replace('{', '⟨').replace('}', '⟩'), n)
        n = re.sub(r'_\{([^{}]*)\}', lambda m: _script(m.group(1), SUB, '_').replace('{', '⟨').replace('}', '⟩'), n)
        if n == t:
            break
        t = n
    t = re.sub(r'\^(\w)', lambda m: _script(m.group(1), SUP, '^'), t)
    t = re.sub(r'_(\w)', lambda m: _script(m.group(1), SUB, '_'), t)
    t = t.replace('{', '').replace('}', '').replace('⟨', '{').replace('⟩', '}').replace('⦃', '{').replace('⦄', '}').replace('-', '−')
    return re.sub(r'(?<=[(\[|]) ', '', re.sub(r'\s+', ' ', t)).strip()


def plain(s):
    return MATH.sub(lambda m: plain_tex(m.group(1) or m.group(2)), s or '')


def lint(s):
    """problems that can be seen without rendering"""
    out, rest = [], MATH.sub('', s or '')
    if re.search(r'\\[()\[\]]', rest):
        out.append('unpaired \\( \\) or \\[ \\]')
    if re.search(r'[\x00-\x08\x0b-\x1f]', s or ''):
        out.append('control character (LaTeX backslash not escaped in JSON)')
    for t, _ in spans(s):
        bare = re.sub(r'\\[\\{}]', '', t)
        if bare.count('{') != bare.count('}'):
            out.append('unbalanced braces in ' + t)
        if '\\(' in t or '\\[' in t.replace('\\\\[', ''):
            out.append('nested delimiters in ' + t)
    return out


def render(formulas, vault, node='node', log=print):
    """{(tex, display)} -> ({key: {'h': html, 'e': error}}, {glyph id: svg path}); key = ('D' if display else 'I') + tex"""
    path = os.path.join(vault, '.moodlecanvas', 'math-cache.json')
    cache = {'v': VERSION, 'math': {}, 'glyphs': {}}
    try:
        old = json.load(open(path, encoding='utf-8'))
        if old.get('v') == VERSION:
            cache = old
    except (OSError, ValueError):
        pass
    todo = sorted(('D' if d else 'I') + t for t, d in formulas if ('D' if d else 'I') + t not in cache['math'])
    if todo:
        env = dict(os.environ, NODE_NO_WARNINGS='1')
        kw = {'creationflags': 0x08000000} if os.name == 'nt' else {}
        try:
            p = subprocess.run([node, SCRIPT], input=json.dumps(todo).encode('utf-8'), stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, env=env, timeout=300, **kw)
            if p.returncode:
                raise RuntimeError(p.stderr.decode('utf-8', 'replace').strip()[-400:])
            res = json.loads(p.stdout.decode('utf-8'))
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as e:
            log(f'  ! {len(todo)} formulas could not be rendered ({e}); the drill shows them as text')
            return cache['math'], cache['glyphs']
        cache['math'].update(res['math'])
        cache['glyphs'].update(res['glyphs'])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + '.tmp'
        json.dump(cache, open(tmp, 'w', encoding='utf-8'), ensure_ascii=False)
        os.replace(tmp, path)
        log(f'math: rendered {len(todo)} new formulas')
    return cache['math'], cache['glyphs']
