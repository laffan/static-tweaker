# Static Tweaker

Edit a static site's text in the browser, then write the edits back to its
source.

Static Tweaker is one script tag. On a development host it adds a small box
to the page: turn on **Edit**, click any text and change it, format it with
Cmd/Ctrl+B, I or U, and drag list items into a new order. Every change is
logged in the box. Copy the log, and `apply.py` writes it into the HTML (and
into the JSON files that JavaScript-rendered text comes from).

It has no dependencies and no build step: `static-tweaker.js` for the browser,
`apply.py` (Python 3, standard library only) for the source.

## Try it

```
python3 -m http.server
```

Then open <http://localhost:8000/example/>.

## Add it to a site

Copy `static-tweaker.js` into the site and load it on every page:

```html
<script src="/static-tweaker.js" defer></script>
```

It only runs on development hosts: `localhost`, `127.0.0.1`, `file://` pages
and `*.vercel.app`, `*.netlify.app` and `*.pages.dev` previews. Anywhere else
it does nothing, so the production site is unaffected. Options go on the
script tag:

| Attribute | Default | Meaning |
| --- | --- | --- |
| `data-root` | the server root `/` | The site root, relative to the script's URL. File paths in the log are relative to it. Set it when the site lives in a subfolder, e.g. `data-root="../../"` for a script at `assets/dev/static-tweaker.js`. |
| `data-hosts` | the hosts above | Comma-separated hosts to run on. `*` stands for one part of a name: `*.my-preview.dev`. |
| `data-enabled` | `true` | `false` switches it off everywhere. |
| `data-key` | `static-tweaker` | localStorage key, if two sites share an origin. |

The same options can be set as `window.StaticTweaker = { root: "...", ... }`
before the script loads. Add `?tweak=off` to a URL to hide it on that page.

To remove it before launch, set `data-enabled="false"` or delete the script
tags:

```
grep -rl 'static-tweaker.js' --include='*.html' . | xargs sed -i '/static-tweaker.js/d'
```

(On macOS use `sed -i ''`.)

## Using it

1. Press **Edit** (or Alt+E). Editable text gets a dashed outline.
2. Click into any text and type. Enter or clicking away saves; Esc undoes the
   changes made since clicking in. Cmd/Ctrl+B, I and U make the selection
   bold, italic or underlined, written as `<strong>`, `<em>` and `<u>`.
   Pasting and dropping insert plain text.
3. Point at a list item and drag the blue ⠿ handle that appears to its left to
   reorder the list.
4. Links and buttons don't fire while editing; Cmd/Ctrl-click still follows a
   link. Changed text gets an orange outline.
5. Edits are kept in the browser per page and come back after a reload. The
   box shows the edits for every page, and **Copy** copies them all.
   Above the log, each change has a ↺ button that resets it to the original
   and drops it from the log, and each page has a **Clear** button that resets
   every change on that page. **Clear all** empties the log.

An edit whose new text is already in the source drops out of the log the next
time the page loads, so after you apply and redeploy, the box only holds what
is left.

## Applying a log

Save the copied log to a file (or pipe it in) and run:

```
python3 apply.py edits.txt --root path/to/site --dry-run
python3 apply.py edits.txt --root path/to/site
```

`--root` is the folder that `data-root` points at; it defaults to the current
directory. Surrounding text such as a chat message or code fence is ignored.
Each edit is reported as **applied**, **already applied**, **NOT FOUND** or
**AMBIGUOUS**; do the last two by hand from the log. Text edits are written
first, then reorders, innermost list first. Review `git diff` before
committing.

HTML edits are found by the element's CSS path and checked against the old
text, ignoring whitespace, entities and self-closing slashes; if the path
doesn't lead there, the whole file is searched and a single match is used.
Text that the page set from an attribute (a caption taken from
`data-caption`, say) is found in the attribute when it is unique.

JSON files are rewritten with two-space indentation, so a file in another
style will be reformatted.

## Text rendered from data files

When JavaScript renders text from a JSON file, the editor can't know where
the text came from unless the renderer says so. Mark the elements:

```js
title.dataset.stSource = "data.json#title";   // the field this element shows
title.dataset.stFormat = "text";              // set with textContent, so plain text

list.dataset.stSource = "data.json#items";    // the array the list is rendered from
list.dataset.stList = ".card";                // its items: the children matching this

card.querySelector("p").dataset.stSource = `data.json#items[${i}].note`;   // HTML field
```

The file is relative to the page, like a `fetch` URL. Edits to marked text are
logged against the JSON field instead of the HTML, and reordering a marked list
reorders the array. Without `data-st-format="text"` a field is treated as HTML,
so formatting is kept. `example/index.html` shows the whole pattern.

Every `<ul>` and `<ol>` is reorderable without any marking. `data-st-list` on
any other element makes it reorderable too, with or without a data source.

## The log

```json
{"staticTweaker": 1, "edits": [
  {"file":"about/index.html","selector":"body > main > p:nth-of-type(2)","near":"Who we are","before":"Old text","after":"New <strong>text</strong>"},
  {"file":"data.json","json":"items[0].name","page":"index.html","selector":"…","near":"…","before":"Tent","after":"Big tent"},
  {"file":"about/index.html","reorder":"body > main > ul","near":"Who we are","order":[1,0,2],"items":["First item…","Second item…","Third item…"]}
]}
```

- `file`: the source file, relative to the site root. `page` is the page the
  edit was made on, when that's a different file.
- `selector`: CSS path to the element; `near`: the heading above it.
- `before` / `after`: the element's HTML (plain text for `data-st-format="text"`
  fields). Repeated edits to one element are one entry. Inline SVG icons are
  shortened to `<svg/>` and restored by `apply.py`.
- `json`: the field or array, for text and lists rendered from a data file.
- `reorder`: the list's CSS path; `order`: the source positions of the items in
  their new order (`[1,0,2]` swaps the first two); `items`: each item's text in
  source order, used to check that the list is the one meant.
- `stale`: the page changed after the edit was made; check it by hand.
- Selectors and indices always describe the page as the source has it, before
  any reordering.

## What it edits

Every visible text block: the nearest block-level element around each piece
of text (a paragraph, a heading, a list item, a button), so inline formatting
and links inside it are edited with it. A container whose text all sits in
separate children (a row of links, a label beside a tooltip) is edited child by
child. Scripts, styles, form fields, media and SVG are left alone, and so is
text that the page adds after load until it appears (a MutationObserver picks
it up).
