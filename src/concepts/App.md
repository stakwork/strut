---
description: An APP — a front-end project over this server's workflows, built against a fixed kit and rendered by any MCP Apps host; how to lay one out, what it may call, live channels between its viewers (a multiplayer game), renaming one (its title), pinning one as a tab in a host, and the rules that keep it cheap and safe.
parent: Workflow Builder
---
An APP is interactive software the builder writes on top of this
server's own workflows (plans/apps.md): a directory of TSX, CSS and an `app.yaml`,
built against a FIXED kit into one self-contained HTML document, published
as a versioned object on this server and rendered in a sandboxed frame by
the strut server's own UI, by a portal, by Claude — any MCP Apps host. Its backend is the
registry, reached through ONE tool under the grants its manifest declares.
Workflows are its server functions, steps its API, runs its history.

## Layout

```
apps/<name>/
  app.yaml            # the manifest: title, description, icon (a lucide name), grants, data
  src/App.tsx         # the entry — its default export is the root component
  src/pages/*.tsx     # anything else the app is made of
  src/components/ui/  # optional: overrides of the kit's shadcn components (shadcn's own model)
  src/styles.css      # optional: @theme, @layer, custom utilities (Tailwind 4)
  public/             # the app's own files: images, fonts, models, sounds, data — by path (/x is public/x) or imported (all inlined at build)
  db/                 # SQL migrations (a later release; keep it empty for now)
```

`app/init { path: "apps/<name>" }` scaffolds this (a shadcn sidebar with
react-router, two pages, `app.yaml` with empty grants), in a folder of its
own: everything in the app's folder is part of each version, so the job's
directory itself is refused. Write the files with the editor
(`str_replace_based_edit_tool`), then `app/build { path }` — it returns
`{ ok, errors, warnings }`: fix every error and build again — then look at
it (below), then `app/publish { name, path }`: a new app is v1, the same name again is
the next version, which people open — unless a person has HELD the app at a
release. Then the new version is a DRAFT: the result says `live: false` and
which version is live, and a person makes it live, never you. `app/get { name }` shows a published app's
manifest, files, build and its latest CLIENT ERRORS (`errors`: what the
page's error boundary reported) — read them after a change the person says
broke. `app/checkout { name, path }` copies a version out to edit it.

**The name is permanent; the title is what people see.** The `name` you
publish under is the app itself: its versions, links, grants, releases and
tab all hang on it, and nothing renames it. What a person calls the app's
name is its `title` in `app.yaml`. Asked to rename an app, check it out,
change `title` (and `description`, if it says the old name) and publish
under the SAME name. Publishing under another name makes a second app
beside the first, never a rename.

**Look before you publish.** A build that passes can still draw nothing,
show an error, or call a step its grants refuse. `app/look { name, path }`
builds the DIRECTORY and opens it in the strut server's own host as you, without
publishing anything, waits for the page to draw and its first calls to
answer, and returns the screenshot (you see it), the page's text, and what
went wrong: `rendered: false` (it drew nothing), `hostError` (the host
could not show it), `errors` (console, page and request errors) and
`appErrors` (what its error boundary reported). Fix what it shows and look
again, from the directory; `app/publish` once the look shows what was asked
for. Every publish is a version people can open, or a draft waiting on a
person, so publish what is finished, not each attempt. `app/look { name,
version }` looks at a published version instead — a held app's draft by
its version. `viewport` looks at another size, a phone's `{ width: 390,
height: 844 }`; `wait` gives a slow page longer. A look runs the page as a
person opening it would: its reads and writes are real calls. An admin's
app opens only when an admin asked for the run, and there it only reads.

A look opens on the app's first page. To see another, open it the way a
person's link does: `input` is what the link carries (`{ view: "/runs" }`
in the starter template, or your own keys, such as `{ run: "12" }`; see
"Deep links"). `steps` then does what a person would, in order:
`{ do: "click", selector: "text=Agents" }`, `{ do: "fill", selector:
"input[placeholder=Filter]", value: "draft" }`, `{ do: "wait", text:
"3 agents" }` (click, fill, type, press, keydown, keyup, select, hover,
scroll, wait, debug). A step that fails comes back as `stopped`, with the
shot of where the page got to. A view no link reaches is one a person
cannot share either: give it a key in the link.

Keys go to the app: a key step puts focus in the app's frame first, so a
page listening on `window` hears them. `press` taps a key. To HOLD one,
as a game is played: `{ do: "keydown", key: "ArrowRight" }`, `{ do:
"wait", ms: 500 }`, `{ do: "keyup", key: "ArrowRight" }` — one key a
step (a second keydown holds a second key: run and jump), one keydown
event and no auto-repeat, so read the keys held each frame rather than
moving once per keydown event. A key still held when the list ends, or
when a step fails, is let go of.

**What the text cannot say, put on `window.__debug`.** A canvas, a game,
a chart draws pixels, and a look reads only text and a picture. So a page
whose state is not in its text sets `window.__debug` to a JSON value, or
to a function returning one when the state lives in refs and changes
every frame — `window.__debug = () => ({ x: pos.current.x, score })` —
and the look returns it as `debug`, read just after the shot. `{ do:
"debug" }` reads it at that point of the list, into `debugReads` (`{
step, value }`, step = its number in the list), so a debug step before
and after a held key shows what the key did. Keep it small and current:
a read is cut at 8,000 chars of JSON and given 2 s, and one that throws
comes back as an error, never a failed look. It is every app's
convention, not a game's: whatever a look should check and cannot read
off the page goes there.

## An app in a repo

A package opened here as a git repository (Packages → Repos) is worked on
in place: its installed items — `acme/moonlander/game`,
`acme/moonlander/score` — are the ones you edit, and a person's Commit
pushes the edits to the repo. To ADD a workflow, step or app to it, name
it under the package: `acme/moonlander/ghost`, never `ghost`. Inside a
package a bare name means the package's own item first, so a new bare
name is outside the package, and no commit carries it. The package's
items still call each other by their bare names.

The edit ends on this server. Save what you changed as its commit
message with `package/commit-message`, in the person's terms: their
Commit starts from it, and it covers every edit not yet committed, so
read the saved one first and keep what is still true. Say that the change
is here and not yet in the repository, and stop there. A commit is the person's to ask for:
`package/commit` when you hold it (they approve it on a card; it pushes
straight to the branch the repo follows, a pull request only when they
ask for one), else theirs from Packages → Repos. Never check the repository
out to change the app there and open a pull request of your own: this
server's copy would not have the change, and the next commit from here
would be cut from a tree without it.

## The manifest

```yaml
title: Benchmark
description: Runs of score-wf over time.
icon: bar-chart-3
screenshots:                   # what the package store shows (below), in order
  - { file: public/runs.png, caption: Every run of score-wf, newest first }
grants:
  workflows: [score-wf]        # the app's ROUTINES: run/* on these — list, read, launch, cancel
  steps: [graph/graph-get]     # cheap, deterministic steps it may call — never llm / agent / exec
  sqlite: false                # true: its own tables, sqlite/* (below: The app's tables)
  automations: []              # schedules (a later release)
data:
  graph:
    types: {}                  # node types it declares and may WRITE (below: Graph types)
  shared: false                # true: one set of data for everyone who has the app (below: Shared data)
  visitors: false              # true: a public page's visitors use its own tables too (below: Whose data is it?)
