/*
 * Static Tweaker: edit a static site's text in the browser, then write the
 * edits back to its source.
 *
 * Add one script tag to each page. In edit mode every piece of visible text is
 * editable (Cmd/Ctrl+B/I/U formats it) and list items get a drag handle to
 * reorder them. A floating box logs every change; Copy, then run apply.py on
 * the pasted log to write it back to the HTML (and JSON data files).
 *
 * Options, as attributes on the script tag (or window.StaticTweaker = {...}
 * set before it loads):
 *   data-root     the site root, relative to this script's URL. Paths in the
 *                 log are relative to it. Default: the server root "/".
 *   data-hosts    comma-separated hosts it runs on; "*" for a wildcard part.
 *                 Default: localhost, 127.0.0.1, *.vercel.app, *.netlify.app,
 *                 *.pages.dev, plus any file:// page.
 *   data-enabled  "false" switches it off everywhere.
 *   data-key      localStorage key, if two sites share an origin.
 * ?tweak=off on a URL hides it on that page.
 *
 * Text that JavaScript renders from a data file is mapped back with
 * attributes the renderer adds (see the README):
 *   data-st-source="content.json#apps[0].name"   field this element shows
 *   data-st-format="text"                        the field is plain text
 *   data-st-list=".card"                         this element is a reorderable
 *                                                list of the matching children
 */
