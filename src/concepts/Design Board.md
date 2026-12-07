---
description: "Interactive HTML design boards (OpenDesign): author only board.json data and call opendesign/render, iterate rounds without overwriting prior pages, retrieve earlier boards via job/list + job/read, and hand off chosen variants."
parent: Job
---
When a person asks for design directions, UI prototypes, layout explorations,
or visual comparisons ("show me 3 directions for the floating call pill"),
deliver a single self-contained **`board.html`** rendered by `opendesign/render`.

## 1. Author data only — never canvas chrome

Never hand-write pan/zoom canvases, top bars, page switchers, comment pins, or
toolbar HTML. Write **`board.json`** (or pass inline `data`) and call
`opendesign/render`. The step validates the schema, wraps every variant in an
isolated `sandbox="allow-scripts"` iframe with element inspection and comment
pins, and writes both `board.html` and normalized `board.json` beside it.

## 2. Choose `matrix` vs `frame`

- **`matrix`** — best when comparing multiple directions across multiple
  surfaces or states (like a call pill across `Call window`, `Sidebar card`,
  and `Floating bar`):
  - Put the current baseline first (`Today`) when redesigning an existing UI,
    followed by labeled directions (`S1`, `S2`, `S3`), each with a concise
    `description` explaining the tradeoff.
  - Mark your recommended direction with `badge: "pick"`.
  - End with a `footer` (`{ title: "The rule.", text: "Why S2. ..." }`)
    summarizing the design principle and recommendation.
- **`frame`** — best for freeform side-by-side screens (for example, 3 landing
  page directions at `1280×800`, or mobile flows at `390×844`), each with its
  own `title`, optional `badge`, `description`, `width`, `height`, and `html`.

## 3. Variant HTML rules

Each variant cell (`html`) runs inside its own isolated `<iframe srcdoc>`:
- Keep every variant **zero-network**: inline `<style>`, inline SVGs, system
  font stacks, and no external CDN scripts, stylesheets, or font links.
- Use realistic domain copy, numbers, and states — never placeholder Lorem
  ipsum.
- Give interactive controls clear semantic tags and class names (e.g.
  `button.leave`, `div.tile-grid`) so element selection and pinned feedback
  produce readable selectors.

## 4. Delivering the board

Call `opendesign/render` with `{ dataPath: "board.json", outPath: "board.html" }`
(or `{ data }`), then list the rendered file in your `artifacts`:

```json
{ "id": "design-board", "kind": "html", "title": "<board title>", "path": "board.html" }
```

Use `id: "design-board"` (or `board-<slug>` if the job produces multiple
distinct boards) so later turns revise the same deliverable in place.

## 5. Iterating rounds without losing history

When feedback arrives (from the board's **Ask Jamie** button or pasted in chat):
1. Read the existing `board.json` in your working directory.
2. **Append** a new entry to `pages` (e.g. `{ id: "round-2", name: "Round 2", notes: "...", artboards: [...] }`) — never overwrite or delete earlier pages, so the person can compare rounds in the page switcher.
3. Call `opendesign/render` again and return the same artifact `id`.

## 6. Retrieving earlier boards across sessions

To inspect or continue a board created in an earlier job:
1. Find the job with `job/list { q }` and inspect its files with `job/get`.
2. Read its `board.json` with `job/read`.
3. Copy it into your current job's directory, append your new round to `pages`,
   and render with `opendesign/render`. Say in `text` which job you built on.

## 7. Handing off a chosen variant

Once the person picks a direction from the board, hand the chosen variant's
HTML, rationale, and any pinned notes into a **Code Change** job (for an
existing repository) or an **App** build (for a strut app), citing the board's
job id and chosen variant name.