permissions: []                # motion, camera, geolocation, live-video: beyond every app's (below)
account: { corner: top-right, style: pill }   # where strut's account widget sits on a public page (below); optional
worker: acme/work              # the package whose worker steps its page calls (below: Worker apps); optional
tasks: {}                      # the kinds of work its page takes and answers (below: Worker apps); optional
```

The grants are the app's whole reach, checked by the strut server on every call in
every host: `run/*` only on `grants.workflows`, any other step only when
`grants.steps` names it (globs as `agentTools` takes them). What a
model-written manifest may NEVER grant: `llm`, `agent`, `exec` (a paid or
shell-shaped step — put it in a workflow and grant the workflow), a sealed
step or workflow (but see "The assistant" below). Granting a workflow
that does not exist is a build
error; a graph WRITE is refused on a type the manifest does not declare,
so an app can never rewrite a Concept.

A step of your own that saves something says `effect: "write"` in its
`defineStep`; without it, the people who use it are not counted as using the app.

Every app may use what a game needs: `element.requestFullscreen()` (and
`screen.orientation.lock()` on a phone, which needs fullscreen),
`element.requestPointerLock()` for mouse-look, the gamepad
(`navigator.getGamepads()`), and `navigator.wakeLock.request("screen")` to
keep the screen on — as well as the microphone and writing to the clipboard.
Fullscreen and pointer lock need a click or a tap first, like on any page:
call them from its handler.

`permissions` names what the page may use beyond that. The host grants only
the names listed, on that version's frame; without the name the browser
refuses the call (the promise rejects, or the event never fires):

| name | lets the page |
|---|---|
| `motion` | `devicemotion` / `deviceorientation` — tilt controls (no compass heading). Motion can be read to guess what a person types, so ask only when the app is steered by tilting. On iPhone, call `DeviceMotionEvent.requestPermission()` from a tap first |
| `camera` | a photo from strut's own camera: `useCamera().capture()` (see "The camera"). The frame's own `getUserMedia` is refused by Chrome — an app's frame has an opaque origin — so take photos through the hook |
| `geolocation` | where the person is, read by strut's own page: `useLocation().read()` (see "Location"). The frame's own `navigator.geolocation` is refused on an iPhone and in Safari — an app's frame has an opaque origin — so ask through the hook |
| `live-video` | a live video room shown in the page: `<LiveVideo url token />` (see "Live video"). The page may then connect to the hosts under `csp.resourceDomains`, so name the room's server there |

`fullscreen`, `pointer-lock`, `gamepad`, `wake-lock`, `microphone` and
`clipboard-write` are accepted too, so a manifest that lists them still
builds, and change nothing: every app has them. Any other name is a build
error naming these. There is no `vibrate`: browsers block `navigator.vibrate`
in a frame like an app's, and no permission turns it on — play a tap or a buzz
with `useHaptics()` instead (see "Haptics").

`screenshots` are images of the app, for the package store: a package's
app card on Browse shows the first as a square, and its package page shows
them all, one large with the rest in a strip under it, each with its
caption. Each is a file in the app's directory (`.png`, `.jpg`, `.webp` or
`.gif`, at most 2 MB, at most 8), written as a path or `{ file, caption }`;
a path that is not a file there is a build error. The app never loads
them, and they are not in its document. An app with none shows its
initials. Make them with `app/look { name, path, saveAs:
"screenshots/home.png" }`: the look's shot is also written into
the directory there (with `input`, `steps` and `viewport` to show the page
that matters), and nothing is saved when the page drew nothing or the look
stopped. Then list the file under `screenshots:`. A person sets them
too, in the app's Versions panel (Screenshots: take one, upload, caption,
reorder), which saves a new version; check out the newest version before
you edit, so theirs are kept.

## The kit: what an app imports

Every import resolves against the kit — never `node_modules`, never a URL:
React 19, Tailwind 4, shadcn/ui at `@/components/ui/<name>` and `cn` at
`@/lib/utils`, `lucide-react`, `recharts`, `d3`, `@xyflow/react`, `motion`
(`framer-motion` aliased), `react-router` (a memory router), `zustand`,
`@tanstack/react-query`, `@tanstack/react-table`, `@tanstack/react-virtual`,
`@dnd-kit/*`, `date-fns`, `lodash`, `zod`, `react-hook-form`, `papaparse`,
`mathjs`, `simple-statistics`, `fuse.js`, `react-markdown` + `remark-gfm`,
`sonner`, `cmdk`, `three` + `@react-three/fiber` + `@react-three/drei`,
three's addons by path (`three/addons/controls/OrbitControls.js`), Rapier
physics (`@react-three/rapier`, `@dimforge/rapier3d-compat`,
`@dimforge/rapier2d-compat`), `@react-three/postprocessing`,
`three-mesh-bvh`, `leaflet` + `react-leaflet` (a map: see "Maps"),
`@strut/kit/pdf` (a PDF's pages as pictures: see "Files a person brings"). An
import outside this set is a build error naming
the set — ask for a workflow instead. A `.css` import of a kit stylesheet
(`@xyflow/react/dist/style.css`, `leaflet/dist/leaflet.css`) is appended
raw. Each app keeps only what it uses: three icons are three icons, not the
library — import what you draw. A GAME — a canvas, 2D or 3D — has a page of
its own under this one, `Game`, and a starter: `app/init { path, template:
"game" }`.

**Files are the app's own.** A file in `public/` is the page's by path, as
on any static host: `fetch("/data/levels.json")` reads
`public/data/levels.json`, and `appFileUrl("/logo.svg")` (from
`@strut/kit`) is its URL for what does not fetch — `<img src>`,
`new Audio()`. Any file in the app's folder can also be imported, and
becomes a data URL — `import logo from "../public/logo.svg"`,
`<img src={logo}>`, `useGLTF(ship)`; `.md`, `.txt`, `.csv` and `.html`
import as their text, `.json` as its value. Both are inlined in the
document, and everything in `public/` ships whether the page reads it or
not, so keep there only what it reads. The page may `fetch` its own files
and a blob: URL it made, and nothing else: nothing is served beside the
document.

**The look is the server's.** A person sets a brand on the server (a color,
a corner radius, a font) and the host hands it to every page, so draw the
app's own look with the theme's tokens — `bg-background`, `bg-card`,
`bg-muted`, `text-foreground`, `text-muted-foreground`, `border`, `ring`,
`bg-primary` + `text-primary-foreground` (the brand's color and the text on
it), `text-brand` (the color as words, where it reads), `text-success`,
`text-warning`, `text-destructive`, `rounded-md` — which follow it, and so do
the host's camera and sign-in sheets over the app. A fixed color
(`bg-blue-500`) never changes: keep those for a category that has its own
color, such as one kind of step among several.

**To look different from the brand,** set the tokens in `src/styles.css`,
which is compiled after the kit's: `:root { --primary: #e11d48;
--primary-foreground: #fff; }` for every theme, `[data-theme="dark"] { … }`
for the dark one only. Anything not set still follows the brand.

**Installed kits** (`app/list` shows them): another app's `src/` imports by
name — `import { X } from "acme/ui"` resolves to the installed app
`acme/ui`'s `src/index.ts`, `"acme/ui@v3"` pins a version — and is compiled
into this app's bundle, running under THIS app's grants.

**`strut/views`** is strut's own: its components for a run, its log, a
transcript, a workflow's input, a graph node — import them rather than
drawing a run by hand:

```tsx
import { LaunchForm, RunList, RunTimeline, RunGraph } from "strut/views";
<LaunchForm workflow="score" />            // the input: block, deduped launch, last run
<RunList workflow="score" onSelect={(r) => setRunId(r.runId)} />
<RunTimeline workflow="score" runId={runId} />   // status, cost, a row per step (`tree split`: every level, each iteration)
<RunGraph workflow="score" runId={runId} live />  // the graph calls, replayable; a run screen's master view (below)
<AgentTrace workflow="score" runId={runId} live /> // the run's agents as a cascade
<WalkView workflow="score" runId={runId} live />   // a walk through the graph, hop by hop (`replay`: from its start)
```

`RunGraph` can be a run screen's one master view, with lenses beside it: a
lens passes `highlight` (the ref_ids it is about: the rest dims where it
is, nothing moves), and its panel answers a click through `onSelectNode`
and selects a node itself through `selected`; `details={false}` leaves the
node's page to that panel, and `calls={false}` starts the call list closed
behind a toggle, so the graph has the room. It opens zoomed so a stage's
lane is 62% of its height, at the run's start; the view fits what a lens
highlights; a button goes back to the whole run. A run that touched
thousands of nodes draws a few dozen a stage, the rest folded into "+N"
nodes a click opens, and a loop of many iterations as one box marked "×N"
that a click lays out side by side. Play pans across the lanes at one
steady speed, each call's nodes appearing just ahead of the view
(`play="timed"` keeps the run's own pace instead); a scrub or a step pans
to the call's lane; a drag stops the following, play or a step resumes it.
One button cycles the calls shown: all, the reads, the writes.

Other views can follow the graph's replay: `onReplay` hands on the
current call's time (epoch ms; null on the whole run) — give it to
`AgentTrace`'s `cursor` to light the rows the replay is on — and `clock`
(one per screen, `useMemo(createReplayClock, [])`) carries it frame by
frame while the graph plays, which `AgentTrace`'s `clock` takes to scroll
to each agent a little before the replay reaches it:

```tsx
const [at, setAt] = useState<number | null>(null);
const clock = useMemo(createReplayClock, []);
<RunGraph workflow="score" runId={runId} onReplay={setAt} clock={clock} />
<AgentTrace workflow="score" runId={runId} cursor={at} clock={clock} />
```

`WorkProducts` is what a run MADE for a person — memos, sheets, redlines,
timelines — as a shelf that fills while the run goes: every `artifacts`
entry a step declared in its output (a tool's included), the run's own
output winning by id. Each card says which step made it and how many
Concepts it draws on (`from`); a click opens it in the viewer its kind
reads in — a sheet or a table in SheetView, filling in while the run
writes it (a Google sheet needs `sheets/get-values` in `grants.steps`) —
and `renderers={{ <kind>: … }}` plugs your own in per kind. Show a
run's work this way rather than listing its files. The products' shape —
the kinds `sheet`, `table`, `timeline`, `docx`, `redline`, a `render` file a
page draws, `from` and `content.sources` for provenance — is
plans/work-products.md.

`AgentTrace` draws every agent the run started as a nested cascade: the
agents that ran together side by side, their tool calls in pills that open
into each call and the reasoning before it, the nodes a call read or wrote
(a click opens one, with `graph/graph-get-batched` granted), and sub-agents on
lanes of their own. Nodes
other than Concepts, two or more in a row, fold into one row a click opens
("collapse all" folds them again). Use it rather than folding a run's
events into agents yourself.

`SheetView` draws a spreadsheet work product in the page and fills it in
as a workflow writes it: a Google Sheet (`spreadsheet`, its id or URL, and
`range`; grant `sheets/get-values`), a CSV, TSV or JSON table a run wrote
(`path`, through `run/files`), or `rows` you hold. Give it the run that
writes it (`workflow`, `runId`) and it reads again while that run is in
flight, lighting what each read changed; `refresh` reads again on demand.
`sources` maps a cell (`C4`) or a row's key (its first column's text) to
the graph ref_ids it came from, and a corner mark on the cell opens them. A
page may not frame Google Sheets: draw the sheet with SheetView, whose
"Open in Google Sheets" asks the host to open it.

```tsx
<SheetView spreadsheet={sheetId} range="Matrix!A1:H40" workflow="nda-review" runId={runId}
  sources={{ "Non-solicit": [conceptRef], C4: [passageRef] }} />
```

`SpotCheck` answers "where did the run get this?" for one thing it made —
a sheet cell, a passage of a document, a graph node — off the run's own log
(`run/provenance`, on the run's workflow: nothing to grant past
`grants.workflows`): where the run first saw it, each time an agent wrote
it (its words before the write, the calls just before), each time it was
read back. A formula's cells, the numbers typed into it and the figures a
passage states are spot checks of their own, a click away. `SheetView` and
`DocumentView` take `onSpotCheck`: a selected cell gets a Spot check button
in the formula bar, selected text one under the selection; hand the subject
they give to SpotCheck. A node: `{ node: refId }`.

```tsx
const [subject, setSubject] = useState<ProvenanceSubject | null>(null);
<SheetView spreadsheet={sheetId} range="FACTS" workflow={wf} runId={runId} onSpotCheck={setSubject} />
{subject && <SpotCheck workflow={wf} runId={runId} subject={subject} onOpenStep={(path) => showInGraph(path)} />}
```

`WalkView` draws a walk through the graph as it plays out — a `graph/walk`
step's hops, or an agent reading a Concept tree with its own graph calls,
drawn the same way: the path as a trail (Law › Corporate / M&A › NDA › …),
each hop's other candidates behind "+N considered", the newest hop
pulsing. Live and replay are one view with RunGraph's controls above the
walk (a hop back, play/pause, a hop on, scrub, speed): joined in flight it
shows the hops so far and follows, Live returns to the newest; a finished
walk replays from the run's log at the pace it ran — `replay` opens it
playing from the start. Scrubbing never changes its height. A click on a
node opens it in a drawer over the walk; pass `onOpenNode` to open it your
own way instead. It sizes by its container, so it works in a half-width
panel: put it at the centre of a page that shows a person the harness at
work; `path` picks the walk when a run took several.

Also `RunStatus`, `Transcript` (an agent step's session through
`run/transcript` — `workflow`, `runId`, `path` — or `messages` you pass),
`ArtifactView` (a run's file through `run/files`), `DocumentView` (an HTML
page, markdown or text from `run/files`, with `terms` highlighted; HTML drawn
from its safe elements, never as HTML — `SafeHtml` for HTML you hold),
`RunHealth` (what failed, was retried, skipped or cut off, and the log's
numbers), `NodeCard`, `NodeSearch`, `NodeGraph`. They run on
YOUR grants: the run views need the workflow (and a child run's) in
`grants.workflows`; the graph views need `graph/graph-get-batched`,
`graph/graph-edges` (`RunGraph`'s edges and lineage, a call per thousand
nodes — without it, it reads them a node at a time, slowly),
`graph/graph-neighbors` (and `graph/graph-search` for `NodeSearch`) in
`grants.steps`. Its own page is a gallery of all of them. The pure folds
under them — `foldRunOverview`, `foldRunHealth`, `foldAgentTrace`,
`foldWorkProducts`, `findWalks` + `foldWalkTrail`, `transcriptToEntries`,
`projectWithLaunches`, `sanitizeHtml` — come from
`@strut/kit`, for a run drawn your own way.

**The hooks** come from `@strut/kit`, each naming a `run/*` step, over one
tool (`step_run`) the host relays to the strut server:

| Hook | What it does |
| --- | --- |
| `useRuns(workflow, { status?, automation?, job?, limit?, since?, live? })` | `run/list`: the runs, newest first; `live` refetches while any is in flight; `useRuns(null, { job })` a job's runs across workflows |
| `useRun(workflow, runId, { live? })` | `run/get`: the summary, its whole `input` and `output`, `artifacts` as links; `live` long-polls (`wait`) while in flight |
| `useRunEvents(workflow, runId, { live?, intervalMs? })` | `run/events`: the log, transcripts as links; `live` reads only what was appended, every `intervalMs` (2 s; pass 10 000 for a long run) until the run ends |
| `useWorkProducts(workflow, runId, { live?, intervalMs? })` → `{ products, events }` | the run's work products folded from `run/events`, appearing as steps declare them; what `WorkProducts` draws |
| `useTranscripts(workflow, runId, paths)` | `run/transcript` for several agents, one call at a time, each kept: a Map by path. Ask only for agents that ended |
| `useTranscript(workflow, runId, path, { full? })` | `run/transcript`: the agent session a `step.end`'s `transcript` link names (the page cannot follow the link); `full` a session turn's whole thread; `truncated` says what a 2 MB cap cut |
| `useRunFile(workflow, runId, path)`, `useRunFileUrl(workflow, runId, path)` → `{ url, file, pending, error }` | `run/files`: one file a run made (its job's folder when it ran under a job), as text or base64 — or, with `useRunFileUrl`, as a `blob:` URL for `<img>`, `<video>`, a model loader (`useGLTF(url)`) or `fetch(url)`, let go of when the component goes. One call's answer is capped at 5 MB of text: a binary file up to about 3.7 MB. `runFileBlob(file)` is the same outside a component |
| `useLaunch(workflow, { job? })` → `{ launch(input, params?, key?, files?), pending }` | `run/launch`: a MUTATION — a function to call on a click, never a query; `job` launches under one of the app's jobs, `files` go with the run |
| `useUpload(job)` → `{ upload(file), remove(path) }` | `job/upload` / `job/delete-upload`: a file into the app's job, its `path` back (see "Files a person brings") |
| `useJobFileUrl(job, path)` → `{ url, progress, file, pending, error }` | `job/file`: any file of one of the app's jobs, whatever its size, as a `blob:` URL — a recording a person uploaded in a `<video>`. Read in parts: `progress` is 0 to 1 while it comes, `url` null until all of it is here. `jobFileBlob(client, job, path)` is the same outside a component |
| `useCancel()` → `{ cancel(workflow, runId) }` | `run/cancel` |
| `useWorkflow(workflow)` | `run/workflow`: description, the `input:` block, params defaults — what a launch form renders |
| `useStep(type)` → `{ run(config, input) }` | any granted step, as a function |
| `useAppState(key, initial)` → `[value, set, { loaded }]` | what THIS viewer's page remembers across visits, like `useState`: a tab, a filter, a draft (`app/state`, always granted) |
| `useToolInput()` | what the model or a deep link opened the app with; a link's values are strings |
| `useAppLink()` → `link(input?)`, `appLink(name, input?)` | a deep link to this app (or another) opened with `input`: `openLink(link({ view: "/runs", run: id }))` shows it, and the host's address bar follows, so the person can share it |
| `useShareLink()` → `link(input?)` or undefined | the address a person can PASTE to open this app at `input` (the host's own page, e.g. `https://box/?input=…`) — for a Copy link button; undefined where the host has no address to give, so offer no Copy link there |
| `useApp()` | which app the page is: `{ name, version }`, or a job's app `{ job, path }` |
| `useHost()` → `{ theme, public, runnable, results, sendMessage(text), openLink(url) }` | the host: `sendMessage` reaches the builder chat ("change this app"), `openLink` opens a link to the strut server's UI in place; `public` is true when a visitor opened the page in the server's public view, `runnable` the workflows a visitor may start there and `results` what it reads of its own runs (see "The public view") |
| `useAssistant({ thread? })` → `{ messages, send(text, files?), pending, jobs }` | a chat of your own look with the person's ASSISTANT (`orchestrator`), as the viewer; its own thread is `JamieEmbed` — see "The assistant" |
| `useAccountWidget()` → `{ available, setPlacement({ corner?, collapsed? }) }` | on a public page, strut's own account widget (see "Signed-in visitors"): move it to another corner or collapse / expand it — e.g. a game collapses it during play and expands it in menus. It can never be hidden |
| `useCamera()` → `{ available, scanAvailable, capture({ facing?, maxSide?, title?, review?, frame? }), captureOrAction({ …, actions?, scan?, pile?, haptics?, autoShutter?, pileReview? }) }` | a photo the person takes in strut's camera sheet, as a JPEG `File` (null when they cancel), or with `scan` a barcode or QR code read off the live picture; needs `camera` in `permissions:` — see "The camera" |
| `<LiveVideo url token publish? facing? fit? placeholder? onStatus?>…</LiveVideo>`, `useLiveVideo()` → `{ available, canPublish }` | a live video room in a box the page lays out: subscribe-only by default (joined in the page; needs `live-video` in `permissions:` and the server under `csp.resourceDomains`), or `publish` to stream the device's camera from the host (`facing`: `"environment"` | `"user"`, needs both `camera` and `live-video` in `permissions:`) — see "Live video" |
| `useUploadQueue(scope, { onSaved? })` → `{ available, items, pendingCount, trouble, enqueue(…), remove(id), clear(), retry(id?), preview(id) }` | files that must arrive over a bad connection: kept on the person's device and sent by themselves, also after the app was closed — see "Files on a bad connection" |
| `useHaptics()` → `{ available, play(kind?) }` | a tap or a buzz on the person's phone, played by strut — every app has it; see "Haptics" |
| `useLocation()` → `{ available, read() }` | where the person is, asked for by strut's own page — list `geolocation` in `permissions:`; see "Location" |
| `useImages()` → `{ available, covers(url), load(url) }`, `useHostImage(url)` → `{ src, pending }`, `hostTileLayer(TileLayer, images)` | a picture from another site, loaded by strut's own page — name its host under `csp.resourceDomains`; a map's tiles go this way, see "Maps" |
| `useVisitor()` → `{ available, actor, signIn(), signOut() }` | on a public page, who is playing: a visitor may SIGN IN, and then the page's calls are theirs — their own `useAppState`, channels, rows (see "Signed-in visitors"). `signIn({ silent: true })` as the page loads signs in only when nobody has to say yes (in Peel, a page Peel already lets sign them in), drawing nothing; keep a Sign in button for the rest |
| `useWords({ en, es })`, `useLocale()`, `useFormats()` | the page's LANGUAGE: `useWords` hands back the screen's words in it — an object per language, the same keys in each, English when the page's language has none (strut speaks `en` and `es`; any other, `pt-BR` too, is English) — `useLocale()` the locale itself (`es-MX`: the link's `lang=`, else the browser's), `useFormats()` numbers, sats and times written its way (`number`, `sats(msat)`, `ago`, `until`, `day`). A page for people who may not read English (workers) writes every word through `useWords` |
| `useNames(actors)` → `{ data: { [actor]: name } }` | `people/names` (grant it): the names of the people behind actor ids, to SHOW — `data[actor] ?? <what you showed before>`, the actor stays the person; a visitor's page gets the visitor's own name alone |
| `useJobUpdates(job)` → `{ updates, latest(kind) }` | `job/updates` (grant it): what one of the app's jobs reports as it happens — shots, frames, holds, verdicts, status lines; `latest("status")` is its current line |
| `useGraphChanges(types)` → `{ rev, changes }` | `graph/changes` (grant it): the graph writes of those node types from now on, whoever made them; put `rev` in the dependencies of the reads that show those types, so they read again — never a poll |

**Deep links.** The page is opened with whatever its link carries
(`?app=<name>&input=…`), as `useToolInput()`. The starter template's router
goes to `view`; add keys of your own for anything else a view needs (a run
id, a filter) and read them there. A view a person would want to send
someone opens through `useAppLink()` + `openLink` rather than the router
alone. A link only opens a view: never launch a run from its input.

A step's output comes back whole; a refused call or a failed step throws a
`StrutError` with the reason. `useStrutClient().run(type, config, input)`
is the call under every hook.

## Routines: where the model runs

A paid or shell-shaped step is never called from the page — the grant is
refused — so anything slow, paid or shell-shaped is a WORKFLOW, launched on
a click and never on a render:

- `useLaunch(workflow)` with a `key` (`launch(input, undefined, "score")`):
  a double click, a re-mounted component, a retried request all land on
  the ONE run in flight under that key (`{ runId, existing: true }`).
- then `useRun(workflow, runId, { live: true })` to follow it, and
  `useRuns(workflow, { live: true })` for the list.
- A chat box inside an app is a workflow with an `agent` step on
  `session: "{{ input.session }}"`, one run per turn — or, when the chat
  should do what the person's assistant does (start jobs, follow them),
  the assistant itself (below).

## The public view

A person may put an app in the server's PUBLIC VIEW (the Public view
dialog, or an admin's yes to your `app/make-public`): anyone can then open
it with no account, and the store can frame it. There `useHost().public` is true, and the server refuses whatever the
page tries beyond reading — cancelling a run, saving state (`useAppState`
lasts the visit, until the visitor signs in: see "Signed-in visitors"),
uploads, writes — and beyond starting what a person made
RUNNABLE: `useHost().runnable` lists the workflows the app grants that a
visitor may start. A free one starts at once; a priced one is paid by the
visitor to the HOST, which shows the invoice over the page and only then
returns the launch — the page sees a launch that took a moment longer and
never handles money. So when `public` is true, keep the page as it is and
DISABLE the controls that would only fail — a Run button or launch form
for a workflow NOT in `runnable`, a cancel, an upload, an edit — with one
line beside them saying runs are started by the people who keep this
server. Never hide them: a visitor should see what the app does.
strut/views' `LaunchForm` already does this, and stays enabled for a
runnable workflow.

A visitor reads the runs of a runnable workflow that IT started (the host
names the visit), and only as far as `useHost().results[workflow]` says:
`"output"` (the default) — `useRun` (status, input, output) and
`run/files` of the files the output declares; `useRunEvents`,
`useWorkProducts`, a run timeline or graph and transcripts are refused —
or `"run"`, everything. So on a public page, show a visitor's own run
through `useRun` and its declared files unless `results` is `"run"`.
Everything else works as it does for anyone: the runs of a workflow whose
runs are public, the graph, the reads the person allowed, a tab or filter
kept for the visit. Do it in every app, in the
view or not yet: a person adds an app later, and it should already be
right. An app in the public view is held at a release, so a publish is
a draft until a person moves it: say so when you hand one over.

## Signed-in visitors

A public page's visitor is anonymous until they SIGN IN: the server's
public view names how (a box serving one app says it in `serve.yaml`:
`signIn: [key, lnurl, nostr, sphinx]`), and `useVisitor().available` is
then true. `signIn()` asks the HOST, which draws the sheet over the page
and signs the server's challenge with a key the visitor holds — this
browser's own key (one tap), a Lightning wallet by QR code, a Nostr
extension, or in Peel the person's Sphinx account (`sphinx`: one visitor
on every app, the wallet's own sheet the sign-in). Call it from a press:
a wallet asks for one. The
page never sees a key; it gets the visitor's `actor` (`p256:…`, `secp:…`),
the same on every visit from the same key, or undefined when they closed
the sheet. `signOut()` forgets them.

Signed in, a visitor is that actor here, and the page may do a little
more than read:
- `useAppState` keeps THEIR state across visits — a best score, a level,
  settings. Anonymous, it lasts the visit. Signing in reads the visitor's
  saved state anew and drops what was set before and not kept, so to keep
  a score won before signing in, set it again after (a functional set reads
  the saved value: `setBest((b) => Math.max(b, score))`).
- `useChannel` works: rooms, presence, moves, stamped with their actor.
- Graph writes on the types the app declares (`data.graph`) — a
  leaderboard row — each kept with the actor, so the row says who; and
  `graph/find` on those types reads every visitor's rows. A visitor's edit
  or delete reaches ANY row of a declared type, not only their own: for a
  leaderboard grant `graph/create-node` alone, and put who wrote a row in
  the row itself when the page shows it. Where people change what they
  made, use the app's own tables:
- `useSql` and `useSqlMutation`, where the app opens its tables to visitors
  (`data: { visitors: true }`): each person changes their own rows and
  nobody else's, as the SQL says ("Whose data is it?", below).
- `useLaunch` starts a granted workflow that spends nothing (no `agent`,
  no `llm`) as the visitor, who then reads back their own runs of it. One
  that spends starts only if it is runnable (priced, or free under a daily
  cap) — as for anyone.
- Never another app, the assistant, jobs or anything of the server's.

A step of your own that a visitor's page calls runs on what a visitor's
call carries: `ctx.services.http`, `secrets`, the graph, `runs` and
`people` — no `shell`, no files, no app tables (`appDb`; the page's own
`useSql` reaches them where the app opens them). Such a step works
for a member and fails for every visitor, each worker who signs in through
Peel included, and `app/build` warns naming it. So keep a list the page
shows in rows of a type the app declares (a worker's page: what the run
replied, see the `Worker Tasks` Concept), and put work on files, a shell or the app's
tables in a workflow the app grants and launches — not one launched on
every load: launches count against the visitor's daily budget.

Each visitor has a daily budget of writes and launches (the server's,
which `serve.yaml`'s `limits` changes), refused with a `visitor_limit:`
error past it: save on a change that matters (a level done, a new best),
never on every frame.

```tsx
import { useVisitor, useAppState } from "@strut/kit";
const { available, actor, signIn } = useVisitor();
const [best, setBest] = useAppState("best", 0);
// After a game: anonymous, offer to sign in to keep the score.
async function keep(score: number) {
  if (!actor && !(await signIn())) return;
  setBest((b) => Math.max(b, score));
}
{available && !actor && <Button onClick={() => void keep(score)}>Sign in to keep your score</Button>}
```

Write it so it works either way: an app is anonymous where the server
offers no sign-in (`available` false) — hide the sign-in button then, and
let the game play.

### The account widget

On a public page (a visitor's, never a member's), strut itself draws an
ACCOUNT WIDGET over the app, outside its frame: a small pill that opens a
panel with who is signed in (Sign in / Sign out, the same flow as
`useVisitor`), the credit held at this server, and — for a signed-in worker on
a worker app (`worker:`) that grants its package's `me` step — what they
earned: what is held and what can be withdrawn (Withdraw, which also needs
its `withdraw` step); a worker's panel shows credit only when they hold
some. Without those grants the worker part is not drawn. The app draws none of this and sees nothing of it.

Say where it sits by default in `app.yaml`:

```yaml
account:
  corner: bottom-left   # top-left | top-right (default) | bottom-left | bottom-right
  style: handle         # pill (default) | handle: starts collapsed, a dot | none: no widget
```

Anything else under `account:` is a build error. At run time the page may move
or collapse it with `useAccountWidget()` (offered only where the host says so:
`available`); `setPlacement({ corner?, collapsed? })` rejects an unknown corner.
The host applies at most one change per 500 ms and holds the latest of the
ones inside it, so call it on a state change, not every frame. A collapsed
widget is a small dot that stays on screen and opens on a click: a page can
collapse the widget, never hide or remove it. Keep the corner you pick clear of
the app's own controls; strut does not move the app out of the way.

`style: none` is the one way to have no widget: strut draws none over the app.
Declare it only for an app that draws its own account screen: a Sign out
(`useVisitor().signOut`) and, where workers earn, their balance and a Withdraw
(`useWorker`, `useWithdraw`). Without the widget those are the only ones on the
page. It is fixed for the version, so the page cannot switch it while it runs,
and the card that puts the app online tells the admin. strut's own sheets still
open over the app when it asks: sign-in, the camera, and where a withdrawal
goes.

### The camera

An app's frame gets no camera of its own: it is a sandboxed document with an
opaque origin, and Chrome refuses `getUserMedia` there whatever the frame's
`allow`. So strut draws the camera, as it draws the payment and sign-in
sheets: list `camera` in `permissions:`, then on a click

```tsx
const camera = useCamera();
const photo = await camera.capture({ title: "Fit the whole page in the frame" }); // File | null
if (photo) await launch({}, undefined, undefined, [photo]);
```

The person sees a full-screen viewfinder that says which app asks, takes the
shot, and chooses Retake or Use photo; the page gets that one JPEG (its
longest side `maxSide`, 1600 px by default, at most 4096) and never the
stream. By default (`frame: "full"`), the viewfinder shows the entire native
camera frame with `object-fit: contain` and saves that exact frame with zero
hidden margins (working for single pages and 2-page spreads alike); pass
`frame: "portrait"` for a 3:4 portrait viewfinder and matching crop with a
subtle page-framing guide.
`facing: "user"` asks for the front camera. Cancel answers null.
`available` is false where the host draws no camera (no `camera` in
`permissions:`, or an app hosted from another server). To send the photo
with a run, see `useLaunch`'s `files`; on a public page the workflow's
runnable entry must take files (`attachments: true`).

The page has no viewfinder of its own, so never draw one: a round shutter
button on a dark screen only opens strut's camera, and the person taps it,
sees no photo taken, and taps again. Name the button for what it does
("Scan pages", "Take a photo").

For many photos in a row (the pages of a book), ask with `review: false`:
the shutter hands each photo over at once, one tap a photo, with no Retake
or Use photo. Ask again as soon as one comes back, with the next title
(`"Page 13"`), and check or send the last one in the background: a page
that waits for its server before it asks again makes the person wait too.
Asked again within a second, the camera stays open between photos, and
each one flies as a small card to a pile beside the shutter, so the person
sees every page taken; the phone gives a light buzz at each where it can.
`pile: false` leaves out the pile and `haptics: false` the buzz (both on
by default). Pass `autoShutter: true` (or `{ paces?: number[], defaultSec?: number }`)
with `review: false` to add a top-bar hands-free timer (`Off / 2s / 3s / 4s`):
picking a pace arms the timer paused/ready so the person taps the shutter (`▶`)
to start the continuous countdown loop, and taps again to pause or resume.
Pass `pileReview: true` (with `review: false` and `pile`
enabled) to make the bottom-right pile tappable once a shot is taken: tapping
it pauses any running auto-shutter and opens a full-screen preview of the most
recent shot with **Keep** (returns to the viewfinder, leaving auto-shutter
paused) and **Delete** (pops that card off the pile and resolves
`captureOrAction` with `{ undoLast: true }` while keeping the camera open, so
the page can drop that last photo and step its counter back by one). Only the
single most recent shot can be deleted until another shot is taken.

#### Scanning a barcode or QR code

For the one step that reads a code (a book's ISBN on its back cover, a QR
code on a label), turn on SCAN MODE for that capture alone with `scan`:

```tsx
const camera = useCamera();
const r = await camera.captureOrAction({
  title: "The barcode on the back cover",
  scan: { formats: ["ean_13"] },            // or scan: true for QR codes and product barcodes
  actions: [{ id: "type", label: "Type it" }],
});
if (r && "code" in r) setIsbn(r.code.value);  // { format: "ean_13", value: "9780262033848" }
else if (r && "photo" in r) readItYourself(r.photo); // the person pressed the shutter instead
```

The viewfinder then shows a scanner's frame and a line saying what to point
at, reads the live picture as it comes, outlines the code where it is the
moment one reads (with one short vibration where the phone can play it), and answers `{ code: { format, value } }` with no shutter
press. The shutter stays, so a code that will not read can still be
photographed. `formats` is any of `qr_code`, `ean_13`, `ean_8`, `upc_a`,
`upc_e`, `code_128`, `code_39`, `itf`, `data_matrix`, `pdf417`; `scan: true`
reads `qr_code`, `ean_13`, `ean_8`, `upc_a` and `upc_e`. Name only what the
step expects: fewer formats read faster and catch nothing by mistake. Every
other capture leaves `scan` out and is the plain camera. It reads with the
browser's own barcode reader where there is one, and with strut's own
elsewhere (an iPhone), so it works in every browser strut's camera does.

`scanAvailable` is false on an older strut whose camera does not read
codes: there the same call takes a photo, so keep reading the photo when no
`code` comes back.

### Live video

An app's page connects nowhere of its own, except that an app listing
`live-video` in `permissions:` may connect to the hosts it names under
`csp.resourceDomains` — so it can join a live video room on one of them.
Have the app's workflow hand the page the server's URL and a token for the
room, and draw a `<LiveVideo />`:

```yaml
permissions: [live-video]
csp:
  resourceDomains: ["https://rooms.example.com"]  # the room server; covers wss://rooms.example.com
```

```tsx
const watch = useStep("my-app/room-token");             // a step the app grants: { url, token }
const [room, setRoom] = useState<{ url: string; token: string } | null>(null);
useEffect(() => { watch.run({ site }).then(setRoom); }, [site]);

room && <LiveVideo
  url={room.url}                                        // wss://… — the room's server
  token={room.token}                                    // subscribe-only, short-lived
  fit="cover"                                           // or "contain"
  className="w-full aspect-video rounded-lg"
  placeholder={<span>Connecting…</span>}
  onStatus={(s) => setLive(s.hasVideo)}                 // { state, hasVideo, width?, height?, error? }
>
  <span className="absolute left-2 top-2 text-xs">Mower 3</span>  {/* drawn over the video */}
