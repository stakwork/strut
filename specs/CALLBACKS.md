# Run callbacks

Get a workflow run's result pushed to your endpoint instead of polling or
holding a stream open.

## 1. Launch the run with a `callback`

```bash
curl -X POST http://localhost:3000/workflows/review-pr/run \
  -H "Authorization: Bearer $STRUT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "input": { "owner": "stakwork", "repo": "strut", "prNumber": 29 },
    "callback": { "url": "https://your-app.example/hooks/strut?token=s3cret" }
  }'
```

Response (immediately, before the run finishes):

```json
{ "runId": "1790179200000", "callback": true }
```

- `callback.url` must be `http(s)`. Anything else is a `400` and no run starts.
- `callback: true` in the response confirms this server will call you back.
- `POST /workflows/:name/:version/run` accepts the same field.

## 2. Receive the result

When the run ends, strut sends **one** `POST` to your URL with a JSON body:

```json
{
  "event": "run.end",
  "workflow": "review-pr",
  "runId": "1790179200000",
  "status": "success",
  "output": { "summary": "Looks good. Two nits inline." },
  "transcripts": [
    {
      "step": "review-pr/review",
      "stepType": "agent",
      "url": "/workflows/review-pr/runs/1790179200000/transcripts/review-pr/review"
    }
  ],
  "artifacts": [
    { "id": "report", "kind": "markdown", "title": "Review", "url": "/artifacts/1790179200000/report.md" }
  ],
  "durationMs": 48213
}
```

| Field        | Value                                                        |
| ------------ | ------------------------------------------------------------ |
| `event`      | always `"run.end"`                                           |
| `workflow`   | the workflow name you launched                               |
| `runId`      | the id from step 1                                           |
| `job`        | the job the run was launched under — only for a job run      |
| `startedBy`  | `{ workflow, runId, session? }` — the TURN that started this job through `job/start` / `job/continue` (§5): the root run you launched, and the `session` your launch named. Only on a job run a turn started; what tells a room (§8) which conversation a job belongs to, since every job of the person arrives on one socket — over a URL, the URL you gave the turn already says |
| `wake`       | on a JOB turn's `run.end` (`job`, `builder`): what strut did about it for the conversation it belongs to (§9) — `"launched"` (a wake turn's reply follows, even if it waits), `"capped"` (too many wakes in a row, or the job's budget is spent — its end is the fixed line `job_budget_spent: …`: show the job's own words), `"none"` (no conversation, the host did not ask — `wake: true` on its launches, §9 — a relay, or the wake is off). On a WAKE turn's `run.end`: `{ job, runId, peer?, also? }`, the job run it woke on — or `{ proposal, runId, job? }` for a card the person decided (§9), the jobs first |
| `status`     | `"success"`, `"error"` or `"cancelled"`                      |
| `output`     | the workflow's output (its last step's) — on success only    |
| `error`      | `{ "message": "..." }` — on error only                       |
| `transcripts`| one link per agent session the run recorded — only when it recorded any (see §3) |
| `artifacts`  | the deliverables the workflow's output declared, resolved to links — only when it declared any (see §4) |
| `delivered`  | on a WAKE turn's `run.end` (§9): what each job run it woke on (on this strut) delivered, `[{ job, runId, workflow, artifacts }]`, `artifacts` resolved as that run's own `run.end` carried them. A wake turn's own run holds none of the job's work, so its `artifacts` are not the job's. The same list the conversation shows under the turn (`API.md` §9.1). Only when one delivered any |
| `durationMs` | wall time from launch to finish                              |

Reply with any `2xx`. Strut retries a failed delivery a few times over about
half a minute; a `4xx` reply is taken as "refused" and not retried.

## 3. Fetch more if you need it

The callback carries the result, not the log. Agent transcripts can run to
megabytes each, so it carries **links** to them, never their content. Each
`transcripts[].url` is relative to the strut you launched on and returns that
session as a bare JSON array of AI SDK model messages (system prompt, task,
every turn). Like every read, it needs the deployment's key when one is set.
You don't have to parse it:

```ts
import { put } from "@vercel/blob";

for (const t of body.transcripts ?? []) {
  const res = await fetch(new URL(t.url, STRUT_URL), {
    headers: { authorization: `Bearer ${STRUT_API_KEY}` },
  });
  await put(`runs/${body.runId}/${encodeURIComponent(t.step)}.json`, res.body!, {
    access: "private",
    contentType: "application/json",
  });
}
```

