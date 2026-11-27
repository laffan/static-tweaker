#!/usr/bin/env python3
"""Apply a Static Tweaker log to a static site's source.

Usage:

    python3 apply.py LOG [--root SITE_DIR] [--dry-run]
    pbpaste | python3 apply.py - --root SITE_DIR

LOG is the text copied from the Static Tweaker box. Anything around the JSON
(a chat message, a code fence) is ignored. SITE_DIR is the folder that the
script tag's data-root points at (default: the current directory); the
"file" of each edit is relative to it.

Text edits are written first, then reorders, innermost list first. Each edit
is reported as one of:
  applied           written to the file
  already applied   the file already has the change
  NOT FOUND         the old text or list isn't where the log says; do it by hand
  AMBIGUOUS         the old text appears more than once; do it by hand

HTML edits are found by the element's CSS path and checked against the old
text, ignoring differences in whitespace, entities and self-closing slashes.
If the path doesn't lead to it, the whole file is searched and a single match
is used. JSON edits are written to the exact field the log names, and JSON
files are rewritten with two-space indentation. Exit status is 1 when any
edit still needs a hand.
"""

import html
import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
        "param", "source", "track", "wbr"}
ENTITY = re.compile(r"&(#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);?")
SVG = "<svg/>"


def canon_map(src, lo=0, hi=None):
    """Canonical text of src[lo:hi], with each character's source span.

    Entities are decoded, whitespace runs become one space, '/>' becomes '>',
    '=""' is dropped and each inline <svg>...</svg> becomes the token <svg/>.
    """
    hi = len(src) if hi is None else hi
    chars, spans = [], []
    i, in_tag = lo, False

    def emit(text, a, b):
        for ch in text:
            chars.append(ch)
            spans.append((a, b))

    while i < hi:
        c = src[i]
        if not in_tag and src.startswith(SVG, i):
            emit(SVG, i, i + len(SVG))
            i += len(SVG)
            continue
        if not in_tag and src.startswith("<svg", i) and i + 4 < hi and src[i + 4] in " >\t\n\r/":
            j = src.find("</svg>", i)
            j = hi if j < 0 else min(j + 6, hi)
            emit(SVG, i, j)
            i = j
            continue
        if c.isspace() or c == " ":
            j = i
            while j < hi and (src[j].isspace() or src[j] == " "):
                j += 1
            if not chars or chars[-1] != " ":
                emit(" ", i, j)
            i = j
            continue
        if c == "&":
            m = ENTITY.match(src, i)
            if m:
                ch = html.unescape(m.group())
                if ch != m.group():
                    if ch == " ":
                        ch = " "
                    if ch == " " and chars and chars[-1] == " ":
                        i = m.end()
                        continue
                    emit(ch, i, m.end())
                    i = m.end()
                    continue
        if c == "<":
            in_tag = True
        elif in_tag:
            if c == ">":
                in_tag = False
                if chars and chars[-1] == " ":
                    chars.pop(); spans.pop()
            elif c == "/" and src[i + 1:i + 2] == ">":
                if chars and chars[-1] == " ":
                    chars.pop(); spans.pop()
                i += 1
                continue
            elif src.startswith('=""', i):
                i += 3
                continue
        emit(c, i, i + 1)
        i += 1
    return "".join(chars), spans


def canon(s):
    text, _ = canon_map(s)
    return text.strip()


class Tree(HTMLParser):
    """Element tree with source offsets: start (of '<'), inner start, inner end."""

    def __init__(self, src):
        super().__init__(convert_charrefs=False)
        self.src = src
        self.lines = [0]
        for m in re.finditer("\n", src):
            self.lines.append(m.end())
        self.root = {"tag": "#root", "attrs": {}, "children": [], "inner": (0, len(src))}
        self.stack = [self.root]
        self.feed(src)
        self.close()

    def _pos(self):
        line, col = self.getpos()
        return self.lines[line - 1] + col

    def handle_starttag(self, tag, attrs):
        start = self._pos()
        text = self.get_starttag_text() or ""
        el = {"tag": tag, "attrs": dict(attrs), "children": [],
              "inner": [start + len(text), None],
              "outer": [start, start + len(text) if tag in VOID else None]}
        self.stack[-1]["children"].append(el)
        if tag not in VOID:
            self.stack.append(el)

    def handle_startendtag(self, tag, attrs):
        start = self._pos()
        text = self.get_starttag_text() or ""
        self.stack[-1]["children"].append(
            {"tag": tag, "attrs": dict(attrs), "children": [],
             "inner": [start + len(text), start + len(text)],
             "outer": [start, start + len(text)]})

    def handle_endtag(self, tag):
        pos = self._pos()
        for k in range(len(self.stack) - 1, 0, -1):
            if self.stack[k]["tag"] == tag:
                close = self.src.find(">", pos) + 1
                for el in self.stack[k:]:
                    if el["inner"][1] is None:
                        el["inner"][1] = pos
                        el["outer"][1] = close if el is self.stack[k] else pos
                del self.stack[k:]
                return

    def walk(self, el=None):
        el = el or self.root
        for c in el["children"]:
            yield c
            yield from self.walk(c)