</LiveVideo>
```

The page joins the room itself (LiveKit is the protocol) and shows the
first video anyone publishes, in a box you lay out like any other: what you
put inside `<LiveVideo>` is drawn over the video. `onStatus` hears
`connecting`, `connected`, `reconnecting`, `disconnected` or `error` (with
why), whether a video is showing and its size. Video only: the room's audio
is not played. A new `token` (or `url`) joins again; taking the component
away leaves the room.

Mint the token in the app's own step or workflow, never in the page, and
give it only the right to watch that room, for minutes. There is no default
server: the URL always comes with the token, and is a `wss://` URL under a
host in `csp.resourceDomains` — the page can reach no other, and the build
refuses `live-video` with none declared.

`available` is false where the page cannot join a room (no `live-video` in
`permissions:`, an app hosted from another server, a browser without
WebRTC); the box then shows its placeholder. A server not declared is an
`error` status naming `csp.resourceDomains`.

To publish the device's camera to a room (an app running in Peel on iPhone or
on the web), pass `publish` and optionally `facing` (`"environment"`, the
default rear camera, or `"user"`, the front camera), and declare BOTH
`camera` and `live-video` in `permissions:`:

```yaml
permissions: [camera, live-video]
csp:
  resourceDomains: ["https://rooms.example.com"]
```