(() => {
  "use strict";

  const script = document.currentScript;
  const cfg = Object.assign({}, window.StaticTweaker || {}, script ? script.dataset : {});
  if (String(cfg.enabled) === "false") return;
  const HOSTS = String(cfg.hosts || "localhost,127.0.0.1,[::1],*.vercel.app,*.netlify.app,*.pages.dev")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => new RegExp("^" + h.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]+") + "$", "i"));
  const onDevHost = location.protocol === "file:" || HOSTS.some((re) => re.test(location.hostname));
  if (!onDevHost || new URLSearchParams(location.search).get("tweak") === "off") return;

  // ---------------------------------------------------------------- paths
  // FILE is this page's source file, relative to the site root.
  const ROOT = cfg.root
    ? new URL(cfg.root, script ? script.src : location.href)
    : new URL(location.protocol === "file:" ? "./" : "/", location.href);
  const FILE = (() => {
    let p = decodeURIComponent(location.pathname);
    const r = decodeURIComponent(ROOT.pathname);
    if (p.startsWith(r)) p = p.slice(r.length);
    p = p.replace(/^\/+/, "");
    if (p === "" || p.endsWith("/")) p += "index.html";
    return p;
  })();

  // -------------------------------------------------------------- storage
  const KEY = (cfg.key || "static-tweaker") + ":v1"; // { file: { selector: entry } }
  const UI_KEY = (cfg.key || "static-tweaker") + ":ui"; // { editing, open }
  const read = (k, d) => {
    try {
      return JSON.parse(localStorage.getItem(k)) || d;
    } catch {
      return d;
    }
  };
  const write = (k, v) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  };
  let store = read(KEY, {});
  const ui = Object.assign({ editing: false, open: true }, read(UI_KEY, {}));
  const pageEdits = () => (store[FILE] ||= {});
  const save = () => {
    for (const f of Object.keys(store)) if (!Object.keys(store[f]).length) delete store[f];
    write(KEY, store);
  };

  // Whitespace-insensitive comparison, so a stray space or &nbsp; left by the
  // browser doesn't count as an edit.
  const canon = (s) =>
    String(s)
      .replace(/&nbsp;| /g, " ")
      .replace(/\s+/g, " ")
      .trim();

  // --------------------------------------------------------- which text
  const SKIP =
    "script,style,noscript,template,textarea,input,select,option,video,audio,canvas,svg,iframe,object,head";
  const targets = new Map(); // element -> { selector, original, json, text }

  const isInline = (el) => {
    const d = getComputedStyle(el).display;
    return d === "inline" || d === "contents";
  };
  const blockOf = (node) => {
    let el = node.parentElement;
    while (el && el !== document.body && isInline(el)) el = el.parentElement;
    return el;
  };
  const hasDirectText = (el) =>
    [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
  const textChildren = (el) =>
    [...el.children].filter((c) => !c.matches(SKIP) && c.textContent.trim()).length;
  const childOf = (ancestor, node) => {
    let el = node.parentElement;
    while (el && el.parentElement !== ancestor) el = el.parentElement;
    return el;
  };

  // A CSS path from <body> (or the nearest id) that querySelector can resolve.
  function selectorOf(el) {
    const parts = [];
    for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (e.id && document.querySelectorAll("#" + CSS.escape(e.id)).length === 1) {
        parts.unshift("#" + CSS.escape(e.id));
        return parts.join(" > ");
      }
      let part = e.tagName.toLowerCase();
      const cls = [...e.classList].filter((c) => !c.startsWith("st-"));
      if (cls.length) part += "." + cls.map(CSS.escape).join(".");
      const same = e.parentElement
        ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName)
        : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(e) + 1})`;
      parts.unshift(part);
    }
    parts.unshift("body");
    return parts.join(" > ");
  }

  // The nearest heading before the element, as a human landmark in the log.
  function nearOf(el) {
    let near = null;
    for (const h of document.body.querySelectorAll("h1,h2,h3,h4")) {
      if (h === el || h.contains(el)) continue;
      if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) near = h;
      else break;
    }
    const t = near && canon(near.textContent);
    return t ? (t.length > 80 ? t.slice(0, 77) + "..." : t) : undefined;
  }

  // Text rendered from a data file says where it came from:
  // data-st-source="file.json#path.to[0].field".
  function sourceOf(el) {
    const v = el.getAttribute("data-st-source");
    if (!v || !v.includes("#")) return null;
    const [file, path] = [v.slice(0, v.indexOf("#")), v.slice(v.indexOf("#") + 1)];
    return { file: relFile(file), path };
  }
  // A source file named relative to the page, as a path from the site root.
  function relFile(file) {
    const abs = decodeURIComponent(new URL(file, location.href).pathname);
    const r = decodeURIComponent(ROOT.pathname);
    return (abs.startsWith(r) ? abs.slice(r.length) : abs).replace(/^\/+/, "");
  }
  function jsonOf(el) {
    const src = sourceOf(el);
    return src && { file: src.file, path: src.path, text: el.getAttribute("data-st-format") === "text" };
  }

  const getValue = (el, info) => (info.text ? el.textContent : el.innerHTML);
  function setValue(el, info, v) {
    if (info.text) el.textContent = v;
    else el.innerHTML = v;
  }

  function scan() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = n.parentElement;
        if (!p || p.closest(SKIP) || p.closest("[data-st-target]")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    for (let n; (n = walker.nextNode()); ) nodes.push(n);
    if (!nodes.length) return;

    const blocks = nodes.map(blockOf);
    const blockSet = new Set(blocks);
    const blockCache = new Map();
    const candidates = new Set();
    nodes.forEach((n, i) => {
      const T = blocks[i];
      if (!T || T === document.body || !T.getClientRects().length) return;
      let info = blockCache.get(T);
      if (!info) {
        const nests = [...blockSet].some((B) => B && B !== T && T.contains(B));
        info = { direct: hasDirectText(T), split: nests || textChildren(T) >= 2 };
        blockCache.set(T, info);
      }
      // A block with its own text is edited whole. A container whose text all
      // sits in separate children (a row of links, a label beside a tooltip)
      // is edited child by child.
      let c = info.direct || !info.split ? T : childOf(T, n);
      // An element that maps to a data field is edited as one piece.
      const src = n.parentElement.closest("[data-st-source]");
      if (src && c && (c.contains(src) || src.contains(c)) && src !== document.body) c = src;
      if (c) candidates.add(c);
    });
    for (const el of candidates) {
      if (targets.has(el)) continue;
      if ([...candidates].some((o) => o !== el && o.contains(el))) continue;
      if (el.querySelector("[data-st-target]")) continue;
      register(el);
    }
    registerLists();
    render();
  }

  function register(el) {
    const json = jsonOf(el);
    const info = {
      selector: selectorOf(el),
      json: json && json.path,
      jsonFile: json && json.file,
      text: !!(json && json.text),
    };
    info.original = getValue(el, info);
    targets.set(el, info);
    el.setAttribute("data-st-target", "");

    const saved = pageEdits()[info.selector];
    if (saved) {
      if (canon(info.original) === canon(saved.before)) {
        setValue(el, info, saved.after);
        el.setAttribute("data-st-changed", "");
      } else if (canon(info.original) === canon(saved.after)) {
        delete pageEdits()[info.selector]; // the source has it now
        save();
      } else {
        saved.stale = true; // the source changed under this edit
        save();
      }
    }
    if (ui.editing) makeEditable(el, true);
  }

  function makeEditable(el, on) {
    if (!on) return el.removeAttribute("contenteditable");
    // Rich editing, for Cmd+B/I/U. Paste and drop are kept to plain text below.
    el.setAttribute("contenteditable", "true");
    el.spellcheck = true;
  }

  // --------------------------------------------------------- tracking
  // Browsers write bold and italic as <b> and <i>, and sometimes leave styled
  // <span>s behind. Write them the way the site does: <strong>, <em>, <u>.
  function tidy(html, original) {
    let out = html;
    if (!/<b[\s>]/i.test(original)) out = out.replace(/<(\/?)b>/gi, "<$1strong>");
    if (!/<i[\s>]/i.test(original)) out = out.replace(/<(\/?)i>/gi, "<$1em>");
    for (let prev; prev !== out; ) {
      prev = out;
      out = out.replace(/<span style="[^"]*">((?:(?!<span)[\s\S])*?)<\/span>/gi, "$1");
      out = out.replace(/<(strong|em|u)><\/\1>/gi, "");
      out = out.replace(/<\/(strong|em|u)><\1>/gi, "");
    }
    return out;
  }

  function record(el, { fixDom = false } = {}) {
    const info = targets.get(el);
    if (!info) return;
    let now = getValue(el, info);
    if (!info.text) {
      const t = tidy(now, info.original);
      if (t !== now && fixDom) el.innerHTML = t;
      now = t;
    }
    if (!/&nbsp;| /.test(info.original)) now = now.replace(/&nbsp;| /g, " ");
    if (!info.text && !/<br>\s*$/.test(info.original)) now = now.replace(/(<br>\s*)+$/, "");
    const edits = pageEdits();
    if (canon(now) === canon(info.original)) {
      delete edits[info.selector];
      el.removeAttribute("data-st-changed");
    } else {
      const prev = edits[info.selector];
      edits[info.selector] = {
        file: info.json ? info.jsonFile : FILE,
        ...(info.json ? { json: info.json, page: FILE } : {}),
        selector: info.selector,
        near: nearOf(el),
        before: info.original,
        after: now,
        t: prev ? prev.t : Date.now(),
      };
      el.setAttribute("data-st-changed", "");
    }
    refreshOrderLabels();
    save();
    render();
  }

  // ------------------------------------------------------- reordering
  // Lists whose items can be dragged into a new order: every <ul> and <ol>,
  // and any element marked data-st-list (its children matching the attribute's
  // selector, or all of them). Every selector and index in the log refers to
  // the page as the source has it, before any reordering; apply.py writes text
  // edits first and reorders after, innermost list first.
  const LIST_SEL = "ul, ol, [data-st-list]";
  const lists = new Map(); // list element -> { selector, json, jsonFile, orig: [items] }
  const itemsOf = (list) => {
    const sel = list.getAttribute("data-st-list") || (list.matches("ul, ol") ? "li" : "*");
    return [...list.children].filter((c) => c.matches(sel));
  };
  const labelOf = (el) => canon(el.textContent).slice(0, 60);
  const orderKey = (sel) => "order:" + sel;
  const itemFrom = (el) => {
    for (let e = el; e && e !== document.body; e = e.parentElement)
      if (lists.has(e.parentElement) && lists.get(e.parentElement).orig.includes(e)) return e;
    return null;
  };

  // Put the list's items in the given order (indices into the source order).
  function arrange(list, order) {
    const info = lists.get(list);
    const now = itemsOf(list);
    const marks = now.map((el) => {
      const m = document.createComment("");
      el.before(m);
      return m;
    });
    now.forEach((el) => el.remove());
    marks.forEach((m, k) => m.replaceWith(info.orig[order[k]]));
  }

  function registerLists() {
    // Note every new list first, then reorder: selectors and indices must be
    // read off the source order.
    const fresh = [];
    for (const list of document.body.querySelectorAll(LIST_SEL)) {
      if (lists.has(list) || list.closest("[data-st-target]")) continue;
      const items = itemsOf(list);
      if (items.length < 2) continue;
      const src = sourceOf(list);
      lists.set(list, { selector: selectorOf(list), json: src && src.path, jsonFile: src && src.file, orig: items });
      fresh.push(list);
    }
    for (const list of fresh) {
      const info = lists.get(list);
      const saved = pageEdits()[orderKey(info.selector)];
      if (!saved) continue;
      const labels = info.orig.map(labelOf).join("\n");
      const before = saved.items.join("\n");
      const moved = saved.order.map((i) => saved.items[i]).join("\n");
      if (saved.order.length !== info.orig.length) saved.stale = true;
      else if (labels === moved && labels !== before) delete pageEdits()[orderKey(info.selector)]; // in the source now
      else {
        if (labels !== before) saved.stale = true;
        arrange(list, saved.order);
      }
      save();
    }
  }

  function recordOrder(list) {
    const info = lists.get(list);
    const order = itemsOf(list).map((el) => info.orig.indexOf(el));
    const edits = pageEdits();
    const key = orderKey(info.selector);
    if (order.every((v, k) => v === k)) delete edits[key];
    else {
      const prev = edits[key];
      edits[key] = {
        file: info.json ? info.jsonFile : FILE,
        ...(info.json ? { json: info.json, page: FILE } : {}),
        reorder: info.selector,
        near: nearOf(list),
        order,
        items: info.orig.map(labelOf),
        t: prev ? prev.t : Date.now(),
      };
    }
    save();
    render();
  }

  // Item labels follow text edits, so they match the source once the apply
  // script has written those edits.
  function refreshOrderLabels() {
    for (const [, info] of lists) {
      const e = (store[FILE] || {})[orderKey(info.selector)];
      if (e) e.items = info.orig.map(labelOf);
    }
  }

  // What goes in the box. Inline SVG icons are shortened to <svg/>; apply.py
  // puts the originals back.
  const short = (html) => html.replace(/<svg\b[\s\S]*?<\/svg>/g, "<svg/>");
  function logText() {
    const all = [];
    for (const f of Object.keys(store)) for (const e of Object.values(store[f])) all.push(e);
    if (!all.length) return "";
    const key = (e) => `${e.file}\u0000${e.reorder ? 1 : 0}\u0000${String(e.t).padStart(15, "0")}`;
    all.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    const lines = all.map((e) => {
      const o = { file: e.file };
      if (e.json) Object.assign(o, { json: e.json, page: e.page });
      if (e.reorder) Object.assign(o, { reorder: e.reorder, near: e.near, order: e.order, items: e.items });
      else Object.assign(o, { selector: e.selector, near: e.near, before: short(e.before), after: short(e.after) });
      if (e.stale) o.stale = true;
      return "  " + JSON.stringify(o);
    });
    return `{"staticTweaker": 1, "edits": [\n${lines.join(",\n")}\n]}`;
  }

  // ------------------------------------------------------------ events
  let focusValue = null;
  const targetOf = (e) => (e.target instanceof Element ? e.target.closest("[data-st-target]") : null);
  const inPanel = (e) => e.composedPath().includes(host);

  document.addEventListener("input", (e) => {
    const el = targetOf(e);
    if (el) record(el);
  });
  document.addEventListener("focusin", (e) => {
    const el = targetOf(e);
    if (el && ui.editing) focusValue = [el, el.innerHTML];
  });
  document.addEventListener("focusout", (e) => {
    const el = targetOf(e);
    if (el && ui.editing) record(el, { fixDom: true });
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyE") {
        e.preventDefault();
        return setEditing(!ui.editing);
      }
      const el = ui.editing && targetOf(e);
      if (!el) return;
      if (e.key === "Enter") {
        e.preventDefault();
        el.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (focusValue && focusValue[0] === el) el.innerHTML = focusValue[1];
        record(el);
        el.blur();
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && ["b", "i", "u"].includes(e.key.toLowerCase())) {
        e.preventDefault();
        // Plain-text data fields (data-st-format="text") take no formatting.
        if (targets.get(el).text) return;
        document.execCommand("styleWithCSS", false, false);
        document.execCommand({ b: "bold", i: "italic", u: "underline" }[e.key.toLowerCase()]);
        record(el);
      } else if (e.key === " " && el.closest("button")) {
        // A space would press the button instead of typing.
        e.preventDefault();
        document.execCommand("insertText", false, " ");
      }
    },
    true,
  );
  document.addEventListener("paste", (e) => {
    const el = ui.editing && targetOf(e);
    if (!el) return;
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text/plain");
    document.execCommand("insertText", false, text.replace(/\s+/g, " "));
  });
  // While editing, clicks on links and buttons place the caret instead of
  // following them. Cmd/Ctrl-click still goes through.
  for (const type of ["click", "auxclick"])
    window.addEventListener(
      type,
      (e) => {
        if (!ui.editing || e.metaKey || e.ctrlKey || inPanel(e)) return;
        if (e.target instanceof Element && e.target.closest("a, button, summary, label")) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );
  for (const type of ["dragstart", "drop"])
    window.addEventListener(
      type,
      (e) => {
        if (ui.editing && !inPanel(e)) e.preventDefault();
      },
      true,
    );

  // ----------------------------------------------------------- panel
  const css = document.createElement("style");
  css.textContent = `