PART = re.compile(r"^(#(?P<id>[^ >]+)|(?P<tag>[a-z0-9-]+)(?P<cls>(\.[^.:#]+)*)(:nth-of-type\((?P<n>\d+)\))?)$")


def find_element(tree, selector):
    """Resolve a selector made by inline-edit.js: 'body > tag.cls:nth-of-type(n) > ...'."""
    parts = [p.strip() for p in selector.split(">")]
    current = None
    for k, part in enumerate(parts):
        m = PART.match(part.replace("\\", ""))
        if not m:
            return None
        if m.group("id"):
            current = next((e for e in tree.walk() if e["attrs"].get("id") == m.group("id")), None)
        elif k == 0 and m.group("tag") == "body":
            current = next((e for e in tree.walk() if e["tag"] == "body"), None)
        else:
            if current is None:
                return None
            same = [c for c in current["children"] if c["tag"] == m.group("tag")]
            n = int(m.group("n") or 1)
            if len(same) < n:
                return None
            current = same[n - 1]
        if current is None:
            return None
    return current


def find_all(hay, needle):
    out, start = [], 0
    while needle:
        i = hay.find(needle, start)
        if i < 0:
            return out
        out.append(i)
        start = i + 1
    return out


def restore_svgs(after, src, a, b):
    """Swap the <svg/> tokens in `after` for the SVGs in src[a:b], in order."""
    if SVG not in after:
        return after
    svgs = re.findall(r"<svg\b[\s\S]*?</svg>", src[a:b])
    pieces = after.split(SVG)
    if len(pieces) - 1 != len(svgs):
        return None
    out = pieces[0]
    for svg, piece in zip(svgs, pieces[1:]):
        out += svg + piece
    return out


def apply_html(src, edit):
    before, after = canon(edit["before"]), edit["after"]
    if not before:
        return src, "NOT FOUND (empty old text)"
    regions = []
    try:
        el = find_element(Tree(src), edit["selector"])
    except Exception:
        el = None
    if el and el["inner"][1] is not None:
        regions.append(tuple(el["inner"]))
    regions.append((0, len(src)))
    for lo, hi in regions:
        text, spans = canon_map(src, lo, hi)
        hits = find_all(text, before)
        if len(hits) == 1:
            a = spans[hits[0]][0]
            b = spans[hits[0] + len(before) - 1][1]
            new = restore_svgs(after, src, a, b)
            if new is None:
                return src, "NOT FOUND (icons in the text changed; apply by hand)"
            if src.rfind("<", 0, a) > src.rfind(">", 0, a):  # inside an attribute value
                new = new.replace('"', "&quot;")
            return src[:a] + new + src[b:], "applied"
        if len(hits) > 1:
            return src, f"AMBIGUOUS ({len(hits)} matches)"
        if canon(after) and len(find_all(text, canon(after))) == 1:
            return src, "already applied"
    return src, "NOT FOUND"


def label(html_text):
    """The editor's label for a list item: its text, first 60 characters."""
    text = re.sub(r"<svg\b[\s\S]*?</svg>|<[^>]*>", "", html_text)
    return re.sub(r"\s+", " ", html.unescape(text).replace("\u00a0", " ")).strip()[:60]


def check_order(edit, labels):
    """Status for a reorder given the list's current item labels, or None to go ahead."""
    order, items = edit["order"], edit["items"]
    if sorted(order) != list(range(len(items))) or len(labels) != len(items):
        return f"NOT FOUND (the list has {len(labels)} items, the log {len(items)})"
    moved = [items[i] for i in order]
    if labels == moved and labels != items:
        return "already applied"
    if labels != items:
        return "NOT FOUND (the list's items differ from the log; apply by hand)"
    return None