```tsx
const { canPublish } = useLiveVideo();
room && canPublish && <LiveVideo
  url={room.url}
  token={room.token}                                    // minted with publish permission
  publish
  facing={facing}                                       // "environment" (default) | "user"; switches live
  fit="cover"
  className="w-full aspect-video rounded-lg"
  placeholder={<span>Starting camera…</span>}
  onStatus={(s) => setStatus(s)}
/>
```

Because an app's sandboxed iframe cannot call `getUserMedia`, the host
captures the local camera, publishes the video track to LiveKit (single layer,
no simulcast, mobile bitrate/fps), and draws the local camera preview lined up
with the `<LiveVideo>` box. Changing `facing` switches the camera track in
place without reconnecting the room; unmounting stops the camera and leaves
the room. Video only: no audio is captured or published.

### Haptics

An app's frame cannot tap or buzz the phone either: browsers block
`navigator.vibrate` in a frame like an app's, and an iPhone's browser has no
vibration at all. So strut plays it, for every app, with no permission to
list:

```tsx
const haptics = useHaptics();
<Button onClick={() => { haptics.play("selection"); pick(card); }}>…</Button>
// a win, a wrong answer, a message for this person:
haptics.play("success"); haptics.play("error"); haptics.play("buzz");
```

`kind` is `selection` (the tick of a picker), `light`, `medium` (the default)
or `heavy` (a tap), `success`, `warning` or `error` (an outcome), or `buzz`
(the long vibration a phone makes for a call). `play` answers true when it
played and never throws but for a kind it does not know, so call it without
`await` and never wait on it. `available` is true in Peel and in a phone's
browser that vibrates (Chrome on Android, which may wait for the person's
first tap on the page); elsewhere — a computer, Safari — `play` does nothing
and answers false, so a tap is extra and never the only sign that something
happened.