html.st-editing [data-st-target] { outline: 1px dashed rgba(10,132,255,.45); outline-offset: 2px; cursor: text; }
html.st-editing [data-st-target]:hover { outline-color: rgba(10,132,255,.9); }
html.st-editing [data-st-target][data-st-changed] { outline: 1px solid rgba(255,149,0,.95); }
html.st-editing [data-st-dragging] { opacity: .55; outline: 2px dashed #0a84ff !important; }
html.st-editing [data-st-target]:focus { outline: 2px solid #0a84ff; background-color: rgba(10,132,255,.07); opacity: 1 !important; visibility: visible !important; transform: none !important; }
`;
  document.head.appendChild(css);

  const host = document.createElement("div");
  host.id = "static-tweaker-root";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
<style>
  :host { all: initial; }
  .panel { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; width: min(440px, calc(100vw - 32px));
    font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; color: #f2f2f7;
    background: rgba(28,28,30,.96); border: 1px solid rgba(255,255,255,.12); border-radius: 12px;
    box-shadow: 0 10px 30px rgba(0,0,0,.35); overflow: hidden; }
  .bar { display: flex; align-items: center; gap: 6px; padding: 8px; }
  .title { flex: 1; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .count { color: #aeaeb2; font-weight: 400; }
  button { font: inherit; color: inherit; background: rgba(255,255,255,.1); border: 0; border-radius: 6px;
    padding: 4px 9px; cursor: pointer; white-space: nowrap; }
  button:hover { background: rgba(255,255,255,.18); }
  button.on { background: #0a84ff; }
  .body { padding: 0 8px 8px; }
  textarea { box-sizing: border-box; width: 100%; height: 180px; resize: vertical; margin: 0;
    font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #e5e5ea;
    background: rgba(0,0,0,.35); border: 1px solid rgba(255,255,255,.1); border-radius: 8px; padding: 8px; }
  .foot { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
  .hint { flex: 1; color: #8e8e93; font-size: 11px; }
  .closed .body { display: none; }
  .changes { max-height: 170px; overflow: auto; margin-bottom: 6px; }
  .changes:empty { display: none; }
  .page { display: flex; align-items: center; gap: 6px; margin: 2px 0; color: #aeaeb2; font-weight: 600; }
  .page + .page, .row + .page { margin-top: 6px; }
  .page .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .page .here { color: #8e8e93; font-weight: 400; }
  .row { display: flex; align-items: center; gap: 6px; padding: 1px 0 1px 8px; }
  .row .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row.stale .what { color: #ff9f0a; }
  button.small { padding: 1px 7px; font-size: 11px; }
  button.icon { padding: 0 6px; font-size: 13px; line-height: 18px; }
  .handle { position: fixed; z-index: 2147483646; display: none; width: 18px; height: 24px; margin: 0;
    padding: 0; border-radius: 5px; background: #0a84ff; color: #fff; cursor: grab; touch-action: none;
    font: 14px/24px -apple-system, BlinkMacSystemFont, sans-serif; text-align: center; user-select: none;
    box-shadow: 0 1px 4px rgba(0,0,0,.3); }
  .handle.dragging { cursor: grabbing; }
</style>
<div class="handle" title="Drag to reorder">⠿</div>
<div class="panel">
  <div class="bar">
    <button class="toggle" title="Alt+E">Edit</button>
    <span class="title">Static Tweaker <span class="count"></span></span>
    <button class="copy">Copy</button>
    <button class="fold" title="Show or hide the log"></button>
  </div>
  <div class="body">
    <div class="changes"></div>
    <textarea readonly spellcheck="false" placeholder="No edits yet. Turn on Edit and click any text."></textarea>
    <div class="foot">
      <span class="hint">Enter saves · Esc undoes · ⌘B/I/U formats · drag ⠿ to reorder · ⌘-click follows a link</span>
      <button class="clear-all">Clear all</button>
    </div>
  </div>
</div>`;
  const $ = (s) => shadow.querySelector(s);
  const panel = $(".panel");
  const box = $("textarea");

  // One floating handle, shown beside the list item under the pointer.
  const handle = $(".handle");
  let hoverItem = null;
  let drag = null;

  function placeHandle(item) {
    hoverItem = item;
    if (!item) return (handle.style.display = "none");
    const r = item.getBoundingClientRect();
    handle.style.display = "block";
    handle.style.left = Math.max(2, r.left - 24) + "px";
    handle.style.top = r.top + Math.min(r.height / 2, 14) - 12 + "px";
  }
  const nearRect = (r, x, y, pad = 30) => x >= r.left - pad && x <= r.right && y >= r.top && y <= r.bottom;

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!ui.editing || drag) return;
      if (e.composedPath().includes(handle)) return;
      const item = e.target instanceof Element ? itemFrom(e.target) : null;
      if (item) return placeHandle(item);
      if (hoverItem && hoverItem.isConnected && nearRect(hoverItem.getBoundingClientRect(), e.clientX, e.clientY)) return;
      placeHandle(null);
    },
    { passive: true },
  );
  window.addEventListener("scroll", () => drag || placeHandle(hoverItem && hoverItem.isConnected ? hoverItem : null), {
    passive: true,
    capture: true,
  });

  handle.addEventListener("pointerdown", (e) => {
    if (!hoverItem) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    hoverItem.setAttribute("data-st-dragging", "");
    drag = { item: hoverItem, list: hoverItem.parentElement };
  });
  handle.addEventListener("pointermove", (e) => {
    if (!drag) return;
    handle.style.top = e.clientY - 12 + "px";
    const { item, list } = drag;
    for (const other of itemsOf(list)) {
      if (other === item) continue;
      const r = other.getBoundingClientRect();
      if (e.clientX < r.left - 40 || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) continue;
      const after = item.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING;
      if (after) other.after(item);
      else other.before(item);
      break;
    }
  });
  const endDrag = () => {
    if (!drag) return;
    drag.item.removeAttribute("data-st-dragging");
    handle.classList.remove("dragging");
    recordOrder(drag.list);
    const item = drag.item;
    drag = null;
    placeHandle(item);
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);

  function render() {
    const total = Object.values(store).reduce((n, f) => n + Object.keys(f).length, 0);
    const here = Object.keys(store[FILE] || {}).length;
    $(".count").textContent = total ? `· ${here} here, ${total} in all` : "";
    $(".toggle").classList.toggle("on", ui.editing);
    $(".toggle").textContent = ui.editing ? "Editing" : "Edit";
    $(".fold").textContent = ui.open ? "–" : "+";
    panel.classList.toggle("closed", !ui.open);
    const text = logText();
    if (box.value !== text) box.value = text;
    renderChanges();
  }

  function setEditing(on) {
    ui.editing = on;
    write(UI_KEY, ui);
    document.documentElement.classList.toggle("st-editing", on);
    for (const el of targets.keys()) makeEditable(el, on);
    if (!on) placeHandle(null);
    if (!on && document.activeElement && document.activeElement.closest("[data-st-target]"))
      document.activeElement.blur();
    render();
  }

  function undoPage() {
    for (const [list, info] of lists) arrange(list, info.orig.map((_, k) => k));
    for (const [el, info] of targets) {
      if (!el.hasAttribute("data-st-changed")) continue;
      setValue(el, info, info.original);
      el.removeAttribute("data-st-changed");
    }
    delete store[FILE];
    save();
    render();
  }

  // Put one change back the way the source has it, and drop it from the log.
  // A change on another page is only dropped: that page loads the original.
  function resetChange(f, key) {
    const edits = store[f];
    if (!edits || !edits[key]) return;
    if (f === FILE) {
      if (key.startsWith("order:")) {
        for (const [list, info] of lists)
          if (orderKey(info.selector) === key) arrange(list, info.orig.map((_, k) => k));
      } else {
        for (const [el, info] of targets) {
          if (info.selector !== key) continue;
          setValue(el, info, info.original);
          el.removeAttribute("data-st-changed");
        }
      }
    }
    delete edits[key];
    refreshOrderLabels();
    save();
    render();
  }

  function clearPage(f) {
    if (f === FILE) return undoPage();
    delete store[f];
    save();
    render();
  }

  // The list of changes above the log: one row per change, grouped by page.
  const changesEl = $(".changes");
  let changesSig = null;
  const plain = (html) => canon(new DOMParser().parseFromString(String(html), "text/html").body.textContent);
  const clip = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
  function describe(e) {
    if (e.reorder) {
      const first = e.order.slice(0, 3).map((i) => clip(e.items[i] || "", 18));
      return {
        text: `Reorder${e.near ? " under " + e.near : ""}: ${first.join(", ")}${e.order.length > 3 ? ", …" : ""}`,
        title: e.order.map((i) => e.items[i]).join("\n"),
      };
    }
    const b = plain(e.before);
    const a = plain(e.after);
    if (b === a) return { text: `Formatting: “${clip(a, 60)}”`, title: e.after };
    return { text: `“${clip(b, 26)}” → “${clip(a, 34)}”`, title: `Was: ${b}\nNow: ${a}` };
  }
  function button(label, cls, title, onClick) {
    const btn = document.createElement("button");
    btn.className = cls;
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.addEventListener("click", onClick);
    return btn;
  }
  function renderChanges() {
    const pages = Object.keys(store).filter((f) => Object.keys(store[f]).length);
    pages.sort((a, b) => (a === FILE ? -1 : b === FILE ? 1 : a < b ? -1 : 1));
    const sig = JSON.stringify(pages.map((f) => [f, store[f]]));
    if (sig === changesSig) return;
    changesSig = sig;
    changesEl.replaceChildren();
    for (const f of pages) {
      const head = document.createElement("div");
      head.className = "page";
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = f;
      if (f === FILE) {
        const here = document.createElement("span");
        here.className = "here";
        here.textContent = " · this page";
        name.append(here);
      }
      head.append(
        name,
        button("Clear", "small", `Undo every change on ${f}`, () => {
          const n = Object.keys(store[f] || {}).length;
          if (n === 1 || confirm(`Undo all ${n} changes on ${f}?`)) clearPage(f);
        }),
      );
      changesEl.append(head);
      const entries = Object.entries(store[f]).sort(
        ([, a], [, b]) => (a.reorder ? 1 : 0) - (b.reorder ? 1 : 0) || a.t - b.t,
      );
      for (const [key, e] of entries) {
        const row = document.createElement("div");
        row.className = "row" + (e.stale ? " stale" : "");
        const what = document.createElement("span");
        what.className = "what";
        const d = describe(e);
        what.textContent = d.text;
        what.title = (e.stale ? "The source changed under this edit.\n" : "") + d.title;
        row.append(what, button("↺", "icon", "Reset to original", () => resetChange(f, key)));
        changesEl.append(row);
      }
    }
  }

  $(".toggle").addEventListener("click", () => setEditing(!ui.editing));
  $(".fold").addEventListener("click", () => {
    ui.open = !ui.open;
    write(UI_KEY, ui);
    render();
  });
  $(".copy").addEventListener("click", async () => {
    const text = logText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      ui.open = true;
      render();
      box.focus();
      box.select();
      document.execCommand("copy");
    }
    const b = $(".copy");
    b.textContent = "Copied";
    setTimeout(() => (b.textContent = "Copy"), 1200);
  });
  $(".clear-all").addEventListener("click", () => {
    if (!Object.keys(store).length || !confirm("Clear the edit log for every page?")) return;
    undoPage();
    store = {};
    save();
    render();
  });
  // Another tab changed the log.
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) {
      store = read(KEY, {});
      render();
    }
  });

  // ------------------------------------------------------------- start
  function start() {
    document.documentElement.appendChild(host);
    document.documentElement.classList.toggle("st-editing", ui.editing);
    scan();
    // Pages that render text with JavaScript add it later, so watch for it.
    let timer;
    new MutationObserver((muts) => {
      if (muts.every((m) => m.target instanceof Element && m.target.closest("[data-st-target]"))) return;
      clearTimeout(timer);
      timer = setTimeout(scan, 150);
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