`step` is the step's path in the run: `review-pr/review` for a top-level
agent step, `review-pr/each#2/review` inside a foreach, and
`review-pr/review/003-agent` for a sub-agent that step called.

For everything else, use the `runId`:

```bash
# the run summary (same fields as the callback, plus timestamps)
curl -H "Authorization: Bearer $STRUT_API_KEY" \
  http://localhost:3000/workflows/review-pr/runs/1790179200000

# the full event log: every step's input and output; an agent step's
# step.end carries a `transcript` link (the same URLs as above)
curl -H "Authorization: Bearer $STRUT_API_KEY" \
  http://localhost:3000/workflows/review-pr/runs/1790179200000/events
```

## 4. Artifacts — what the run hands you to look at

A workflow's output may carry `artifacts`: a list of things the run produced
for a person to look at rather than read — a plan, a page, a screenshot, a
pull request, a pod. Each entry names one:

```yaml
- id: result
  type: pack
  config:
    text: "{{ work.object.text }}"
    artifacts:
      - { id: plan, title: "Plan", path: plan.md }                       # a file the run wrote
      - { id: pod,  kind: url, title: "Pod", url: "{{ claim.frontend }}" } # somewhere to go
      - { id: diff, kind: diff, title: "Diff", content: "{{ diff.diff }}" } # small, inline
```

| Field     | Meaning |
| --------- | ------- |
| `id`      | stable across runs: the same `id` from a later run is a newer version of the same thing (turn 12's `plan` replaces turn 3's). Optional: left out, it is the entry's `path`, `url`, `app` or `title` |
| `kind`    | how to show it — the host's renderer names (`markdown`, `html`, `image`, `video`, `audio`, `pdf`, `url`, `diff`, `pull_request`, `code`, `log`, `json`), the work-product kinds (`sheet`, `table`, `timeline`, `docx`, `redline`, `prd`, below), or `app` (below). Read off the file's extension when omitted (`url` when that says nothing; `.docx` → `docx`, `.csv` / `.tsv` / `.xlsx` → `table`) — or a manifest's name: `walkthrough.json` → `walkthrough`, `captcha-<round>.json` → `captcha`; a `path` with no extension that holds an `app.yaml` → `app` |
| `title`   | shown on the card |
| `label`, `summary` | optional: what it is to the reader ("Plan", "Screenshot"), and a sentence about it |
| `path`    | a file, relative to the run's directory — the **job's** for a run launched with `job` (see below), else the run's own artifact directory |
| `url`     | an absolute URL, or a strut-relative one starting with `/` (another run's `/artifacts/<runId>/clip.mp4`) |
| `content` | inline, up to 50 KB: a diff, a JSON value, short markdown |
| `render`  | a file a page can draw in the thing's place — a .docx's HTML, a sheet's CSV: relative like `path`, or a link. Resolved like `path`; left out when the file is not there |
| `from`    | the graph `ref_id`s it was made from (Concepts, document excerpts), kept as declared; the graph holds one `StrutArtifact -[:DERIVED_FROM]->` edge per ref it has |
| `app`     | an APP published in this workspace, by name (`kind: "app"`): its active version, or the one `version` names; `input`, what it opens on (below) |

At least one of `path`, `url`, `app`, `content`; they are not exclusive (a pull
request may carry its link and its fields — both are delivered). `output`
is delivered as the workflow packed it; the resolved list rides beside it
as the callback's top-level `artifacts`, each entry with a `url` (a `path`
becomes `/jobs/<job>/files/<path>` or `/artifacts/<runId>/<path>`, served
behind the key like every read — see `API.md` §5 — and takes the place of a
`url` given beside it) and/or its `content`, or an `error` (`not found`,
`bad url`, `too large`) when nothing could be resolved — show those as
unavailable. An entry with no `id` takes its `path`, else its `url`, its
`app` (with its `input`, keys sorted: `canvas?at=ref-1`) or its `title` as one; an entry with no `title` is dropped. The same
list is at `GET /workflows/:name/runs/:runId/artifacts` for a callback you
missed.

**Work products — `sheet`, `table`, `timeline`, `docx`, `redline`**
(`plans/work-products.md`). What a person's work is made of, each with its
shape:

| Kind | `path` | `url` | `render` | `content` |
| --- | --- | --- | --- | --- |
| `sheet` | a table file, when there is no live sheet | the live spreadsheet (a Google Sheet) | the table file a page draws | `{ sources }` |
| `table` | a CSV / TSV / .xlsx / table JSON file | | | `{ columns, rows, sources? }` or an array of row objects |
| `timeline` | a JSON file of the content's shape | | | `{ entries: [{ date, title, detail?, sources? }] }` or the bare array |
| `docx` | the .docx | | its HTML | |
| `redline` | the tracked-changes .docx | | its HTML, changes as `<ins>` / `<del>` | `{ sources }` |
| `prd` | a Requirements card, `prd.json` (`plans/requirements-card.md`) | | | |

`content.sources` maps an item to the `ref_id`s it came from: a sheet's or
table's cell by its address (`C4`, `'Deal Terms'!C4` — row 1 the header) or
a row by its key (its first column's text, `"Non-solicit"`), a timeline's
entry by index, a redline's change by its index among the render's `<ins>`
/ `<del>`. `prd` is only ever declared, never read off a name: a job's
requirements and the decisions it puts to the person, which strut's own UI
draws as a card whose Go sends the answers as the job's next prompt. A host that does not know a kind shows the link, so a product of
these kinds carries a `path` or a `url` beside any `content` (hive drops an
entry of an unknown kind that has only `content`). A step may declare the
same entries in its own output while the run goes, for a page following the
run (`strut/views` `WorkProducts`); only the run's output is delivered here.

**An app — `kind: "app"`.** An APP (`plans/apps.md`) is a front-end
project built into one page; the `builder` workflow publishes one in the
workspace and hands it over BY NAME — `{ id, kind: "app", title, app:
"visits" }`, its active version, or `version: "v2"` for one — and a job
that ran the builder passes that entry on. It resolves to that version's
document, with `app` beside the `url`:

```json
{ "id": "visits", "kind": "app", "title": "Visits",
  "url": "/apps/visits/v2/files/dist/index.html",
  "app": { "name": "visits", "version": "v2", "hash": "9f2c…", "builtAt": "2026-10-22T10:04:11.201Z" } }
```

A host that knows apps renders it the way strut's UI does (`API.md` §14.3):
list `GET /apps/<name>/<version>/files` (it mints the version's file
token), fetch the `url` with that token as `?t=` — the page comes back
carrying the token as its identity — frame the TEXT as a sandboxed
`srcdoc`, and relay its `tools/call` to `/mcp`. A host that does not shows
the link: the page opens, with no host behind it, and says so. `app.hash`
is the tree hash the version was built from — a new one is a new document.
`input` (flat values, kept as strings: `{ "at": "ref-1" }`) is what the app
opens on — one item in it — and rides as `app.input`; strut's UI opens it
as `?app=<name>&input=<input as a query string>`, which the page reads as
its tool-input (`useToolInput`). What the keys mean is the app's.
A name no app has is an entry with `error: "no such app: …"` (`no such
app version: …` for a pinned version).

A directory is no app: `{ kind: "app", path }` is an entry with an
`error` saying to hand the app over by name once published (a JOB's app
directory is retired, `plans/chained-orchestrators.md` §6).

**A deliverable from another strut — `peer` and `job`.** A run that did
its work on another strut (`strut/run-workflow`; the `builder` workflow
launched with `input.peer`, `plans/builder-job.md` §3) hands back THAT
strut's deliverables, and its files are there, not here. Each such entry
carries `peer` — the id this strut has the other on file under (`GET
/peers`; hive registers a workspace's swarm by its slug) — and, when the
work ran under a job there, `job`: the job as THAT strut holds it
(`peer/<id>` when it was launched on its peer key). Strut delivers it as it
came, never resolved here:

```json
{ "id": "plan", "kind": "markdown", "title": "Plan", "path": "plan.md", "peer": "acme-web", "job": "peer/build-1" }
```

no `url` made on this strut, no `not found`; `kind` is read off the
extension as for any entry. **Resolve it against the peer, by its id**: a
`path` is `GET /jobs/<job, percent-encoded>/files/<path>` on the strut you
know as `peer`, read with your own credential for that strut; a `url`
starting with `/` is a link on that strut too; an absolute `url` and a
`content` are what they are anywhere. A host that cannot reach the peer
shows the entry as foreign — its title and where it lives — rather than as
unavailable. An entry the peer itself got from a third strut comes as the
NEXT HOP (`plans/chained-orchestrators.md` §5): `peer` is the strut you
know, `via` the third as THAT strut names it, `job` the third's. Open its
`path` through the peer's read-through: `GET /peers/<via>/jobs/<job,
percent-encoded>/files/<path>` on the strut you know as `peer`, which reads
it from the third with its own token (`API.md` §10). Or ask your own strut,
which has a record for `peer`: `GET /peers/<peer>/peers/<via>/jobs/<job>/files/<path>`.

```json
{ "id": "report", "kind": "markdown", "title": "Report", "path": "report.md", "peer": "acme", "via": "billing", "job": "peer/build-1" }
```
 The output's own `peer`
(the `builder`'s reply) says the same of the whole turn. A link is never
written into the entry: a URL would be a second identity for one thing,
stale once the peer moves (the handle rule, `plans/federation.md` §2.2).

**Jobs.** `POST …/run { job: "<id>" }` launches the run under a job — an
id you mint, the format of a session id (`API.md` §9) — and the `job/dir`
step then hands the workflow ONE directory, `<dataDir>/jobs/<id>/`, the
same for every run launched with that id. Launch again with the same `job`
(and the same `session` on the agent) and the next run revises the same
files behind the same links: that is how a plan gets iterated on across
twenty turns. `plans/jobs.md` is the design.

**A job your run started.** A workflow whose agent is granted `job/start`
and `job/continue` hands bigger work to strut's `job` workflow — or to
`builder`, when what is to be made or changed is a workflow (`job/start {
workflow: builder }`, `plans/builder-job.md`; `GET /jobs/:id` says which a
job is) — and ends its turn without waiting. That job's run carries YOUR
run's callback, so your URL gets a second `run.end` when the job ends:
`workflow: "job"` (or `"builder"`), the `job` id, and its artifacts
resolved in the job's directory. Tell the two apart by `workflow` and
`job`: a `run.end` carrying `job` is a job turn whatever its workflow. A
run launched with no callback starts
jobs with none. A run launched with `params.model` (the model the person
picked) starts and continues its jobs on that model; with none, a job runs
on its own. The same goes for live updates: the jobs a run starts
inherit its `jobCallback` (§5).

## 5. Live updates — a job tells you what changed, as it changes

`run.end` arrives when a turn is over. To see a job's work AS it happens —
a screenshot the agent just took, a walkthrough recording frame by frame, a
pod it claimed, a check's verdict — launch with a `jobCallback` beside
`job`:

```json
{
  "job": "j-123",
  "input": { "…": "…" },
  "callback":    { "url": "https://your-app.example/hooks/strut-run?id=…&token=…" },
  "jobCallback": { "url": "https://your-app.example/hooks/strut-job?job=j-123&token=…" }
}
```

- It belongs to the **job**, not the run: every run under the job reaches
  it — later turns, the runs a turn starts, verify passes. The latest launch
  that carries one wins (rotate your token with any turn); `jobCallback:
  null` clears it; leaving it out keeps what is on file.
- `400` when the URL is not `http(s)`. The `202` carries `jobCallback: true`.
- Like `callback.url`, it is your secret: kept apart from the job's record,
  never returned by any endpoint.

**The jobs your run starts inherit it.** A run whose agent starts jobs
(`job/start`, `job/continue` — §4) hands each of them the `jobCallback`
its own launch carried, the way it hands them its `callback`: written onto
the job before the job's run starts, so its first update finds it, and on
to the jobs that job starts in turn. So a launch needs no `job` of its own
to carry one — an orchestrator turn is launched with `callback` and
`jobCallback` and nothing else, and every job it starts reports to that
URL:

```json
{
  "input": { "message": "…", "session": "…" },
  "callback":    { "url": "https://your-app.example/hooks/strut-run?id=…&token=…" },
  "jobCallback": { "url": "https://your-app.example/hooks/strut-jobs?conversation=…&token=…" }
}
```

That URL is then **shared by every job of the conversation**, not minted
per job, so route by the payload: `job` names the job and `runId` the run
(the turn) that made the change — both ride in every event a run makes
(below). A turn launched without one leaves what each job has on file; a
later turn that carries one replaces it, the rule above. The inherited URL
is kept beside the launching run's log like its `callback`, so a turn
resumed after a restart still hands it on.

Strut then POSTs one small event per change:

```json
{
  "event": "job.update",
  "job": "j-123",
  "at": "2026-10-15T18:04:11.201Z",
  "runId": "1790179200000",
  "kind": "walkthrough",
  "url": "/jobs/j-123/files/walkthroughs/004/walkthrough.json",
  "state": "recording",
  "detail": { "frames": 3 }
}
```

| Field | Meaning |
| ----- | ------- |
| `kind`  | what changed, in the same vocabulary as an artifact's `kind` — passed through, strut reads neither it nor `state` |
| `url`   | its link: a job file is `/jobs/<job>/files/<path>`, exactly what a deliverable with that `path` resolves to in `run.end` — match the two by URL |
| `id`    | its own id where it has one: a hold's, a piece of evidence's |
| `state`, `title`, `detail` | what happened to it, small and kind-specific |
| `runId` | the run that made the change — a hold taken or let go by a tool names the job's turn in flight; absent only for a change no run made (a hold released by a delete or the idle sweep) |
| `peer`  | said on another strut: a `status` line a build there sent, relayed as the line of the run here that waits on it (`runId`, `id`) |

What strut sends today:

| `kind` | When | `state` |
| ------ | ---- | ------- |
| the hold's kind (`pod`, `browser` — a page the job keeps, `id: browser:<session>`) | a hold is taken, or let go (by its tool, a delete, the idle sweep; a kept page also when it goes idle) | `held` / `released` |
| `evidence` | a check writes evidence about the job (`detail: { claim, check }`; `url` = what it pointed at, a screenshot) | `supported` / `refuted` / `planned` (a slot for a person) |
| `verify` | a verify of the job ended (`detail: { evidence, slots, claims: [{ id, status }] }`) | `done` |
| `status` | a `job/status` step: one line of what the run is doing now (`title`; `id` = the run, so a newer line from the same run replaces the older; `detail.items`, the turn's checklist). A run waiting on a build on a PEER (`strut/run-workflow`) sends the peer run's lines as its own, with `peer` | — |
| `graph` | the run wrote the graph through strut (any `graph/*` step, however it was called; `id` = the run). Sent a second after the run's last write, at most five after the first, and when the run ends. `detail: { writes, types: { <type>: n }, refs }` is CUMULATIVE for the run: the newest says everything. Strut's own types (`Strut*`, the claims layer, the ontology) are left out. Read the part of the graph you show again | `written` |
| anything a step names | a step called `ctx.services.jobs.notify` — the browser steps for a screenshot (`image`) and every frame of a walkthrough (`walkthrough`, its manifest's url), each with `detail.browser`, the browser that took it (`unblockable-browser · Chromium 142`, `Playwright · Chromium 142`); never a captcha's crop, which its own card shows | the step's |

**An event is a notification, never the record.** Each points at something
you can read again: the job's files, `GET /jobs/:id` (holds, deliverables),
`GET /jobs/:id/claims` (the ledger). Events for one job are posted in
order, retried twice, and coalesced: while one post is in flight, a newer
update about the same thing (same `kind`, `url` and `id`) replaces the one
waiting — you get each thing's latest state, not every step on the way. A
restart drops what was waiting. So treat an event as "look at this now",
and read the job when you open it or think you missed one.

`POST /jobs/:id/verify { detach: true }` starts a verify and answers `202 {
job, started: true }` at once: the evidence and the `verify` event arrive
here as they land (`API.md`). `plans/live-artifacts.md` is the design.

**No callback? Read them.** Strut keeps each job's updates whether or not a
`jobCallback` is on file — the newest state of each thing, in the order
they last changed, in memory — and `GET /jobs/:id/updates?since=&wait=`
(the `job/updates` step; `useJobUpdates` in the kit) answers with the ones
after your cursor, holding up to `wait` ms while nothing is new. That is
how an app's page, which cannot be called, follows its jobs; a restart
empties it and the next read says `reset: true`. `API.md` has the shape;
`plans/live-feeds.md` the design.

One kind is in the feed alone and never posted: `usage`, what an agent has
spent so far, after each of its model calls — `id` `<runId>:<step path>`,
`detail: { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
totalTokens }`, cumulative for that agent step, so the newest says
everything. A run's whole spend, once it ends, is its summary's `totals`.

## 6. Proposals — what the run asked the person to approve

A run whose agent has tools in `approve:` (`plans/proposals.md`) may have
PROPOSED changes it did not make: a tool call recorded for a person to
accept or reject. `run.end` lists them, resolved by strut from its records
(never from the model's output):

```json
"proposals": [
  { "id": "p3f9aKq2", "step": "graph/create-node", "title": "Create a node in the strut knowledge graph.",
    "status": "pending", "url": "/proposals/p3f9aKq2", "rationale": "The Rate limits page is missing.", "createdAt": "…" }
]
```

| Field | Meaning |
| ----- | ------- |
| `step` | the registry step the proposal will run — what picks your card |
| `status` | `pending` → `applied` (accepted and run) \| `rejected` \| `failed` (accepted, the step failed; may be accepted again) |
| `summary` | optional: what the step's `describe` read at proposal time, plain text, may be long, may contain line breaks |
| `card` | optional: `{ v: 1, title, summary?, fields: [{ label, value, kind?, danger? }] (≤ 12, values ≤ 500 chars), actions: { accept, reject }, full }` — what the person decides on, as data to draw; `full` is true when the fields cover everything that will run. Computed once at proposal time; absent on older records (API.md §12) |
| `url` | the record: `GET /proposals/:id` gives the step's `input` (what will run), the rationale, who proposed it, the decision and the result |

A person decides at `POST /proposals/:id/decide { action: "accept" | "reject",
input?, reason? }` — `input` is edits merged onto the proposal's input and
re-validated by the step's schema (400 when they do not fit); the response is
the record after the decision, the step already run on accept. A decided
proposal answers `409` with its record. `x-strut-actor` on the request is
recorded as who decided. On a job run each change is also a `job.update {
kind: "proposal", id, url, title, state, detail: { step, error? } }` (§5), at the proposal and at every decision. Absent when the run proposed
nothing; `GET …/runs/:runId/proposals` is the same list for a host that
missed the callback.

## 7. Every run's events — a listener set once (`STRUT_EVENTS_SINK`)

Everything above is asked for per launch and carries a result to the caller
that asked. A server that wants to *watch* strut — draw which workflow is
running, which step lit up, how long it took, what it spent — across every
run, whoever launched it, is set once on the deployment:

```bash
STRUT_EVENTS_SINK=https://viz.example/strut?token=s3cret
```

(`createStrut({ eventsSink: { url } })` for a host that embeds strut.) Strut
then POSTs every run's events there, batched — about once a second, or every
100 events — as:

```json
{
  "event": "run.events",
  "events": [
    { "workflow": "review-pr", "runId": "1790179200000", "path": "review-pr", "type": "run.start", "ts": "…", "actor": "evan", "workflowHash": "…" },
    { "workflow": "review-pr", "runId": "1790179200000", "path": "review-pr/review", "type": "step.start", "stepType": "agent", "ts": "…" },
    { "workflow": "review-pr", "runId": "1790179200000", "path": "review-pr/review/001-bash", "type": "step.end", "stepType": "tool:bash", "durationMs": 812, "toolCallId": "…", "ts": "…" },
    { "workflow": "review-pr", "runId": "1790179200000", "path": "review-pr/review", "type": "step.end", "stepType": "agent", "durationMs": 48100, "modelCalls": 7, "usage": { "inputTokens": 51200, "outputTokens": 2100, "totalTokens": 53300 }, "cost": 0.19, "ts": "…" },
    { "workflow": "review-pr", "runId": "1790179200000", "path": "review-pr", "type": "run.end", "ts": "…" }
  ]
}
```

Each event is the **envelope** of the one in the run's log: `workflow`,
`runId`, `path`, `type`, `ts`, `stepType`, `durationMs`, `iteration`, what a
model-calling step spent (`modelCalls`, `usage`, `cost` — a run's spend is
their sum over its `step.end`s), which version ran (`workflowHash`,
`stepVersion`, `subflow`), who and what for (`actor`, `principal`, `job`,
`origin`, `automation`, `parentRunId`, `verify`), a tool call's `toolCallId`,
and on a failure `error.message`. **Never** a step's `input`, `output`,
transcript, params, the nodes it touched, or a stack: nothing the workflow
handled leaves on it. When you need more, read the run by its id
(`GET /workflows/:name/runs/:runId/events`, with the key).

Batches land in order (one POST in flight at a time). This is telemetry, not
the record: a delivery that fails is retried briefly and then **dropped**, and
a listener that cannot keep up loses the oldest queued events — nothing in a
run ever waits on it. The log in strut is the source of truth; backfill from
it when you missed something. The URL is treated as a credential: strut logs
its origin only.

## 8. Rooms — callbacks to a client that cannot be called

Everything above posts to a URL, so the caller must be reachable. A
person's laptop behind NAT is not: it opens a socket to strut and keeps it
open, and strut delivers the same payloads there
(`plans/chained-orchestrators.md` §3). A **room** is a person: the actor the
request authenticates as.

**Join** with a WebSocket on `GET /rooms` (under a host's mount: `/lab/rooms`
on mcp), with the credential in the `Authorization` header:

```bash
websocat -H "Authorization: Bearer $PERSON_TOKEN" wss://strut.example/rooms
```

Only a request whose actor strut can vouch for joins: the deployment key with
`x-strut-actor`, a signed-in session, a host's own credential, or a person's
credential through a peer (a person token, `POST /peers/tokens`; mcp's
`lab:peer` JWT with a `sub`). The shared peer key is `403`, since its actor
is a header any strut can set; a request with no actor is `403`; no
credential is `401`. You never name the room: two devices of the same person
share one. Plain HTTP on `/rooms` answers `426`.

**Ask for it on the launch** in place of a URL, on either callback:

```bash
curl -X POST https://strut.example/workflows/orchestrator/run \
  -H "Authorization: Bearer $PERSON_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "input": { "prompt": "…", "session": "tom-1/c-8f2a" },
        "callback": { "room": true }, "jobCallback": { "room": true } }'
```

`{ "room": true }` means "the launching actor's room". It takes no `url`
beside it, and it is a `400` when the request could not join that room under
the rule above. The run's `run.end` and every `job.update` arrive on each
socket of the room as one JSON text message, the bodies of §2 and §5 exactly.
The jobs the run starts inherit the room as they would a URL (§5), so their
`run.end`s arrive there too — each with `startedBy` (§2), the turn and the
`session` it was launched on, since on a room every job of the person
lands on the same socket and nothing else says which conversation it is. `run.start` records `callback: { room: true }`,
never whose.

**Away and back.** While no socket of the room is open, strut queues its
messages (the newest 1 000 per room, in memory) and sends them in order to the
next socket that joins. The queue is not durable: a restart drops it. On
reconnect, also reconcile by reading `GET /jobs?mine=1` and `GET /jobs/:id`.
Strut pings an open socket every 30 s so a proxy does not close it as idle.

From another strut, `strut/run-workflow { room: true }` asks the peer for this
on its launch. The peer record's token must be a person's credential.

## 9. The wake — the conversation hears its job's reply

When a job turn ends (`job`, `builder`) and it belongs to a conversation on
this strut, strut can run ONE more turn of that conversation
(`plans/jamie-app.md` §1, `src/wake.ts`), so the conversation's agent sees the
job's reply — and its question — before the person's next message. You
launch nothing and wake nothing: the turn's `run.end` arrives where the
conversation's own turns go.

**You ask for it.** The wake is opt-in, per launch: send `"wake": true` on
the launches you make, and only those conversations are woken. A host that
still wakes on its own never gets a second wake turn it cannot show. Ask on
every person's turn you launch (the jobs it starts wake the conversation)
and on every job turn you launch yourself naming a `conversation`:

```json
{ "input": { "prompt": "flights to Lisbon?", "session": "c-8f2a" }, "callback": { "url": "…" }, "wake": true }
```

`wake` is `true` or `false` (anything else is a `400`), for the deployment's
key only (a peer's is dropped: its turns are relays). It is recorded on
`run.start` as `wakeAsked: true` and kept by a resume. For a job a WAKE turn
started (its Continue), the person's latest turn's `wake` counts.

**Which conversation.** The `session` of the turn that started the job
(`startedBy.session`, §2), or, for a job turn you launch yourself, the one
you name:

```json
{ "job": "j-123", "input": { "prompt": "…" }, "conversation": "c-8f2a", "callback": { "url": "…" } }
```

`conversation` is a session id, checked like one (`400`), for the
deployment's key only (`403` to a peer). It is recorded on `run.start` and
read wherever `startedBy.session` is (a proposal's conversation too). Send
`wake: true` beside it; name none, or do not ask, and strut wakes nothing
for that job: keep waking it yourself.

**Strut says it wakes.** The `202` of a launch that asked (`wake: true`) —
of a conversation workflow (one whose template has `params.wake`, the seeded
`orchestrator`) on a `session`, or of a job turn naming a `conversation` —
carries `wake: true`, as it carries `callback: true`: this server honors it
(an older one ignores the field and never wakes). Every job turn's `run.end`
carries `wake` (§2). Turn your own wake off for a job whose end says
`"launched"`; on `"capped"`, show the job's words as they are; on `"none"`,
wake it yourself as before.

**The turn.** One run of the conversation's workflow on its session, `input:
{ prompt, session, context }`, the prompt the template's `params.wake` with
the job's reply inline (6 000 chars at most) and its question. It runs:

- as the person who asked for the job (the job run's actor and principal);
- on the model the starting turn ran (its `params.model`);
- with a `context` built from the person's latest turn: its `line` is the
  time now in that turn's `context.timeZone`, then its `context.where` —
  where the conversation is read, the medium alone, never who asked. Send
  both on every turn, beside `context.line`. Only the wake reads them: a
  person's turn reads `context.line` alone, so keep the medium in `line`
  as well, and every template, older ones included, says it once;
- with the `callback` and `jobCallback` of the person's latest turn that
  has them, so its `run.end` reaches you as a reply does — `wake: { job,
  runId }` on it and on its `run.start`, `wake: true` on the session's turn
  line. A reply of exactly `[silent]` means there is nothing to add: hide it.
  Its `run.end` carries `delivered` (§2): the job's files, to show with the
  reply, since the reply need not list them.

**Gates.** Once per job run. Queued, never dropped: while a turn of the
conversation runs, the end waits, and every end that waited goes as one turn
(`also` lists the others). At most 30 wake turns since the person's last
turn (`createStrut({ orchestrator: { wakeMax } })`): past it, `"capped"`. A
conversation that came in from another strut (a person token, a peer) or an
app is a relay and never woken: the head of the chain wakes itself. Durable:
a restart launches what was waiting. `createStrut({ orchestrator: { wake:
false } })` (or `STRUT_HOST_CONFIG`'s `orchestrator.wake`) turns it off.

**A decided card.** When the person decides a proposal made in the
conversation — by one of its turns or by a job it started — strut wakes it
the same way, so the assistant goes on without being told it was decided:
the turn's prompt is the decision's `[proposal-result]` line (the job named
at its end when a job made the card; on an applied card the conversation
made itself, what the apply returned, between markers), and its mark names the card,
`wake: { proposal, runId, job? }` — `runId` the run that proposed it, `job`
the job, if any. Several that wait go as one turn, beside any job's end
(`also`; the jobs first). Once per card and outcome: a failed apply
accepted again is heard again. The same `wake: true` asks for it. Show the
turn as a reply in the conversation; there is no job to show it under (the
card itself already says what was decided).

**A job that ran on another strut.** One that strut's assistant started
because the assistant here asked it (`strut/run-workflow`) wakes the
conversation by itself, under the same `wake: true`; the wake's mark carries
its deliverables (`wake.artifacts`, tagged with the peer). For any other, you
heard its `run.end` on that strut's room (§8), not here. Hand it in, and the local conversation wakes on
it, its Continue handing the go-ahead to that strut's assistant:

```bash
curl -X POST http://localhost:3000/conversations/wake \
  -H "Authorization: Bearer $STRUT_API_KEY" -H 'Content-Type: application/json' \
  -d '{ "session": "c-8f2a", "source": "acme", "end": { "event": "run.end", "workflow": "job", "runId": "…", "job": "…", "status": "success", "output": { "text": "…" }, "artifacts": [] } }'
# → { "wake": "launched" | "capped" | "none" }
```

`source` is the peer's id; `end` the `run.end` as it came (`400` for an
orchestrator's own). Deployment key only.

## Good to know

- **The URL is your secret.** Put a token in it, like the example. Strut
  never returns the URL — the run log records only its origin, and the URL
  is kept beside the log where no endpoint serves it.
- **If strut restarts mid-run**, it resumes the run at boot and the callback
  posts when the run settles, as if nothing had happened. A run that had
  finished but whose result the dead process never posted is posted at
  boot. A post that was in flight when the process died is lost: if you
  have not heard back after a run should have finished, read the summary
  endpoint above.
- **A resumed run posts again.** Resuming a run that had already ended
  (by hand, after an error) posts a second `run.end` for the same `runId`
  when the resume settles: the newer one is the run's outcome.
- `POST /chat` accepts the same `callback` field for the AI builder; that one
  posts once per turn with `event: "turn.end"`. A turn a restart cut off
  posts `turn.end { status: "error" }` once strut is back, with `settled:
  false` when the builder was woken to go on from where it stopped — that
  turn's own `turn.end` follows.