Two plays closer than 50 ms are one, a buzz plays at most once a second, and
nothing plays while the page is not on screen. Keep them for moments that
matter (a hit, a match, a turn that is the person's): a tap on every frame of
a game or every keystroke is noise.

### Location

An app's frame cannot count on asking where the person is: an iPhone's
browsers and Safari refuse `navigator.geolocation` to a frame like an app's,
whatever the person's settings say. So strut's own page asks, for an app that
lists `geolocation` in `permissions:`:

```tsx
const location = useLocation();
const r = await location.read();
if (r.ok) save({ lat: r.lat, lng: r.lng, accuracy: r.accuracy });
```

`read` answers `{ ok: true, lat, lng, accuracy? }` (degrees, and how close the
fix is in metres) or `{ ok: false, why }`: `denied` when the person or their
browser said no, `unavailable` when the device found no position. It never
throws. The browser asks the person the first time, naming the site, not the
app, so ask when the page needs it and say why on the page. Read again for a
fresh position; a person who said no is not asked twice by a page that keeps
calling, so offer one button to try again and work without a position when
there is none.

### Maps

A map is `leaflet` + `react-leaflet` with picture tiles from a map service.
Name the service's host in the manifest, and have strut's own page load the
tiles:

```yaml
csp:
  resourceDomains: ["https://tile.openstreetmap.org"]
```

```tsx
import { TileLayer as LeafletTileLayer } from "leaflet";
import { MapContainer, CircleMarker, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { hostTileLayer, useImages } from "@strut/kit";

const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

function Tiles() {
  const map = useMap();
  const images = useImages();
  useEffect(() => {
    const layer = new (hostTileLayer(LeafletTileLayer, images))(TILES, { maxZoom: 19 });
    layer.addTo(map);
    return () => void layer.remove();
  }, [map]);
  return null;
}
```

Why not react-leaflet's own `<TileLayer>`: an app's frame sends no Referer
with its requests, and OpenStreetMap's tile server refuses a request without
one. Every tile then comes back as a picture that says "Access blocked", and
the page cannot tell, because the refusal is itself a picture. Strut's own
page has a real address, so a tile it loads is served. `hostTileLayer` does
that for each tile and falls back to the page's own request where the host
loads none.

- Give the map's box a height, and show the service's credit on the map
  (`© OpenStreetMap contributors`); turn Leaflet's own off with
  `attributionControl={false}` and draw the line yourself, as plain text.
- Draw pins as `CircleMarker`: Leaflet's default marker is two image files a
  bundle does not carry.
- `images.covers(aTileUrl)` is false on a host that loads no pictures for the
  page (an older strut, a URL outside `csp.resourceDomains`). Draw the pins
  without tiles there rather than a map that may come back blocked.
- OpenStreetMap's own server is for light use and may refuse a busy page. A
  public map with real traffic takes a paid tile service whose key goes in
  the tile URL; the same code, another URL and host.
- Picture tiles only. A vector map (MapLibre, Mapbox GL) fetches its data,
  and a page fetches nothing. Looking up an address is a workflow's work.

One picture from another site, outside a map, is `useHostImage(url)`: give
its `src` to the `<img>`.

## Worker apps

A WORKER APP is the page people answer a workflow's `human` steps in. The
work is an installed package's, the one that answers the `human` step on
this server, and a worker app names it: `worker: <publisher>/<name>` in
`app.yaml`. Its page then calls that package's worker steps (the kit's
worker hooks do: `useTask`, `useWorker`, `useKept`, …), and the app grants
them by their full names (`<publisher>/<name>/next`, `…/submit`, …). How to
build one, and what the person decides first, is on the `Worker Tasks`
Concept under `Workflow Builder`, where this server has one. Where it has
none, no package answers the `human` step and a worker app has nothing to
call: say so.

A worker app declares the kinds of work its page answers under `tasks:`, by
name, with the fields that follow from its code: `title`, `intro`,
`answer` (the shape its page sends), `attachments`, `pick`,
`leaseSeconds`, `withinHours`. They go to its package at every publish, so
the app carries them wherever its package is installed. The package says
which fields it takes beyond those and what a new one starts as, and its
refusal is the publish's error: read it, fix the declaration and publish
again. Whether one is on, who takes it and what it pays are the server's
admin's, in that package's admin page: say so when the publish makes one.

Work a person does over hours or days and comes back to (a document scanned
a page at a time, a long form) is ONE task of a kind of work that keeps
what is saved as it goes, never a task a page or a ledger of your own. How
a kind of work is made so is its package's (its page says). Build the page
on `useKept(type)`. `start()` makes the task, `save(lease, { add, remove,
answer })` keeps each file and the answer on the server as they go, with no
time limit and any number of tasks at once, `useKeptTask(lease)` reads one
back with every file, and `submit(lease)` hands it in once: the workflow's
`human` step then returns the answer and every file in order
(`attachments`). Work that is sent back comes with why, and the page starts
the fix with `start({ from: item.lease })`. A rejection may also mark pages
(`item.review.marks`): the fix's files then carry `mark: { do: "replace" |
"remove" | "add", why? }` until each is done, so the page takes the worker
to each marked page in turn. Replacing or removing a page ends its mark;
send `done: [path]` with the page added after one marked `add`.

A run anyone may start (a public run) cannot ask a person: a workflow that
reaches a `human` step is refused in the public view.

## The assistant

An app whose chat should be the person's ASSISTANT — the one that starts
jobs, builds and answers in their host's chat — grants the `orchestrator`
workflow and shows the assistant's own thread, `JamieEmbed`: its replies,
its jobs as they run, what they made, its composer and its past chats. Do
not draw a chat of your own unless the person asked for one that looks or
works differently (`useAssistant()`, below).

```tsx
import { JamieEmbed } from "strut/jamie";