def apply_reorder_html(src, edit):
    try:
        el = find_element(Tree(src), edit["reorder"])
    except Exception:
        el = None
    if not el or el["tag"] not in ("ul", "ol"):
        return src, "NOT FOUND (no such list)"
    items = [c for c in el["children"] if c["tag"] == "li"]
    if any(c["outer"][1] is None for c in items):
        return src, "NOT FOUND (a list item has no closing tag; apply by hand)"
    pieces = [src[c["outer"][0]:c["outer"][1]] for c in items]
    status = check_order(edit, [label(p) for p in pieces])
    if status:
        return src, status
    gaps = [src[a["outer"][1]:b["outer"][0]] for a, b in zip(items, items[1:])]
    out = pieces[edit["order"][0]]
    for gap, i in zip(gaps, edit["order"][1:]):
        out += gap + pieces[i]
    return src[:items[0]["outer"][0]] + out + src[items[-1]["outer"][1]:], "applied"


def json_node(data, path):
    node = data
    for name, idx in re.findall(r"([A-Za-z_]\w*)|\[(\d+)\]", path):
        node = node[name if name else int(idx)]
    return node


def apply_reorder_json(data, edit):
    try:
        arr = json_node(data, edit["json"])
    except (KeyError, IndexError, TypeError):
        return "NOT FOUND (no such field)"
    if not isinstance(arr, list):
        return "NOT FOUND (field is not a list)"
    # The editor's label is the rendered item's text. A JSON item fits it when
    # one of its own text fields shows up in it.
    def texts(x):
        vals = x.values() if isinstance(x, dict) else [x]
        return [label(v) for v in vals if isinstance(v, str) and len(label(v)) >= 2]
    order, items = edit["order"], edit["items"]
    if sorted(order) != list(range(len(items))) or len(arr) != len(items):
        return f"NOT FOUND (the list has {len(arr)} items, the log {len(items)})"
    fits = lambda labels: all(any(t[:40] in l for t in texts(x)) for x, l in zip(arr, labels))
    if fits([items[i] for i in order]) and not fits(items):
        return "already applied"
    if not fits(items):
        return "NOT FOUND (the list's items differ from the log; apply by hand)"
    arr[:] = [arr[i] for i in order]
    return "applied"


def apply_json(data, edit):
    node, parent, key = data, None, None
    for name, idx in re.findall(r"([A-Za-z_]\w*)|\[(\d+)\]", edit["json"]):
        parent, key = node, (name if name else int(idx))
        try:
            node = node[key]
        except (KeyError, IndexError, TypeError):
            return "NOT FOUND (no such field)"
    if not isinstance(node, str):
        return "NOT FOUND (field is not text)"
    if canon(node) == canon(edit["before"]):
        parent[key] = edit["after"]
        return "applied"
    if canon(node) == canon(edit["after"]):
        return "already applied"
    return "NOT FOUND (field holds other text)"


def main(argv):
    root = Path.cwd()
    if "--root" in argv:
        i = argv.index("--root")
        root = Path(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    args = [a for a in argv if not a.startswith("--")]
    dry = "--dry-run" in argv
    if len(args) != 1:
        print(__doc__)
        return 2
    raw = sys.stdin.read() if args[0] == "-" else Path(args[0]).read_text(encoding="utf-8")
    start, end = raw.find("{"), raw.rfind("}")
    log = json.loads(raw[start:end + 1])
    files, json_files, failed = {}, {}, 0
    def depth(e):
        return e["json"].count("[") if e.get("json") else e["reorder"].count(">")
    texts = [e for e in log["edits"] if not e.get("reorder")]
    orders = sorted((e for e in log["edits"] if e.get("reorder")), key=depth, reverse=True)
    for n, edit in enumerate(texts + orders, 1):
        path = root / edit["file"]
        what = edit.get("json") or edit.get("near") or edit.get("selector") or edit.get("reorder")
        name = f"{n:>3}. {edit['file']} {'reorder ' if edit.get('reorder') else ''}{what}"
        if not path.exists():
            status = "NOT FOUND (no such file)"
        elif edit.get("json"):
            if path not in json_files:
                json_files[path] = json.loads(path.read_text(encoding="utf-8"))
            fn = apply_reorder_json if edit.get("reorder") else apply_json
            status = fn(json_files[path], edit)
        else:
            if path not in files:
                files[path] = path.read_text(encoding="utf-8")
            fn = apply_reorder_html if edit.get("reorder") else apply_html
            files[path], status = fn(files[path], edit)
        if edit.get("stale") and status != "applied":
            status += " (the editor flagged the page as changed since this edit)"
        if not status.startswith(("applied", "already")):
            failed += 1
        print(f"{name}\n     {status}")
    if not dry:
        for path, text in files.items():
            path.write_text(text, encoding="utf-8")
        for path, data in json_files.items():
            path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\n{len(log['edits']) - failed} of {len(log['edits'])} handled"
          + (" (dry run, nothing written)" if dry else "")
          + (f"; {failed} need a hand" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