<JamieEmbed layout="right-drawer" place={service.name} context={`The open alert is ${alert.id}.`} />
```

```yaml
grants:
  workflows: [orchestrator, job, builder, prd-choice-points]   # all but the first: its jobs and their cards
  steps: [conversation/get, conversation/list, llm/models, acp/agents, acp/models,
    graph/find, graph/graph-get-batched, graph/graph-neighbors, job/get, job/plan,
    job/updates, app/claims, journeys/claims, proposal/get, people/names,
    sheets/get-values, git/pull-request-status, knowledge/test-result]
```

- `layout`: `full` fills its container; `left-sidebar` folds to a message
  bar and `right-drawer` to a button (`trigger="none"`: your app opens it).
- `place` is where the person is, a chip they see; `context` is what else
  the assistant should know, in plain words, never shown.
- `session` is an id of yours when a chat belongs to something ("card-12");
  left out, the person moves between their chats in this app themselves.
- `onTurnSettled` says a turn ended: read again what it may have changed.
- For your own buttons, wrap the app in `<JamieProvider>` and call
  `useJamie()`: `ask("Look into this alert", { fresh: true })`, `setOpen`.
- It wears your colours: set the kit's tokens on `:root` (or the `dark`
  class on `<html>`), not on a wrapper, so its menus follow.

A decision that is the person's alone (a secret, a merge) shows **Open in
Jamie** there: a page never makes it.

`orchestrator` is sealed: only a PERSON grants it to an app, once. Your
publish is refused until they have; then say in your reply that the app
needs the assistant granted (the assistant asks the person, who approves a
card), and publish again when the build is continued. Every version after
keeps the grant, and nobody who opens the app is asked anything.

For a chat of your own look, `useAssistant({ thread })` sends a message per
`send` (one run per turn)
and reads the turns back as `messages` (the viewer's text, the reply's
`text`, `artifacts` and `ask`, `pending` while it runs). The thread is the
viewer's own in this app — the strut server keeps it apart from their conversation in
their host and from every other viewer's — and remembers across visits by
its name. `jobs` are the jobs the latest turn started or continued
(`{ job, runId, workflow? }`): follow one with
`useRun(workflow ?? "job", runId, { live: true })`, its output's
`artifacts` the deliverables. The assistant cannot make changes that need
the person's approval (graph writes) from inside an app: it does those in
the person's own chat.

Reads (`useRuns`, `useRun`, `useRunEvents`, `useTranscript`, `useTranscripts`, `useRunFile`, `useWorkflow`) are free and may
refetch on their own. A tool call (`useStep` on a cheap step) is fine on a
render. A launch is a click. Nothing in the kit launches on mount or on a
poll, and `step_run` refuses `llm`, `agent` and `exec` whatever the manifest
says — the workflow is the unit of spend, logged, billed to the viewer,
cancelable, verified.

## Files a person brings

A page can open no connection, so a file reaches the strut server through the same
tool, as base64 (a third larger; one over 10 MB the kit sends in parts first;
at most 200 MB a file, 5 MB an image). Hand the browser's
`File` objects to a hook — a plain `<input type="file">` or a drop zone —
and never read them yourself.

- **For one run:** `launch(input, undefined, undefined, files)`. The files
  are the run's attachments, saved under its artifacts as
  `attachments/<name>` and put on each `agent` step's prompt. Upload, run
  once, done.
- **For many runs, or a conversation about them:** a JOB of the app's.
  `useUpload("library").upload(file)` saves the file at `uploads/<name>` in
  the job and returns its `path`. `library` is the app's own — the strut
  server keeps `app/<name>/library`, so a job per case, project or person is just
  another id. Launch with the same job, `useLaunch("ask", { job: "library" })`,
  and pass the `path` in `input`: the workflow finds the file at that path
  in the folder `job/dir` returns, and an agent on `session: "{{ $job }}"`
  remembers the conversation about it.
- A workflow that only READS the uploads takes `job/dir { hold: false }`,
  so several people asking at once all run. One that writes into the folder
  holds it, one run at a time (`job_busy:`).
- To show an upload again — a video, a sound, a picture — use
  `useJobFileUrl("library", path)`, with `progress` as a bar while it
  loads. It holds the whole file, so load the recording someone opened, not
  every one in a list. `job/read` is for text and pictures an agent reads,
  and refuses a video.
- Grant `job/upload`, `job/delete-upload`, `job/file` and `job/get` (its
  `files` is what the job holds) in `grants.steps`.

**Files on a bad connection** (photos taken in the field, on a phone): with
`useUpload` a lost signal fails the upload, and closing the app loses it.
`useUploadQueue(scope, { onSaved })` keeps each file on the person's device
until it is saved, sends them in order, and goes on by itself when the
signal is back or the app is opened again:

```tsx
import { UPLOAD_REF, useUploadQueue } from "@strut/kit";

const queue = useUploadQueue("library", { onSaved: () => files.refetch() });
await queue.enqueue({ file, commitStep: "job/upload", commitConfig: { job: "library", ...UPLOAD_REF } });
```

- `scope` groups what a screen shows: a job, a task. `commitStep` is the
  step that saves the file, granted like any other; `UPLOAD_REF` stands
  where it takes `{ name, mediaType, upload }`, at the root or in a list
  (`files: [UPLOAD_REF]`).
- **The step may run twice** for one file, when the signal drops before its
  answer arrives. `job/upload` then keeps a second copy (`photo-2.jpg`); a
  step of your own should find the file it already has and change nothing.
- Show `items` beside what is saved, each with `preview(id)`. `retrying`
  waits for a connection: say so, there is nothing to do. `failed` was
  refused by the server, `error` says why, and it stays until the person
  taps Retry or removes it; the files after it go on.
- Where `available` is false, or `enqueue` fails (the device is full), save
  the file directly.

**A PDF as its pages** (a document scanned on someone else's machine, sent
on like photos): `import { openPdf, isPdf } from "@strut/kit/pdf"`. Let the
picker take PDFs (`accept="image/*,application/pdf"`), and for a file where
`isPdf(file)`, `const pdf = await openPdf(file)` gives `pdf.count` and
`pdf.page(n)`, page `n` (from 1) as a JPEG `File` with its long side
`maxSide` (1600 px by default), named after the PDF (`thesis-p007.jpg`);
`pdf.close()` when done. The page is drawn in the person's browser, a
fraction of a second each, so show (or check) page 1 first, then send the
rest one at a time as they come, with a count, so the person sees them
arrive and need not wait for the whole PDF. A locked PDF throws an error
whose `name` is `"PasswordException"`, and a file that is not one
`"InvalidPDFException"`: say which. Only an app that imports it carries
it: about 2 MB of the document.

## Payments: the viewer's wallet

An app can pay from the Lightning wallet of the PERSON viewing it — a tip,
a purchase, sats streamed while something plays — when its host has a
wallet to offer: Peel does, with the person's Sphinx sats. The app never
holds a key or sees a balance. It asks the host, which shows the person
what the app asked for and counts what it spends. Ask in `app.yaml`:

```yaml
wallet:
  request_methods: [pay_keysend, lookup_payment]     # what the app cannot work without
  optional_request_methods: [pay_invoice]            # what the person may leave out
  notification_types: [payment_sent, payment_failed]
  max_amount: 100000                                 # msat per period, fees included (100 sats)
  renewal_period: daily                              # never | daily | weekly | monthly | yearly
```

The methods: `pay_keysend`, `pay_invoice`, `make_invoice`, `lookup_payment`,
`lookup_invoice`, `get_budget`, and, where a wallet has them, `get_balance`,
`list_transactions` and `pay_lightning_address`. Peel has no
`pay_lightning_address`. Put a method only some wallets have in
`optional_request_methods`: a REQUIRED method the wallet lacks fails the
connect (`NOT_IMPLEMENTED`). Ask for what the app uses,
with a limit that fits it: the person sees both and may lower the limit.
Inside the limit the app pays without asking. Over it, the person approves
each payment.

```tsx
import { useWallet, useTransaction, satsToMsat, type Payment } from "@strut/kit";
const wallet = useWallet();
const [payment, setPayment] = useState<Payment>();
const tx = useTransaction(payment);                 // follows it: state, preimage, failureReason
if (!wallet.available) return <p>Tipping needs a wallet: open this app in Peel.</p>;
<Button onClick={async () => setPayment(await wallet.payKeysend({ pubkey: author, amount: satsToMsat(21) }))}>
  Tip 21 sats
</Button>
```

- **Amounts are msat**: sats × 1000 (`satsToMsat`, `msatToSats`).
- **Pay from a click.** The first call asks the person to connect, and a
  payment over the limit asks them to approve. The host opens those sheets
  only right after the person clicked or tapped in the page, so a pay from
  a timer or on mount is refused (`RESTRICTED`). `useWallet` connects by
  itself on the first call that needs it.
- **Pending is not failed.** A keysend to a Sphinx address
  (`<pubkey>_<lsp_pubkey>_<scid>`, given as `pubkey`) waits at the payee's
  LSP until they come online: minutes, or days. Show it as sent and on its
  way, and never offer to pay again. `useTransaction` moves it to
  `settled` or `failed` (a failed payment is refunded). A settled payment may
  come with no preimage; only a page that needs PROOF checks one
  (`verifyPreimage`).
- **A refusal is a `WalletError` with a `code`**:
  - `USER_REJECTED`: the person said no. Stop, and do not ask again on your
    own.
  - `QUOTA_EXCEEDED`: over the limit, and the person chose to refuse those.
  - `INSUFFICIENT_BALANCE`, `PAYMENT_FAILED`: as they say.
  - `NOT_IMPLEMENTED`: this wallet does not do that.

  Say each one in a line on the page.
- **Data with a keysend** goes in `tlv_records` (types 65536 and up, hex
  values). Peel sends only Sphinx's own record, 13377331, whose value is
  base64 text; leave it out unless the payee reads it.
- **`window.webln`** is there too, for a library that expects WebLN.
- **Where it works:** in a host that carries a wallet, which today is Peel.
  A public app's page works too: a visitor in Peel tips or buys from their
  own wallet, and the connection is kept per server whose app it is.
  On the iPhone the org's apps share one connection. Elsewhere — a browser,
  another host, the strut server's own UI — `available` is false: the app still loads, shows
  its prices, and says that paying needs Peel. Never hide the button or the
  price.
- **No money flows to the app's owner yet**: `make_invoice` makes an invoice
  that pays the VIEWER.

## Live between the people on an app: channels

What is happening NOW between the people with the app open — a move, a
cursor, who is here, a lobby filling up, a chat line — goes over a CHANNEL,
never the graph and never a poll. The page's host holds the socket; the page
uses one hook, with no grant:

```tsx
import { useChannel, newChannel, appLink } from "@strut/kit";
const lobby = useChannel("lobby");
lobby.members                                  // who has it open, as the strut server sees their sockets
lobby.send({ x, y }, { key: "cursor" });        // a STATE: replaces this page's last "cursor"
lobby.send({ text: "gg" });                    // an EVENT
lobby.states; lobby.events;                     // every sender's current states; the recent events
useChannel(game, { onMessage: (m) => draw(m) }) // per message, no re-render: a game loop
```

Every message carries the strut server's stamp of who sent it
(`from.actor`, `from.client` — `m.from.client === lobby.client` is this
page's own), never what the page wrote. A channel is lossy and unrecorded:
the last 256 messages, gone on a restart. What must last — a score, a
result, the board at the end — goes through a workflow or the graph. A
host that carries no channels (some MCP Apps hosts) gives
`available: false`: say so on the page rather than failing quietly.

- **A public room** is a fixed name (`lobby`). **A private game** is
  `newChannel()` — unguessable — and `appLink(app, { channel })` is the
  invite; read it back with `useToolInput()`.
- **The rules run in code no player controls.** A page can lie about a
  move; a REFEREE cannot: a custom step the app grants (`game/move`) that
  checks the move and sends the result with `channel/send` (`key: "board"`)
  is stamped as `game/move`, whoever called it, and no page can replace its
  states. A workflow the app launches sends as the workflow — the place to
  record the winner and announce it. An AI player is a workflow whose
  agent has `channel/*` among its tools.
- **Rooms the app authorizes itself.** Anyone who can open the app may join
  a channel whose name they know. To decide who gets in, grant a
  GATEKEEPER step: it checks its own rules (a roster in the graph, an
  invite) as the viewer (`ctx.actor`) and returns `channel/derive { scope:
  "<game>:<epoch>" }` — a name only the app's code can work out, stored
  nowhere. Move the epoch to shut someone out. Pages drop messages whose
  `from.actor` is not on the roster.
- **Devices that are not pages** (a robot, a sensor, a kiosk) join one
  channel on a socket of their own: a gatekeeper step or workflow mints
  `channel/device-token { channel, device }` and hands the token to the
  device, which opens `GET /channels/device?token=…`. Its messages are
  stamped `from: { device }`; the socket closes when the token ends.
  `channel/revoke { channel }` or `{ device }` puts sockets out at once;
  a revoked device's older tokens stop working, so it needs a new one.
- A page never calls `channel/send`, `channel/read`, `channel/derive`,
  `channel/device-token` or `channel/revoke`
  itself — they are refused from a page; they are for the app's own steps
  and workflows.

## Where data lives

| Data | Where | Why |
| --- | --- | --- |
| What workflows did, one row per execution: scores, polls, extractions | Runs | Already there: `useRuns` and outputs |
| Entities and relations others should see too: customers, facts, people | The graph (`graph/*`, declared types) | Agents find them, workflows write them, another app reads them |
| The app's own tables: line items, a big import, settings | The app's SQLite (`useSql`, `sqlite/*`) | Real queries over many rows: filters, joins, sums, group by |
| Files a person uploads: photos, PDFs, a CSV to work from | A job of the app's (`useUpload`) | Every run under the job reads them; an agent's thread on it remembers them |
| What one viewer's page remembers: a tab, a filter, a draft | `useAppState` | Kept by the strut server per app and viewer, on every host and device; 256 KB a viewer |
| What is happening now between the people on it: moves, cursors, who is here | A channel (`useChannel`) | Live, stamped by the strut server, never kept |

A page has no browser storage: it is framed with an opaque origin, so
`localStorage` and `sessionStorage` last only the page's life (the kit
swaps in an in-memory one, so a library that persists does not break) and
IndexedDB and cookies are not there. Never write `localStorage` for
anything that should outlive the page: use `useAppState`.

"If an agent should ever find it, it goes in the graph."

## The app's tables

An app that keeps rows of its own has a SQLite database of its own: one
file, shared by every version of the app.

- **Grant it**: `grants: { sqlite: true }`.
- **Make the tables with migrations**: `db/001-init.sql`, `db/002-….sql`.
  The strut server applies them at publish, in name order, each ONCE, each
  in one transaction; a failing one fails the publish and nothing goes
  live. `app/build` tries them first on an empty database and names the
  one that fails. No `BEGIN` or `COMMIT` in a migration: it is one
  transaction already.
- **Migrations are additive.** One that ran never runs again, so editing it
  changes nothing: change the schema in a NEW file (`ALTER TABLE … ADD
  COLUMN`). Rolling the app back to an older version never rolls its
  schema back, so every version must work with the newest tables: add
  columns and tables, never drop or rename one a version still reads.
- **Read and write from the page**: `useSql(sql, params)` → `{ columns,
  rows, truncated }`, refetched after each write; `useSqlMutation()` →
  `exec(sql, params)`, and `batch([...])` for several statements in one
  transaction. One statement per call. Values go in `params` (`?` as a
  list, `:name` as an object), never spliced into the text; a blob is
  `{ base64 }`. At most 1000 rows unless you ask for more (`maxRows`, up to
  10000): page with `LIMIT … OFFSET`, or aggregate.
- **A workflow the app launches** reads and writes the same database with
  the `sqlite/*` steps, naming no app: it is the app's.
- **Visitors only where the app says so**: `data: { visitors: true }`. Without
  it a visitor's page (the public view, every worker) is refused `useSql`.
- Refused everywhere: `ATTACH`, `DETACH`, `VACUUM INTO`, `load_extension`
  and a `PRAGMA` that sets anything.

## Whose data is it?

Before you make a table, decide who may SEE a row and who may CHANGE it.
Most apps want: everyone sees it, only its owner changes it.

Strut fills in who is asking, and a page cannot fake it:

- `:actor` is their id, the same on every visit; NULL when nobody is signed in.
- `:admin` is 1 for an admin of this server, else 0.

Keep the owner on the row, and check it in every change:

```sql
CREATE TABLE posts (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE likes (post INTEGER NOT NULL, owner TEXT NOT NULL, PRIMARY KEY (post, owner));
```

```tsx
const { exec } = useSqlMutation();
await exec("INSERT INTO posts (owner, text) VALUES (:actor, :text)", { text });
await exec("UPDATE posts SET text = :text WHERE id = :id AND (owner = :actor OR :admin)", { id, text });
await exec("DELETE FROM posts WHERE id = :id AND (owner = :actor OR :admin)", { id });
await exec("INSERT INTO likes (post, owner) VALUES (:post, :actor) ON CONFLICT DO NOTHING", { post });

const posts = useSql("SELECT id, text, owner = :actor AS mine FROM posts ORDER BY id DESC"); // everyone's, and which are mine
const drafts = useSql("SELECT id, text FROM drafts WHERE owner = :actor");                   // mine alone
```

A change to a row that is not theirs does nothing: `changes` is 0.

- **Hiding a button protects nothing.** Whoever opens the app can run any
  SQL in its code, with any values: a moderator's delete too, so it checks
  `:admin`. The SQL is the lock, the button is only the handle.
- **Never decide who owns a row by something the page sends**: a key it made
  up, a name, an id in a param. Only `:actor`.
- **Select only what this person may see.** A column you do not draw still
  reaches their browser: name the columns, never `*`, on rows of other
  people.
- **A like, a vote or a score is one row per person**, never a number anyone
  can raise: count the rows. To save over their own, the owner is in the key:
  `INSERT INTO scores (owner, best) VALUES (:actor, :best) ON CONFLICT
  (owner) DO UPDATE SET best = max(best, excluded.best)`. Never `INSERT OR
  REPLACE`: it takes over the row with that key, whoever owns it.
- **Write every statement out whole.** The page runs only the SQL written in
  its published code, so one made while it runs is refused. Constants may be
  joined in (`SELECT ${COLUMNS} FROM posts`, an `ORDER BY` picked from a
  table of them); what a person chose goes in `params`. A list is one
  param: `WHERE id IN (SELECT value FROM json_each(:ids))`. Which column to
  set is one statement per column. `app/build` warns of SQL it sees made
  while the page runs.
- **Open it to visitors** with `data: { visitors: true }`, when the app is
  for people with no account here. Anyone then reads what its `SELECT`s
  give, and whoever signs in saves; call `signIn()` before the first save.
  Each `exec` or `batch` is one write of the visitor's day. `app/build` names
  every change that checks neither `:actor` nor `:admin`: fix it, or be sure
  that anyone at all may make it.
- **A workflow the app launches** gets `:actor` too (who launched it), but
  runs whatever SQL it holds: check the owner there as well.

Before you hand it over, use it as two people (a journey's `as:` switches
who is using it): one makes something, and the other must see what you
meant them to see and must not be able to change it.

## Shared data

```yaml
data:
  shared: true
```

One set of data, the same for everyone who has the app. Someone may
download the app from the strut server it is kept on and run it on their
own computer; with this line, the app there still reads and saves on that
server. Say it when the person wants everyone to see the same rows and
files. Without it, each copy of the app keeps its own.

- **What is shared**: the app's tables (`sqlite/*`) and the files of its
  jobs (`job/upload`, `job/delete-upload`, `job/list`, `job/get`,
  `job/read`, `job/file`). The page calls the same hooks either way.
- **What stays on the computer the app runs on**: its runs and the files
  they make, its models and secrets, and `useAppState`.
- **Give runs a job of their own.** A run works in its job's folder on that
  computer, while a page's `job/get` and uploads on the same job go to the
  server. So keep what everyone sees in one job (`library`), launch in
  another (`edit-<id>`), and follow the run with `useRun` and
  `useRunFile`. When it is done, save the result with
  `useUpload("library")`, or in the workflow with a `job/upload` step whose
  `job` is the whole id, `app/<app name>/library`: up to 10 MB in `data`, a
  larger file in parts with `app/upload` first, named by its `upload`.
- **A draft keeps its own tables and files**: `app/look { path }` starts
  with none, so trying a change never touches everyone's data.
- **A new table works once the change is committed** to the server the app
  came from. Until then the live app there has none, and the page's call
  says "no such table".
- With no connection to that server a call fails and says so. Show the
  error: nothing is saved in its place.
- Never open the tables' file in a custom step (`ctx.services.appDb`): it
  is refused where the data is kept elsewhere. Use the `sqlite/*` steps.
- **Its members are trusted with it**: other people's computers send their
  own runs' SQL to these tables, so a member is not held to the page's.

## Graph types

```yaml
data:
  graph:
    types:
      Customer: { name: string, phone: string?, search: [name] }
      Invoice: { number: string, amount: number, due: date, status: string, meta: json?, key: [number], find_by: [status, due] }
    edges:
      - [Invoice, BILLED_TO, Customer]
```

An attribute is `string`, `number`, `boolean`, `date` or `json`, with `?`
for optional. `key` lists the attributes that identify a node: the same key
values are the same node, so a second create returns the first (default
`[name]`, which every type has). `search` lists the ones the graph indexes
for words and meaning (default the key). `find_by` lists the ones a
`graph/find` filters by (its `where`): the graph keeps a quick way to each,
so the list stays fast as the type grows. Name every attribute your page's
or workflow's `where` uses; without it, each find reads every node of the
type. A `date` is an ISO string (`2026-11-01`) and compares as
text. A `json` attribute is JSON text: `JSON.stringify` it when you write,
`JSON.parse` it when you read.

`app/publish` registers the types and edges on this server's graph
before the version, add-only. Nothing is ever removed, so a rollback keeps
them. A type another app declared is the same type: declare it with the
same attribute types, the same key and every attribute it requires, and
your new optional attributes are added; the build names whatever conflicts.
The strut server's own types, `Concept`, `Claim`, `Check` and `Evidence` cannot be
declared. A graph registers types on Neo4j and on a LadybugDB file alike;
on a strut server with no graph, an app that declares any does not build,
so keep its data in runs there.

The page writes them with `graph/create-node`, `edit-node`,
`create-triplet` and `delete-node` (granted in `grants.steps`), and reads a
LIST with `graph/find`: `{ node_type: "Invoice", where: { status: "unpaid",
due: { lt: today } }, orderBy: "due" }`, with equality, `gt` / `gte` / `lt`
/ `lte`, `in` and `contains`, a `cursor` for the next page, and `count:
true` for the total. For words or meaning use `graph/graph-search`; for one
node, `graph/graph-get`.

## Loading related data: one call, not a loop

When a view needs a lot of RELATED data at once — a run graph with its
nodes, the edges between them and each node's ancestors — do the whole
analysis server-side in ONE purpose-built step or workflow (a single Cypher
query that returns everything, for example), grant it, and call it once.
Never assemble it in the page: a `graph/graph-neighbors` call per node,
`graph/graph-get-batched` in a loop, a lineage walked hop by hop. Every
call is a browser round trip through the host, and a few hundred of them
make the page slow. (The edges among nodes you hold, and their lineage,
are `graph/graph-edges`: one call per thousand nodes.) A cheap read is a step (`useStep`, fine on a render);
an analysis too slow for that is a workflow, launched on a click and
followed with `useRun`. The worked example is `openhealth/run-graph`: one
call runs three queries and returns the nodes, edges and ancestors that
used to take up to ~240 browser round trips. The `strut/views` graph
components read node by node, so they suit a small graph; a big one needs
a step like this.

The strut server counts every call a page makes, and `app/get` returns it as `usage`:
calls, failures and data by step type, and `warnings` — one call per item,
the same call polled too fast, too many calls, too much data, a call
failing in a loop — each on the version that caused it, with what to do
instead. The person sees them as a warning dot on the app. Read them when
an app is slow or the person asks about one; a fixed version starts clean.

When an app is slow or failing for the person you work for, read
`app/calls { name }` before you guess: what their open page did, in
whatever host they use. It shows each call with when it started, how long
the step took (`ms`), strut's time before it (`doorMs`), how it ended, and
the page's errors where they happened. A console they paste is not the
record: the MCP client's `GET /mcp` 405 there is expected and costs
nothing. Fast calls with a long gap between them mean the time went outside
strut (the host's relay, the document's load, the page's render).

## Journeys

Every app ships with JOURNEYS (plans/app-journeys.md): small YAML files in
`journeys/`, one per thing a person can do with it, which `app/journey`
plays in strut's own app host on a THROWAWAY copy of this strut — the
apps the journey opens, their workflows, test people, a fake camera and
wallet. Nothing live is touched. Write them with the app: at least its
main path and one way it can go wrong. Play them before publishing:
`app/journey { app, path, mode: free }` on the directory. `app/init`'s
templates start with `journeys/home.yaml`; `app/build` fails on a journey
that does not read, names a fixture that is not in `journeys/`, or opens
an app this server lacks, and warns when there are none. A person runs
them with the `journeys` workflow (the `Journey Tests` Concept under Job).
Each journey is a CLAIM about the app: its `claim` is recorded as one when
the app is published, and each play is evidence about the version it
played, so a new version's journeys read `stale` until they are run
again. Write the `claim` as what a person can do, in their words.

```yaml
# journeys/answer-a-task.yaml
claim: A worker takes a photo task, sends the photo with its answer and is paid
layer: app                    # app (this app alone) | e2e (apps and backends together)
as: worker                    # worker | new-worker | uninvited | reviewer | admin (+ journeys/personas.yaml)
viewport: phone               # phone 390×844 | small-phone 320×568 | desktop
seed:
  workflows: { label-photos: fixtures/label-photos.yaml }   # the copy's own, from fixtures
  task_types:                 # the kinds of work, handed to the package that answers `human`: by name (as this server has them), or written here in its words
    - { name: label-photo, app: acme/work/tasks, paySats: 50 }
  packages:                   # what a package the app is built on sets up, in its own words
    acme/notes: { names: [hello] }
  files: { book-scanning/books.db: fixtures/books.db }      # into the copy's data root
fakes:
  camera: [fixtures/label.jpg]  # or: deny
steps:
  - open: .                   # this app, whatever it is named; or another by name
  - tap: Label photo
  - shoot: 1
  - fill: { label: Product, value: oat milk }
  - tap: Send
  - expect: { text: ["Sent. Thank you!"] }
```

The verbs: `open` (an app, with its `input`); `tap`, `fill`, `press`,
`wait`, `scroll` (by visible words or `{ selector }`; `tap` takes `near`);
`back` (`app` or `host`, the host's Back after a hop); `shoot: n` (the
fake camera's next n photos); `as` (another persona; `worker@2` is a second
device); `reload`; `network` (`offline`, `slow`, `normal`); `expect`
(`app`, `text`, `no_text`, `selector`, `debug` — paths into
`window.__debug` — `no_errors`; it waits); `check` (a step or workflow run
on the copy, compared by dot path); `judge` (a model reads the screen
against a sentence; full mode only). Fixtures sit in `journeys/fixtures/`.

A WORKER APP's end-to-end journey (`layer: e2e`) covers the whole loop: a
worker takes a task and answers it, a reviewer (`as: reviewer`) reviews it,
the worker sees the reply, is paid (`check` a step of its package that
reads what was paid), and leaves and comes back (`back: host`, then
Continue).

An app built on a PACKAGE (its page calls the package's steps, or its work
is the package's: `worker:`) plays with that package installed on the copy,
as the server has it, on a graph of the copy's own. The package sets up
what the journey needs: `seed.packages` says what, in the package's own
words, and the package that answers the `human` step takes `task_types`
too — a worker app on the Stakwork package names its skills there, as
before. Its admin's screens are the package's own: a staff step opens the
package's admin app (`as: admin`).

A backend step that keeps data of its own (a database, a ledger, photos)
keeps it under the DATA ROOT — `ctx.dataRoot` in a step, `$STRUT_DATA_ROOT`
in an exec script — never at a fixed path: the server's data folder on a
live run, the copy's in a journey. A journey refuses to start, naming the
step and the path, when anything it reaches writes to a fixed folder.

## What the build refuses

An import outside the kit and the installed apps; a relative import that
leaves the directory; `http(s):` imports; `dangerouslySetInnerHTML`,
`eval`, `new Function`. A `fetch` of a URL written out (`fetch("/api/x")`,
`fetch("https://…")`), `XMLHttpRequest` or a `WebSocket` is a warning: the
page's CSP allows a connection to nothing (`connect-src data: blob:` — an
imported file, a blob the page made), so it fails at runtime — call a
granted step with `useStep`, launch a workflow with `useLaunch`, talk to
the app's other viewers with `useChannel`. The document's size over 6 MB is
a warning.

## Four shapes

- **Benchmark hill-climb**: `useRuns` over the scoring workflow, a
  `recharts` line of `output.score` over time, `useLaunch` behind a
  button, `useRun({ live })` on the newest run, a tab for its output.
- **Invoice tracker**: customers, visits and invoices as declared graph
  types written with `graph/*`, a table from `@tanstack/react-table`, a
  photo-reading workflow launched per invoice, the line items in its own
  tables (`useSql`; a later release adds schedules for reminders).
- **Fact library**: a URL goes to an ingest workflow whose agent writes
  `Fact` and `Source` nodes; the app searches them with
  `graph/graph-search` and shows a card per fact.
- **Virality tracker**: a polling workflow's runs are the series
  (`useRuns({ automation })`), a chart of each poll's output, and "why did
  this take off?" a one-step workflow around `llm`, launched by a button and
  never by the chart.

Describe the app's pages in `text` when you publish, and where your reply
carries `artifacts` (a job's), hand the app over by NAME and with the
VERSION `app/publish` returned — `{ id, kind: "app", title, app: "<name>",
version: "v4" }`, so a draft opens as the draft — so the person opens
it where they are: under Apps in the strut server's UI, where "Edit with the builder"
brings a request back here, and a message typed inside the app ("add a
column") arrives in this chat naming the app; or in a host's own frame.
An app lives on this server: never hand over an app directory as a
file.

When the person asks for the app as a TAB — "pin it", "put
it in the sidebar" — `app/pin { name }`: a host that lists this
server's apps (a portal's sidebar) shows it as a tab of its own, at its
live version, until `app/pin { name, pinned: false }`. Pinning also HOLDS
the app at the version it shows: from then on what you publish is a draft
until a person makes it live — say so when you pin. Never pin on your own.
