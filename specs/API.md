# HTTP API — workflows and runs

How a client publishes a workflow, runs it, follows the run, and reads it
back. Every shape below is the one the server sends today; the types it is
lifted from are named so the two can be kept together (`src/core.ts`,
`src/store.ts`, `src/workspace.ts`, the routes in `src/createStrut.ts`).

Everything is JSON unless a row says otherwise. An error is
`{ "error": "<message>" }` with a 400 / 401 / 403 / 404 / 409 status. Companion
how-tos: `CALLBACKS.md` (the result pushed to your endpoint),
`RUN_CONTROL_SPEC.md` (why control is cooperative), `SPEC.md` (the engine).

## Auth

With `STRUT_API_KEY` set there are **no public endpoints**: every request in
this document — reads, runs, streams, transcripts, artifacts — needs
`Authorization: Bearer <STRUT_API_KEY>`, and gets a `401` without it. Where a
header cannot be set the key may ride as `?key=` (the dictation socket) — but
a run's or a job's files take a scoped read token instead, `?t=`, minted by
their listing, so the key never sits in a URL a served page could read
(`/artifacts/:runId` below). Unset (dev mode) everything is open. The only
things served without the key are the web UI's own files, `GET /health`
(§8), and `GET /public/*` with the POSTs §17 names (a visitor's page, a
launch and its cancel, buying and claiming credit): what a person put in
the public view, and nothing when nothing is. And the sign-ins, where what
the request carries is the credential: a visitor's (`/visitors/*`, §13.2)
and Peel's link to a box (`GET /people/challenge`, `POST /people/link`,
`POST /people/token`, §13.6). The examples below leave the header out for brevity; add
`-H "Authorization: Bearer $STRUT_API_KEY"`.

`x-strut-actor: <id>` names who a request is from — honored only alongside a
matching key — and is recorded on the run (`actor`, `principal`) and on the
workflow it publishes (`owner`). docs/security.md "Auth" has the whole model.

**A browser signs in instead.** The web UI trades the key for a short-lived
session cookie at `POST /auth/session` (§13), so the key is never kept in a
browser; a client that is a program keeps using the header. A host that
signs its people in (§13.1) names each one's role: an admin's session is
the key's equal, a MEMBER's opens the apps here and nothing else (scope
`member`, §13.1 "Admins and members").

**A peer's key.** `STRUT_PEER_KEY` is the key another strut holds for this
one (§10). It is presented like `STRUT_API_KEY` (Bearer or `?key=`) but is
**peer-scoped**: every `GET`, a launch (`POST /workflows/:name[/:version]/run`),
and cancel / pause / resume (§6) of a run a peer launched — that run's
`run.start` carries `origin: "peer"`. Anything else is a `403`.
`x-strut-actor` is honored beside it: a peer's launch names the person it
is for. A host that authenticates requests itself decides the scope per
request instead (`createStrut({ resolveScope })`). A peer launches only a
workflow whose YAML says `peer: true`, as published, in a namespace of its
own (§3, "A peer's launch").

**A person's token.** The peer key stands for a strut: its actor is the
`x-strut-actor` the calling strut sends, whoever its run is for. A
**person token** is the peer key attenuated to one actor
(`plans/chained-orchestrators.md` §2, §4): `POST /peers/tokens` mints it
(§10), it is presented as `Authorization: Bearer` only (never `?key=`),
and its request is scoped `peer:person` — everything a peer may do, its
actor the token's own whatever `x-strut-actor` says, and three things
more: a launch of a workflow whose YAML says `peer: person`, the actor's
own agent sessions (§3), the actor's room, `POST /mcp`, where it gets
an app's `step_run` alone, run as the actor under the app's grants (§14.3,
"A peer's app"), `POST /apps/:name/channel-ticket`, a ticket for an app's
channels as the actor (§14.11), `GET` and `POST /voice/calls` and `POST /voice/calls/ticket`,
a call set up or joined as the actor (§15.2),
and `POST /proposals/:id/decide` for a proposal its actor
made — and it lists only those, but reads any proposal by id (§12). The
plain peer key decides no proposal and sees none. A host maps its
own credential to `peer:person` through `resolveScope` (mcp: a `lab:peer`
JWT with a `sub`). The token Peel holds for a box (§13.6) is a person
token that also names a linked account: it holds only while that account
is still linked to its actor, checked on every request. It also links and
removes that person's places (§13.6, "Places").

## 1. Publish

| Method | Path                | Body                                                                 | Response |
| ------ | ------------------- | -------------------------------------------------------------------- | -------- |
| POST   | `/workflows`        | `{ name, steps \| yaml, input?, params?, claims?, peer?, description?, category?, source? }` | 201 `{ ok, workflow, version: "v1", active: "v1", renamed, requested, claims? }` |
| POST   | `/workflows/:name`  | `{ version, steps \| yaml, input?, params?, claims?, peer?, description?, source? }` | 201 `{ ok, workflow, version, active, claims? }` |

- `steps` is an array of step objects (below) and the server writes the YAML;
  `yaml` is the whole file as text, `input:` / `params:` / `claims:` blocks
  included. One or the other.
- A create whose `name` is taken gets a suffixed name: `renamed: true`,
  `requested` is what you sent, `workflow` is what was stored.
- A `name` may carry `/` — a package's prefix, `acme/linear/sync`: then no
  segment may be empty, `.` or `..`, none may be `runs`, and no `\` or `#`. In a
  URL the name is ONE segment, encoded: `/workflows/acme%2Flinear%2Fsync/run`.
  Unencoded, the slash splits the path and the request matches nothing (404).
  Its runs' event paths begin with the whole name (`acme/linear/sync/fetch`),
  so a reader takes the name from the run (`run.start`'s `path`, the
  summary's `workflow`), never from a path's first `/`. A one-segment name
  is unchanged.
- `version` is your label (`v2`). A new version becomes active. Reusing a
  label **overwrites** that version's content; the same content under a new
  label is a second version with the same `hash`.
- Each version records where it came from: `source` is `"ui"` when the web
  UI publishes and `"api"` for anything else over HTTP (no other value is
  accepted here), with the request's `actor`. The other doors stamp their
  own: `seed` (a host's boot-time seeder), `builder` (the chat builder),
  `agent` (`meta/publish-workflow`), `promote` (a promoted param), `install`
  (a package install, plans/marketplace.md §3). Versions published before
  this was recorded have none.
- `peer: true` at the top of the YAML (or `peer: true` beside `steps`)
  opens the workflow to other struts: it is what a peer's launch needs
  (§3). `peer: person` opens it only to a person's credential (Auth). Content,
  so it is in the version's `hash`; anything but `true`, `person` or absent
  is a 400.
- 400 for what the workspace refuses — a bad `input:` block, or an unquoted
  template (`message: {{ input.x }}` parses as a YAML mapping; write
  `message: "{{ input.x }}"`).

A step (`Step` in `src/core.ts`):

```json
{
  "id": "review",
  "type": "llm",
  "config": { "model": "{{ params.model }}", "prompt": "{{ fetch.markdown }}" },
  "depends": ["fetch"],
  "when": true,
  "options": { "retry": { "max": 3, "delayMs": 1000 }, "onError": { "id": "fallback", "type": "log", "config": {} } }
}
```

`depends` omitted = after the previous step; `[]` = start at once; a list =
wait for all. `when` gates on an `if` step's result. `input` declares the run
payload (`src/input-block.ts`): `{ "<field>": { "type": "string" | "number" |
"boolean" | "json", "required"?, "default"?, "description"? } }`, required
unless it has a default. `params` are the tunable defaults `{{ params.* }}`
reads.

## 2. Read workflows

| Method | Path                            | Response |
| ------ | ------------------------------- | -------- |
| GET    | `/workflows[?q=]`               | `[{ name, activeVersion, versions: ["v1", …], description?, category?, publisher?, owner?, maxRunCostUsd?, packageMaxRunCostUsd?, disabled?, automations?, lastRunAt? }]` (`maxRunCostUsd` an admin's run cap; `packageMaxRunCostUsd` the one the active version's package ships, the cap while the admin's is unset) |
| GET    | `/workflows/:name`              | `{ active, versions: { "v1": { createdAt, description?, hash?, source?, actor?, upstream? }, … }, category?, publisher?, owner?, maxRunCostUsd?, disabled?, automations? }` (`WorkflowMetadata`; `upstream` = `{ package, version, digest, source: { ref }, secrets, maxRunCostUsd? }`, the package a version was installed from or forked off — every publish carries the active version's forward) |
| GET    | `/workflows/:name/flow[?version=]` | `{ name, steps, input?, params?, promotes?, sealed?, peer?, retain?, fleetRetention?, fleetRetentionEnv? }` — the parsed active (or named) version; `retain` is the workflow's own (`1h`, `runs:20`), `fleetRetention` the fleet default (`fleetRetentionEnv` names where it comes from: `STRUT_RETENTION`, its first name `STRUT_RUN_RETENTION`, or `archived first` for the run archive's 7 days) |
| GET    | `/workflows/:name/versions`     | `{ active, versions: [{ version, createdAt, description?, source?, actor?, runs, success, error, lastRunAt? }], unattributed, scanned, more? }` newest first; counts by the run's recorded `workflowHash`, over the newest `scanned` runs (at most 1,000, `RUN_LIST_SCAN_MAX`); `more: true` = older runs were not read |
| GET    | `/workflows/:name/:version`     | the YAML source, `text/yaml` |
| PUT    | `/workflows/:name/active`       | `{ version }` → `{ ok, workflow, active }` — rollback; publishes nothing |
| PUT    | `/workflows/:name/disabled`     | `{ disabled: boolean }` → `{ ok, workflow, disabled }` — disable the workflow, or enable it again (below); publishes nothing |
| PUT    | `/workflows/:name/run-cap`      | `{ maxRunCostUsd: number \| null }` → `{ ok, workflow, maxRunCostUsd }` — the most one run may spend, in dollars, enforced through the Mothership; `null` clears it. An admin's: it wins over the cap a package ships ("A run cap a package ships", §16), and a release never touches it. 400 for anything but a positive number or `null`; 404 for no such workflow; publishes nothing |
| DELETE | `/workflows/:name`    | `{ ok, workflow }` — every version, metadata, schedules and run records; 409 while a run is in flight |

`?q=` is the sidebar's filter: the query is split into words and every word
must appear (case-insensitive) in the name, the category or the description.
Name hits rank first; otherwise the list keeps its order. Empty or absent
returns everything.

`publisher` is a provenance stamp. The builder's authoring
(`meta/publish-workflow`, the builder job's tool) stamps `ai` on every
workflow it writes a version of, and the stamp stays: a later publish that
carries none keeps it. There is no handover (`PUT /workflows/:name/publisher`
is gone, 2026-11-10): the builder publishes over any workflow but a sealed
one, without asking; every version stays, so a bad one is rolled back with
`PUT …/active`. Each version's `source` says which door wrote it (`agent`
for the builder); what a version may run under a host's `builder.reach` is
read from it.

`disabled: true` (`PUT /workflows/:name/disabled`, the Workflow flyout's
Disable) makes the workflow refuse every NEW run until a person enables it
again: `POST …/run` and `…/:version/run` answer `409` with `workflow '<name>'
is disabled: …`, and the same refusal is what `strut.run`, a `subflow` step
that calls it, `job/start` / `job/continue`, `run/launch`, `meta/run-workflow`,
the builder's `run_workflow` and the conversation wake get. A durable resume
(`POST …/resume`, boot's auto-resume) is refused too (`409`; auto-resume
reports the run skipped). Its schedules are HELD, not failed: a due fire
launches nothing and records no `lastFireError`, and `POST
…/automations/:id/fire` answers with the refusal. A run already in flight
finishes. Like `category`, it is workflow metadata: no version is published,
a publish keeps it, and a rollback does not change it. `400` when `disabled`
is not a boolean, `404` for an unknown workflow; a peer's request is refused
by the gate.

## 3. Run

| Method | Path                            | Body | Response |
| ------ | ------------------------------- | ---- | -------- |
| POST   | `/workflows/:name/run`          | `{ input?, params?, paramOverrides?, settings?, runId?, callback?, job?, title?, jobCallback?, mcp?, attachments?, conversation?, wake?, branch? }` | 202 `{ runId, callback?: true, jobCallback?: true, mcp?: true, attachments?: true, wake?: true }` |
| POST   | `/workflows/:name/:version/run` | same | same |
| POST   | `/conversations/wake`           | `{ session, source, end }` | 200 `{ wake: "launched" \| "capped" \| "none" }` |

| Field            | Meaning |
| ---------------- | ------- |
| `input`          | the run payload, validated against the workflow's `input:` block (unknown keys dropped); `{}` when omitted |
| `params`         | shallow-merged over the workflow's `params:` defaults for this run only. A `model` among them also reaches the jobs the run starts or continues (`job/start`, `job/continue`), so a conversation and its jobs run on one model |
| `paramOverrides` | `{ "<workflow name>": { … } }` — the same, per workflow, reaching subflows |
| `settings`       | `{ "<setting>": value }` — this run's level of the registered settings (`privacy`: `PRIVACY_SPEC.md` §10): over the workflow's `settings:` and the deployment's, under a step's `options.settings`. Not validated at launch (a bad value fails the step that reads it), not recorded on `run.start` (a durable resume runs without it), not handed to runs this run starts |
| `runId`          | your own id (unique within the workflow); default a millisecond timestamp, e.g. `"1790436489808"` |
| `callback`       | `{ url }` (http/https) — the result is POSTed there when the run settles; see `CALLBACKS.md`. Any other scheme is a 400 and nothing launches. Or `{ room: true }`: delivered to the launching actor's ROOM, a socket the client holds open (`GET /rooms`, §10; `CALLBACKS.md` §8) — 400 for a request that names no actor or carries the shared peer key |
| `job`            | the job to launch under (`plans/jobs.md`): an id you mint, the format of a session id (§9); a bad one is a 400 and nothing launches. Recorded on the run, handed to steps as `ctx.job` and to templates as `{{ $job }}`; `job/dir` gives the run the job's directory, and the callback resolves the output's `artifacts[]` into it (`CALLBACKS.md` §4). The run is also recorded on the job — `GET /jobs/:id` (§5) lists it |
| `title`          | the job's name (`plans/job-index.md`), recorded on the JOB, never on the run: the host's label for it, kept until a later launch carries another. 400 without `job` |
| `jobCallback`    | `{ url }` (http/https) — the JOB's live updates (`job.update`: a hold taken or let go, a check's evidence, a verify ended, a step's screenshot or walkthrough frame) are POSTed there as they happen, from every run under the job; see `CALLBACKS.md` §5. Kept on the job, never returned; the latest launch that carries one wins, `null` clears it, absent keeps it. With or without `job`, the jobs THIS run starts (`job/start`, `job/continue`) inherit it — an orchestrator turn's host hears every job it starts at one URL, each event naming its `job` and `runId`. 400 for another scheme. `{ room: true }` as for `callback` |
| `mcp`            | `[{ name, url, token?, headers?, toolFilter? }]` (`McpServer`, `src/core.ts`; at most 10) — YOUR MCP servers, the way back into you for this run's agents: every `agent` step gets their tools as `<name>_<tool>` unless it says `mcp: false`, and so do the jobs a turn starts (`job/start`, `job/continue`) and the runs it launches (`meta/run-workflow`) — never a peer. `url` is a Streamable HTTP endpoint (http/https); `token` is sent as `Authorization: Bearer <token>`, `headers` for any other scheme; `toolFilter` keeps those tools only (names or globs). `name`: letters, digits, `_`, `-`, unique. A bad entry is a 400 and nothing launches. The log records `mcp: [{ name, origin }]` only; the entries are kept beside it for a resume and returned by nothing. A server that cannot be reached when an agent starts is skipped, the agent going on without its tools |
| `attachments`    | `[{ name, mediaType?, data }]` (`src/ai/attachments.ts`) — files for the run's agents, the person's message's: `data` is base64 or a data URL, `mediaType` defaults from the data URL, else the extension. At most 10, 200 MB each and together, 5 MB an image (one over 10 MB from an app's page is `{ name, mediaType?, upload }`, sent in parts first with `app/upload`); a bad one is a 400 and nothing launches. Saved under the run's artifacts as `attachments/<name>` (`GET /artifacts/:runId` lists them) and put on every `agent` step's prompt after its text — an image or a PDF as a file the model sees (at most 15 MB of them a message), text and Word inline, anything else — or past that — announced by its path — unless the step says `attachments: false`, or lists the run's files it wants instead (`attachments: "{{ photo.attachments }}"`: a worker's photo, §22 "Files from a worker"); a sub-agent never gets them. `run.start` records `attachments: [{ name, mediaType, size, path }]`, never the bytes (the agent's transcript keeps what the model saw). An orchestrator turn hands a job the ones it needs by name (`job/start` / `job/continue` `attachments`; a name retyped with plain spaces where the file's has a no-break one, as a macOS screenshot's, still matches) — this message's, or one an earlier turn of its session carried (the turn log records them, `/sessions?id=`); not to a builder job on a peer |
| `conversation`   | a session id (§9; a bad one is a 400) — the conversation this run belongs to, for a job turn you launch yourself: when it ends, strut WAKES that conversation as it does for a job a turn started (`CALLBACKS.md` §9, `src/wake.ts`). Recorded on `run.start`; read wherever `startedBy.session` is (a proposal's conversation). The deployment's only: a peer's launch carrying it is a 403 |
| `branch`         | a Concept BRANCH's name (§5.7) — the run's Concepts are that branch's, the rest of the graph is live. A launch-level field like `job`, never in `input`: recorded on `run.start` and the summary, handed to steps as `ctx.branch`, kept by a durable resume, and every run this run starts is on it (`job/start`, `job/continue`, `meta/run-workflow`, `meta/run-step`, `run/launch`, the wake turn reporting on its job) and can name no other. A conversation stays on the branch its first turn ran on: an `agent` step's session whose first turn ran on another branch (or on main) fails the turn `session_branch:`. The deployment's only: 403 for any other scope, and a peer's launch carrying it is a 403 (a branch does not cross to another strut); a malformed name is a 400, a branch that does not exist a 404, and nothing launches. A run that names one dropped since (a resume, a wake) ends at once `no_branch:` |
| `wake`           | `true`: ASK strut to wake this run's conversation when a job ends — on a person's turn (`input.session`), the jobs it starts; on a job turn you launch naming a `conversation`, that job (`CALLBACKS.md` §9, `src/wake.ts`). Opt-in: a launch that does not ask is never woken, so a host that wakes on its own never gets two. `true` or `false` (else a 400); recorded on `run.start` as `wakeAsked`. A peer's is dropped (its turns are relays) |

**The wake.** A launch that asks (`wake: true`, with the deployment's
rights) of a conversation workflow — one whose template has `params.wake`,
the seeded `orchestrator` — on an `input.session`, or of a job turn naming a
`conversation`, answers `wake: true`: when a job of that conversation ends,
strut runs one more turn of it on its own (`CALLBACKS.md` §9). Every job turn's `run.end` then says what strut did
(`wake: "launched" | "capped" | "none"`), and the wake turn's carries
`wake: { job, runId }` — `{ proposal, runId, job? }` when what it woke on is
a card the person decided in that conversation (a proposal its turn or its
job made, §12). `POST /conversations/wake` is the same wake for a
job that ran on ANOTHER strut, whose `run.end` you heard on that strut's
room: `session` the local conversation, `source` the peer's id, `end` the
`run.end` as it came (a job's: `workflow` `job` or `builder`; anything
else, or a bad session or source, is a 400). Its Continue hands the
go-ahead to `@<source>`'s assistant. The deployment's only (403 to a peer).
`createStrut({ orchestrator: { wake: false } })` turns all of it off: no
`wake: true`, every job end `"none"`.

**A peer's launch** (the peer key, Auth) is narrower. The workflow — the
version launched, for `/:version/run` — must say `peer: true` at the top
of its YAML, else `403` (`workflow "x" is not open to peers`). It runs as
published: `params`, `paramOverrides`, `runId`, `settings`, `conversation` or `branch` in the body is a `403`
(`a peer launches a workflow as published — drop params`). And it runs in
a namespace of its own: its `job` is kept as `peer/<job>` (what
`run.start.job`, `ctx.job` and `GET /jobs/:id` say), and every agent
session the run opens is `peer/<id>` — a name a peer chooses never opens
a local job or a local thread. A peer's durable resume (§6) of a run it
launched is refused the same way when the version it would run does not
say `peer: true`.

A workflow that says `peer: person` takes only a person's credential
(`peer:person`, Auth); the peer key is a `403` (`workflow "x" is open to a
person's credential only`). `peer: true` takes both. A run a person's
credential launched records `peerPerson: true` beside `origin: "peer"` on
`run.start`, and opens the actor's OWN sessions as they are — `<actor>` and
`<actor>/…`, the thread the actor's host opens for them here too — and so
does a CONVERSATION it continues: a turn of a conversation workflow (one
with `params.wake`, the orchestrator) whose `input.session` is a
conversation the actor took a turn in, or a shared one (§9.1), under
whatever id it has — Hive's are bare. That run records `continues: <id>`
on `run.start`. Another person's conversation is a `403`
(`conversation_not_yours: "<id>" is another person's conversation …`),
and nothing launches. Every other id it names is still `peer/<id>`; its
`job` is still `peer/<job>`. Only the same person's credential resumes
such a run.

The run is **detached**: the 202 comes back before anything executes, the
run keeps going whether or not you stay connected, and every event is
appended to a log you can read or tail at any time (§4, §5). 404 when the
workflow or version does not exist.

Input is validated **inside** the run, so a bad payload is still a 202. The
run then ends at once with `status: "error"` and a message starting `Input
validation failed:` — its log holds a single `run.error` and no `run.start`.

```bash
curl -X POST http://localhost:3000/workflows/hello/run \
  -H 'Content-Type: application/json' \
  -d '{ "input": { "name": "World" } }'
# → 202 { "runId": "1790436489808" }
```

## 4. Follow a run

`GET /workflows/:name/runs/:runId/stream` is server-sent events. It replays
the log from its first line, then follows appends until the run's terminal
event, then sends one `done` frame and closes. The same request serves a
live run and a finished one (a finished run replays and closes at once), so
attaching late loses nothing. An append wakes the tail at once (the log is still re-read every 250 ms as the fallback), so a live reader — a voice agent following `reply.delta` events — hears each event within milliseconds.

```
data: {"ts":"…","runId":"1790436489808","path":"hello","type":"run.start","input":{"name":"World","pauseMs":3000},"workflowHash":"31054c203d38"}

data: {"ts":"…","runId":"1790436489808","path":"hello/greet","type":"step.start","stepType":"log","input":{"message":"Hello World!"}}

data: {"ts":"…","runId":"1790436489808","path":"hello/greet","type":"step.end","stepType":"log","output":"Hello World!","durationMs":1}

…

data: {"ts":"…","runId":"1790436489808","path":"hello","type":"run.end","output":"Bye World after 3000ms"}

event: done
data: {"runId":"1790436489808","status":"success","output":"Bye World after 3000ms"}
```

- Every unnamed frame's `data` is one event (§5.3), an agent session
  replaced by its `transcript` link.
- `done` carries `{ runId, status, output?, error? }` (`RunResult`), with
  `status` one of `success`, `error`, `cancelled`, or `waiting` when the run
  PARKED (§6.3): the tail closes there, and a wake appends past it. If the
  run has no summary yet (it was resumed and is still going) `status` is its
  live state instead.
- **A stale run's tail ends.** A log with no terminal event and no live
  process behind it — a run cut off by a crash that was not resumed — is
  replayed and then closed with `done { runId, status: "stale" }` rather
  than followed forever. Resume it (`POST …/resume`) and tail again.
- A resumed run appends past its old terminal event; a tail open at the
  time keeps following.
- **An unknown run id never errors.** With no log and no live run behind
  it, the tail closes at once with `done { status: "stale" }` (above) —
  it does not wait for a log to appear. Launch first, or check `GET
  …/runs/:runId`, before streaming an id you did not just get from a 202.
- `?skip=N` leaves out the first N events. SSE is never compressed and
  every event is its own frame, so for a big log read `GET …/runs/:runId/events`
  first (one gzipped response, §5) and tail with `skip` set to its length:
  the log is append-only, so the count is a race-free cursor. The tail still
  tracks the terminal event through the skipped ones — a `skip` past the end
  of a finished log sends just `done`. Not an integer ≥ 0 → 400.

```js
const es = new EventSource(`${BASE}/workflows/hello/runs/${runId}/stream`);
es.onmessage = (m) => console.log(JSON.parse(m.data));           // each event
es.addEventListener("done", (m) => { console.log(JSON.parse(m.data)); es.close(); });
```

## 5. Read a run

| Method | Path                                                   | Response |
| ------ | ------------------------------------------------------ | -------- |
| GET    | `/runs/active`                                         | every run executing in this server process, any workflow: `[{ workflow, runId, state, parentRunId?, job?, jobTitle? }]` — `state` a §5.2 live state, `parentRunId` on a nested run, `job` + `jobTitle` the job it was launched under and the launch's `title`. A `stale` run is not listed |
| GET    | `/workflows/:name/runs?limit=&before=`                 | array, newest first, ONE PAGE: `limit` runs (default 50, at most 500) older than `before` (a run id — the last row of the page before; omitted, the newest). A summary (§5.1) per finished run, `{ runId, workflow, status, job?, jobTitle? }` for one still going (§5.2 states; `job` + `jobTitle` as on `/runs/active`). Fewer than `limit` rows: there are no older runs (or ask for `limit + 1` to know without another request, as the web UI does). The cursor holds when that run has been deleted |
| GET    | `/workflows/:name/runs/:runId`                         | the summary (§5.1); a partial one (§5.2) while the run is going or if it died before finalizing; 404 only when there is no log at all |
| GET    | `/workflows/:name/runs/:runId/events`                  | every event, in order (§5.3). A run whose summary has `parts.log.evictedAt` and `parts.log.archive` (its log is in the run archive, docs/engine.md) is restored by this read; 503 `{ error }` when the bucket cannot give the log back, or when this strut has no archive configured. `parts.log.evictedAt` with no `archive`: `[]`, the log is gone |
| GET    | `/workflows/:name/runs/:runId/transcripts/<step path>` | one agent session as a bare array of AI SDK model messages; 404 if that step recorded none. For a step that continued a `session` (§9) this is its system prompt + THAT TURN; `?full=1` is the thread up to and including it (404 once the session is deleted). An app reads the same through `run/transcript` (§14.2) |
| GET    | `/workflows/:name/runs/:runId/artifacts`               | `{ workflow, runId, job?, artifacts: [{ id, kind, title, label?, summary?, url? \| content? \| error?, peer?, job?, path? }] }` — the deliverables the run's output declared, resolved as the run callback resolves them (`CALLBACKS.md` §4) — one tagged `peer` (another strut's, `strut/run-workflow`) as it came, its `path` in that peer's `job`, resolved by the reader against the peer; 404 until the run has a summary |
| GET    | `/workflows/:name/evidence[?runId=&limit=&before=]`   | what the checks said about the workflow's runs (§5.4) |
| GET    | `/artifacts/:runId`                                    | `{ runId, files: ["report.md", …], token? }` — what the run's steps wrote, and the run's **file token** (present when there is a secret to sign it: `STRUT_API_KEY`, else `STRUT_SECRET_KEY`): a `GET` of this listing or of any file under it with `?t=<token>` needs no key — the link form, worth this run's files and nothing else (an HMAC of the run id under the secret: no store, rotates with it). A `?t=` strut cannot vouch for is a 401 even on an open strut, so a host's gate may hand token-bearing reads through; 501 when the deployment has no artifact store |
| GET    | `/artifacts/:runId/<path>`                             | the file, content-typed by extension (unknown → `application/octet-stream`), with `X-Content-Type-Options: nosniff` and `Access-Control-Allow-Origin: *`; 404 for a path that is not a file (a directory: the listing is what names what is in it). A step wrote it, so everything but `video/*` and `audio/*` also carries `Content-Security-Policy: sandbox`: opened in a browser it has no origin, and only `text/html` read by its file token runs script (`sandbox allow-scripts`) — a page an agent built runs, and the one thing in its URL is that token; read with the key, or through a host's gate, it runs none. A host that frames or proxies artifacts must keep these headers |
| GET    | `/jobs?q=&workflow=&limit=`                            | `{ jobs: [{ job, title?, createdBy?, actors?, createdAt?, usedAt, busy?, repos?, workflow?, runs, holds, spentUsd?, budget? }], searchedSince?, actor? }` — `repos` the repositories its working copies are of, `host/owner/name`; — `workflow` is the one the job's newest TURN ran, `job` or `builder` (`JOB_WORKFLOWS`, `plans/builder-job.md` §2): what the job is, what `job/continue` launches next; — every job, newest-used first (`plans/job-index.md` §2), at most `limit`: the server reads records newest first and stops once it has `limit` (a filter reads further back to fill it, every record when nothing matches): `runs` and `holds` are counts, `busy` the run working in its directory now, `actors` everyone who launched a run under it (first seen first; `createdBy` is the head). `q` is the workflows' matcher (§2): every word must hit the title (the id, without one) or the title or summary of a current deliverable; with `limit`, the newest `limit` matches, title hits first. A search stops reading after 5 s (`JOB_SEARCH_BUDGET_MS`, src/job-index.ts) and answers with what it found: `searchedSince` is then the `usedAt` of the oldest job it read, and jobs used before it were not searched. `workflow` keeps the jobs with a recorded run of that workflow (a job from before its runs were recorded on it never matches). `mine=1` keeps the jobs whose `actors` include the request's actor — `actor` in the response is who the server took the request to be from (`resolveActor`); absent, `mine` lists nothing |
| GET    | `/jobs/:id`                                            | the job read back: `{ job, title?, createdBy?, createdAt?, usedAt, busy?, workflow?, spentUsd?, budget?: { usd, spentUsd, leftUsd }, holds: [{ id, kind, since, note?, url?, links? }], urls, repos, files, runs: [{ workflow, runId, at, parentRunId?, status, durationMs?, error?, sealed?, concepts?, details? }], sessions: [{ id, turns, …, busy? }], artifacts: [{ id, kind, title, summary?, url?, content?, runId, path? }], text?, claims? }` — `workflow` is what the job IS: the one its newest turn ran, `job` or `builder` (a run under the job of any other workflow is not a turn), the one `job/continue` launches next; `claims` is the job's ledger (§5.5), present only where the claims layer is on; `runs` newest first, `status` from the run's summary (without one, `running` while it executes and `stale` when a restart cut it off and it was not resumed — a thread turn the same); a run with a `parentRunId` is one a turn launched, not a turn; a sealed workflow's run shows `sealed: true` and nothing past its status; `concepts` are the Concepts a run read (§ conversation turns' `RunConcept`), and `details` a settled run's `TurnDetails` (§ conversation turns: model, effort, time, tokens, cost, calls per tool), for the runs the `threads` fold reads. `holds` are what the job keeps alive beyond a run (`plans/jobs.md` §6), each with a `url` when what it holds has an address and `links`, more addresses on it by name (a pod's other frontend); `urls` is the first hold of each kind that has one, then each hold's `links` by name, a name never taking a kind's place (`{ pod: "https://…", admin: "https://…" }`). `sessions` are the threads made under the job (a turn line's `job`, §9) or named after it. `artifacts` are the job's CURRENT deliverables — its successful top-level runs' `artifacts[]`, newest first, the first of each `id` winning, resolved as `…/runs/:runId/artifacts` resolves them, each with the run that last reported it and, for a file, its `path` in the directory (what `job/read` takes); `text` is the newest such run's `output.text`. `threads` (`plans/jobs-sidebar.md`, `src/job-threads.ts`) is the job's execution as a tree: every agent execution in its runs' logs — a `step.end` carrying `messages`, or an attempt of the core `agent` step — grouped by session into `[{ id, session, label, startedAt, updatedAt, turns, totals: { turns, usage, cost, toolCalls, context? } }]`, each turn `{ runId, workflow, path, stepType, label, at, durationMs?, status, turn?, session?, usage?, cost?, context?, toolCalls, transcript?, artifacts?, nodeCount, nodes?, spawned, peer? }` — `transcript` the §5 link (`?full=1` for a session turn), `artifacts` the run's declared deliverables on its last top-level turn, `spawned` the threads the turn caused (a sub-agent under its path, a child run it launched, a `strut/run-workflow` peer run with `peer: { id, workflow, runId, status }`), a run with no agent one turn of `stepType: "run"`. Chronological at every level. `?threads=0` leaves it out, `?nodes=1` adds each turn's touched graph nodes, `?limit=N` bounds the runs the fold reads (newest first; `omittedRuns` counts the rest). 404 for an unknown job |
| GET    | `/jobs/:id/claims`                                     | `{ enabled, job, claims: LedgerClaim[] }` — the job's ledger alone (§5.5): what the work must deliver and whether it does, as of its newest turn. `{ enabled: false, claims: [] }` without the claims layer; 404 for a job not on file |
| POST   | `/jobs/:id/verify`                                     | `{ claims?: [<claim id>], detach?: boolean }` (gated) → `{ job, key, runId, subjects, checks: [{ subject, path, claimId, checkId, lastVerify }], evidence, slots, costUsd, claims: LedgerClaim[] }` — verify the job NOW against its newest turn (`runId`): every check on every claim about the job fires, `manual` ones included, and evidence on an already verified turn is appended, not skipped; the ledger comes back with each check's `lastVerify`. `claims` narrows to ids; no body is every claim. `detach: true` answers 202 `{ job, started: true }` at once instead — each check's evidence and the pass's end reach the job's `jobCallback` (`CALLBACKS.md` §5), the ledger is `GET /jobs/:id/claims` after; a detached verify while one runs joins it. 404 for a job not on file, 409 without the claims layer |
| GET    | `/jobs/:id/updates?since=&wait=&limit=`                | `{ job, cursor, reset?, more?, updates: [{ event: "job.update", job, at, runId?, kind, url?, id?, title?, state?, detail? }] }` — the job's LIVE UPDATES (`plans/live-feeds.md` §1): the same `job.update`s a `jobCallback` receives (`CALLBACKS.md` §5), kept whether or not one is on file, for a reader that cannot be called (an app's page; the `job/updates` step is the same read). The newest state of each thing (`kind` + `url` + `id`), in the order they last changed, at most 200 per job, in memory. `since` is the `cursor` the last read returned — or `now`, only what comes after — and absent reads everything kept; `reset: true` says the cursor could not be honored (another process's: the server restarted, or the job dropped things past it) and everything kept follows — read again what you show. `wait` (ms, at most 55 000) holds the call while nothing is new; once something lands it answers a second later with whatever else landed by then, so a reader that asks again on each answer makes at most a call a second. `limit` caps `updates` (`more: true`, read again from `cursor`). Answers for a job with no record yet (a reader may start before the first run); 400 for a malformed id |
| GET    | `/jobs/:id/urls`                                       | `{ job, urls: { <kind or name>: "https://…" } }` — `GET /jobs/:id`'s `urls` alone (the first hold of each kind with an address, then holds' named `links`): what a host's side panel frames beside an app (a pod's app, plans/jamie-app.md §4), read from the job and never taken from the app's link. A member's session reads it (§13.1); 404 for no job, 400 for a malformed id. |
| GET    | `/jobs/:id/files`                                      | `{ job, files: ["plan.md", …], token? }` — every file in a job's directory (`job/dir`, `plans/jobs.md`), recursive, skipping the repositories checked out into it, and the job's file token, as `/artifacts/:runId` mints the run's; 404 for a job with no directory, 400 for a malformed id (percent-encode a `/`). |
| GET    | `/jobs/:id/files/<path>`                               | the file, served exactly like `/artifacts/:runId/<path>` — same content types, same headers, the job's token as `?t=` |
| PUT    | `/jobs/:id/budget`                                     | `{ usd: <dollars> \| null }` → `{ job, budget: { usd, spentUsd, leftUsd } \| null }` — the job's BUDGET (stadeum plans/experiments.md, "A budget on a job"): a cap on the model calls of the job and every run it starts (a trial's samples a run of it asked for, and their checks, included). Set, raised or lowered with a positive number of dollars, removed with `null`; anything else is a 400, never "no budget". Kept twice: at the gateway, where the Mothership puts a link of the job's own (run id `job.<encoded id>`, capped at the budget) between the delegation and each run's link, and each run's link no higher than what the job has left — so a call in flight past the budget is refused there; and by strut, which starts nothing more under a job whose recorded spend (`spentUsd`: what each top-level run that spends its budget cost, written on its record when the run settles, a step that failed after calling a model included; aieo's list prices) has reached it — a launch, `job/continue` included, fails `job_budget_spent: …`, a fixed line. A person's call: the deployment key or an admin's session, or a member who launched a run under the job (403 otherwise); no step can raise it. `GET /jobs[/:id]` show `spentUsd` and `budget`. 404 for no job |
| DELETE | `/jobs/:id`                                            | `{ ok: true, job, released: [<hold id>, …] }` — close a job (`plans/jobs.md` §6): every hold a tool registered on it (a pod) is released through its release step, then the repositories, the directory and the record are removed; runs, chats and sessions are records of their own and stay. 409 while a run holds the job; 500 and nothing removed when a hold will not release (the error names it — call again); 404 for a job with neither a directory nor a record |

### 5.1 Summary (`RunSummary`, `src/core.ts`)

```json
{
  "runId": "1790436489808",
  "workflow": "hello",
  "startedAt": "2026-09-26T15:28:09.808Z",
  "finishedAt": "2026-09-26T15:28:12.815Z",
  "durationMs": 3007,
  "status": "success",
  "input": { "name": "World", "pauseMs": 3000 },
  "output": "Bye World after 3000ms",
  "workflowHash": "31054c203d38",
  "stepCounts": { "log": { "success": 2, "error": 0, "lastAt": "…" }, "wait": { "success": 1, "error": 0, "lastAt": "…" } }
}
```

| Field          | Value |
| -------------- | ----- |
| `status`       | `success`, `error` or `cancelled`; `waiting` while the run is parked (§6.3) — not an end: `finishedAt` is when it parked, and a wake clears this summary |
| `waitingOn`    | with `waiting`: what it waits for, `["<prefix>:<id>", …]` |
| `input`        | as validated (defaults filled) — the raw body when validation itself failed |
| `output`       | the workflow's output, its last step's; success only |
| `error`        | `{ message, stack? }`; error only. A cancelled run has neither |
| `workflowHash` | content hash of the version that ran — what `GET …/versions` counts by |
| `stepCounts`   | executions per step type across the whole tree; a tool an agent called is `tool:<type>` |
| `totals`       | `{ modelCalls, usage, cost }` — what the run's model calls spent: the sum of its `step.end` events' fields of the same names (§5.3) and of its `step.error` events' (what a step spent before it failed, a retried attempt's too), sub-agents included, and a run a `meta/run-workflow` step waited on (so summing summaries counts such a child twice). `cost` is dollars at aieo's list prices, an estimate — not the gateway's bill. Absent when nothing called a model |
| `actor`, `principal` | who launched it and who is billed, when known |
| `automation`   | `{ id }` when a schedule fired it |
| `job`          | the job it was launched under (§3), when one was given |
| `branch`       | the Concept branch it ran on (§3, §5.7); absent on main |
| `origin`       | who launched it when it was not a person or an API call: `schedule`, `peer`, `app` (as on `run.start`) |
| `app`          | `{ name, version }` — the app it was launched for, with `origin: "app"` (§14.1) |
| `parts`        | where retention moved the run's parts (docs/engine.md "Retention", plans/retention.md): `{ log?: { archive?, evictedAt?, restoredAt? } }`. `evictedAt`: the log is not on this disk; with `archive` (`{ key, bytes, size, at }`) it is in the run archive and a read restores it, without it it is gone. `restoredAt`: when a read last brought it back. Absent: everything is here. A summary an older strut wrote with `logEvicted: true` + `evictedAt` is served in this shape |
| `crashed`      | `true` when the run died with its process and retention wrote this summary |

After a durable resume (§6.2) the summary describes the resumed execution:
`startedAt` is the resume's, and replayed steps are not counted again.

### 5.2 Partial summary (`PartialRunSummary`, `src/store.ts`)

Served for a run with no summary yet. `partial: true` is the discriminator;
never treat one as a result.

```json
{
  "runId": "1790436489808",
  "workflow": "hello",
  "partial": true,
  "status": "running",
  "eventCount": 4,
  "steps": { "greet": "Hello World!" },
  "startedAt": "2026-09-26T15:28:09.809Z",
  "input": { "name": "World", "pauseMs": 3000 },
  "lastEventAt": "2026-09-26T15:28:09.812Z",
  "lastEvent": { "type": "step.start", "path": "hello/pause", "ts": "…" }
}
```

| Field       | Value |
| ----------- | ----- |
| `status`    | the live state — `running`, `pausing`, `paused`, `cancelling` — or `stale`: no process is running it (it crashed, or the server restarted); resumable (§6.2) |
| `steps`     | the latest output of each finished top-level step, in completion order |
| `lastError` | `{ path, message, ts }` — the last `step.error` anywhere, where a dead run stopped |
| `lastEvent` | `{ type, path, ts }` — how far the log got |

### 5.3 Events (`RunEvent`, `src/core.ts`)

One object per line of the run's append-only log. Common fields:

| Field        | Value |
| ------------ | ----- |
| `ts`         | ISO time |
| `runId`      | the run |
| `path`       | `<workflow>` for run events — the whole name, slashes included; `<workflow>/<stepId>` for a step, nesting through subflows (`wf/sub/child`), `#n` for a loop or foreach iteration (`wf/each#2/review`), `NNN-<tool>` for a tool an agent called (`wf/review/003-agent`) |
| `type`       | below |
| `stepType`   | the step's type (`log`, `agent`, `tool:<name>` for an agent's tool call); bare even when the workflow pinned a version |
| `input`      | on `run.start` the validated payload; on `step.start` the resolved config (a subflow's child input; a foreach's items) |
| `output`     | on `run.end` / `step.end` / `step.replayed` |
| `error`      | `{ message, stack? }` on `run.error` / `step.error` |
| `durationMs` | on `step.end` / `step.error` |
| `transcript` | on an agent step's `step.end`: the URL of its session (the `messages` never ride in this response) |
| `nodes`      | on `step.end`: the graph nodes the step read or wrote, `[{ ref_id, node_type?, name? }]`, never truncated — on a graph step the workflow ran (`graph/graph-get`) and on one an agent called (`tool:graph_graph_get`) alike. Only nodes the caller NAMED (fetched, expanded, created, edited, moved): a search's hits and the neighbors or children a call listed are not in it. `name` is the node's label when it was touched. Absent when the step touched none |
| `toolCallId` | on a tool call's `step.start` / `step.end` / `step.error` (`stepType: tool:<name>`): the AI SDK's id for that call — the key to the same call's `tool-result` part in the agent's transcript (§5), which holds the full result where `output` here is a 1,500-char preview |
| `modelCalls`, `usage`, `cost` | on the `step.end` of a step that called a model — an `agent`, an `llm`, a sub-agent's or an llm's tool call (whose `output` here is a preview string) — or waited on a run that did (`meta/run-workflow`: that run's totals): how many calls, their tokens `{ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens }`, and their cost in dollars. Each spend is on exactly one event — an agent's own fields never include its sub-agents' — so a run's spend is their sum (the summary's `totals`). Absent on a step that called none |

| Type              | Meaning |
| ----------------- | ------- |
| `run.start`       | first line; carries `input`, `workflowHash`, `stepHashes` (custom step versions), `params` / `paramOverrides`, `actor` / `principal`, `origin` (`schedule` / `verify` / `peer`), `peerPerson` (a peer run a person's credential launched, §3), `continues` (the conversation a person's turn continues under an id not their own, §3), `automation`, `callback: { origin }`, `mcp: [{ name, origin }]`, `attachments: [{ name, mediaType, size, path }]`, `parentRunId` when nested, `startedBy` (a job a turn started), `conversation` (the launch's, §3), `wakeAsked: true` (the launch asked for the wake, §3), `wake: { job, runId, peer?, also? }` (a wake turn: the job run it woke on) |
| `step.start` / `step.end` / `step.error` | one execution; `step.error` is final, after retries |
| `step.retry`      | an attempt failed and another follows |
| `step.skipped`    | not run: its `when` gate did not match, or every step it depends on was skipped |
| `run.end`         | terminal, success; `output` |
| `run.error`       | terminal, failure; `error` |
| `run.cancelled`   | terminal, cancelled |
| `run.cancelling` / `run.paused` / `run.resumed` | control markers (§6); not terminal. `run.resumed` reopens a log after a terminal event and carries `stepHashes`, `callback: { origin }` and `mcp` like `run.start`; a durable one also `workflowHash` (the version the run continues on) and, when it moved the run onto another version, `changed` |
| `step.replayed`   | on resume: a finished step's journaled `output`, not re-executed |
| `step.parked`     | the step PARKED (§6.3): `on` is what it waits for. Not an error and not an end — a wake runs the step again, a new attempt. A container a parked step stopped (subflow, foreach, loop) parks too, `on` holding everything under it |
| `run.waiting`     | not terminal: every branch ended or parked, and some parked; `on` lists what the run waits for. The summary says `waiting`. A wake resumes the run: `run.resumed` with `woken: true` |
| `reply.delta`     | an `agent` step with `stream: true`: `{ path, call, text, reset? }`, a piece of the reply as the model writes it (schema mode: the answer's `text` field, from the `final_answer` call or the forced final-answer turn; no schema/finalAnswer: the assistant text), batched ~50 ms, `reset: true` when a new answer starts over what was said (a `final_answer` that starts after another in the same model step was refused is not an answer, and is not sent). Kept in the log; the events sink never sends it; UI panels and folds skip it. The SSE tail delivers an appended event within milliseconds. A consumer's rule: if a run ends with no `reply.delta` for the reply, use `output.text` |

`step.start.stepVersion: { version, hash }` records a pinned custom step's
version; `step.start.subflow: { workflow, version?, hash? }` the child a
subflow step resolved. Tool-call events inside an agent step have their I/O
truncated for the log; every other input and output is stored whole. A
step output over `STRUT_STEP_OUTPUT_MAX_BYTES` (8 MB as JSON) never reaches
the log: the step fails, its `step.error` naming the size, the cap and
where large data goes (a file under `ctx.services.artifacts`, its relative
path in the output); a tool call's result over it fails the call the same
way, the error text being the model's tool result.

### 5.4 Evidence (`RunEvidence`, `src/claims-authoring.ts`)

Every run of a workflow is checked against its claims (`plans/claims.md`):
the workflow's own and those of each custom step it executed. `GET
/workflows/:name/evidence` returns what those checks recorded, newest run
first and by step path within a run:

```json
{
  "enabled": true,
  "workflow": "clipper",
  "evidence": [
    {
      "claim": { "id": "…", "text": "end is after start" },
      "subject": { "kind": "step", "name": "clip/compute-times", "version": "<content hash>" },
      "verdict": "refutes",
      "content": "exit 1",
      "observedAt": 1790436490,
      "mode": "observed",
      "check": "…",
      "checkVersion": "exec",
      "run": { "name": "clipper", "runId": "1790436489808", "path": "clipper/times" }
    }
  ],
  "next": "1790436489808"
}
```

- `verdict` is `supports`, `refutes`, or `open`: an external check's
  question (`question`), still waiting on someone. `mode` is `observed` (a
  check measured it) or `asserted` (a model's or a person's word). `by`
  names who asserted it.
- `limit` counts **runs**, not rows (default 50, 1–200; out of range is a
  400). Only runs that produced evidence count. `next` is present when the
  page is full; pass it as `before` to get older runs. `runId` returns one
  run.
- `subject.version` is the version the run executed. A claim that was
  reworded later still shows the text its check tested.
- On a workspace without claims (the filesystem backend, `STRUT_CLAIMS=0`)
  the response is `{ "enabled": false, "evidence": [] }`.

### 5.5 A job's claims (`LedgerClaim`, `src/ledger.ts`; `plans/job-claims.md`)

A claim may be about a **job** — `{ kind: "job", name: <job id> }` on every
claim route and tool — and then states what the WORK must deliver ("the
settings page renders"), not how a template behaves. Its version is the
turn: evidence is about the job's newest top-level run, a later turn makes
it `stale`, and a check on a job is `manual` by default (`sample` is
refused) — it fires when the work agent calls `meta/verify-job` before it
reports, or when a person calls `POST /jobs/:id/verify`. `GET /jobs/:id`
carries the ledger as `claims`; `GET /jobs/:id/claims` serves it alone:

```json
{
  "enabled": true,
  "job": "j-1",
  "claims": [
    {
      "id": "…",
      "text": "the settings page renders",
      "status": "supported",
      "assertedOnly": false,
      "unverified": 0,
      "latest": {
        "content": "https://pod.example/settings: renders",
        "observed_at": 1792018615,
        "mode": "observed",
        "check": "…",
        "checkVersion": "probe/shot",
        "about": "1792018615451",
        "locator": { "url": "/jobs/j-1/files/shots/j-1.png", "file": "shots/j-1.png" }
      },
      "checks": [
        { "id": "…", "name": "shot", "lastVerify": { "ran": true } },
        { "id": "…", "name": "eyes", "external": true, "lastVerify": { "planned": "<evidence id>" } }
      ]
    }
  ]
}
```

- `latest.about` is the TURN the verdict is about (a run id); `locator` is
  what the check pointed at — a screenshot the job's files serve (`GET
  /jobs/:id/files/<path>`), an endpoint's url.
- `lastVerify` is per check, from the latest pass: `{ ran }`,
  `{ skipped: policy | budget | cannot-launch | superseded | denied, reason? }`
  — `superseded` is a verify of a turn that is no longer the newest; nothing
  about a job is backfilled — or `{ planned: <evidence id> }`, an external
  check waiting on a person.
- A person answers an external check, or vouches, with `POST
  /claims/:id/evidence { job, runId, supports, content, slot? }` (gated):
  `runId` must be one of the job's turns, else 400; an open slot on that
  turn is filled, otherwise a new asserted evidence is written. A
  refutation on the newest turn wins over every instrument until the turn
  moves.

### 5.6 A Concept's claims

A claim may be about a **Concept** — `{ kind: "concept", name: <the
Concept's exact name> }` on every claim route and tool — and then states
what a piece of work that opened that page must look like ("a plan has a
rollout section"). Every WORK that opened the page is checked against it,
once, when the work is done.

- **A work** is a root run and every run it caused: a child run it waited
  on (`run.start.parentRunId`), a job a turn started (`startedBy.runId`),
  a turn strut ran to report on a job (`wake.runId`), and on. A person's
  message to the orchestrator is the usual root. A run started with
  `run/launch`, an automation's fire, a host's launch and another strut's
  run start works of their own. The work is **done** when every run in it
  ended (not `waiting`) and no wake is still on its way for a job in it;
  until then nothing about it is judged. A work of one run is judged when
  that run ends, as it always was.
- **Opened** means its page was read with `graph/graph-get` by one of the
  work's runs: a workflow's own step (`context/concept` is one) or an
  agent's tool call. A run that wrote the Concept, listed it, or never
  read it is no observation of it.
- **Its version** is a hash of what that read returned: the page's name,
  description and docs, and the name and description of each Concept under
  it. The run's log records it (`step.end.nodes[].version`), evidence is
  about that version, and the claim reads `stale` once the page, or the
  line a child shows in it, changes. A page the work's runs read at
  different versions (it was edited while the work went on) is observed at
  none of them.
- **Its check** reads the work's ROOT run as a workflow's check does
  (`{{ input.input }}`, `{{ input.output }}` or `{{ input.error }}`,
  `{{ input.params }}`, `{{ input.runId }}`), and beside it
  `{{ input.concept }}`, `{{ input.concepts }}` (every page the work
  opened, by name), `{{ input.dir }}` (the root's files: its job's
  directory, else its artifacts), `{{ input.job }}` and `{{ input.work }}`
  (each run in order: `n`, `workflow`, `runId`, `cause` — `{ kind: child |
  job | wake, of: [n] }` — `job`, `status`, `concepts`, `files`, the label
  of its folder in `work.files`, and what it `delivered`). A check that
  does not apply to the work returns no `supports`, and nothing is
  recorded. The standard check (`concept-check`) reads each run's request
  and result and may open the work's files: read only, those folders alone.
- **Evidence** is sourced to the root run (`run.path: "concept:<name>"`).
- **A page that was not opened** is caught one level up: put the claim on
  the page that lists it, with a check over `{{ input.concepts }}`.

- **On a Concept branch** (§5.7) the claims are the same ones, shared:
  a work whose root ran on a branch opened the branch's page of that name,
  and is judged by main's claims on it. Its evidence carries the branch
  (`source.context.branch`), and a Concept's status is read per side —
  main's from the works run on main, a branch's from the works run on it
  since it was made, at its own page's version — so a trial on a branch
  never moves main's status.

`GET /claims?kind=concept&name=Planning` lists them, each status main's;
`&branch=<name>` reads each on that branch instead (the response then
carries `branch`; a branch with no page of that name reads `stale` or
`unknown`; `branch` with another kind is a 400). `GET
/workflows/:name/evidence` carries a run's, with `subject: { kind:
"concept", name, version }` and `run.path: "concept:<name>"`. `when:
publish` is refused.

Who may write one is decided by the door, not by the author. The routes
in this section may. The doors of ordinary work may not: the builder's
claim tools and the `meta/*` claim steps do not take the kind, and are
refused on every write to such a claim (the claim, its checks, attaching
and detaching). Runs launched from those doors are still checked against
these claims.

### 5.7 Concept branches (`src/branches.ts`; `plans/concept-evals.md` items b–e)

A BRANCH is a named copy of the Concept pages, in a graph namespace of its
own (`branch-<name>`), that a run is pointed at with the launch's `branch`
(§3). In a run on a branch the Concepts are the branch's — a Concept by
name (`graph/graph-get`, `context/concept`, `knowledge/page`), the Concept
hits of `graph/graph-search`, `graph/find` and `graph/resolve`, and a
Concept written — and everything else is the live graph. A write to a live
Concept, anything else written into the branch's namespace, and an edge
between a branch page and anything off the branch are refused; raw queries
(`graph/query`) are off; the `automation/*` steps do not schedule. Main never
sees a branch: no read that names no namespace returns its pages, and the
history's `main` records none. Where the history is on (`<dataDir>/history.git`,
read through the `history/read` step; docs/knowledge.md "History"), each
branch is also a GIT BRANCH of its name in it: made from `main`'s commit
at the create (the live tree, snapshotted first), holding `main`'s tree with
`concepts/` the branch's own pages, and committed to when a run on the branch
(or a proposal applied on it) writes a page; a type it writes is the live
graph's and goes to `main`. The deployment's only: every route here is a 403
for any other scope, and a 404 on a strut with no graph workspace.

| Method | Path               | Body | Response |
| ------ | ------------------ | ---- | -------- |
| GET    | `/branches`        | — | 200 `{ branches: ConceptBranch[] }`, by name |
| POST   | `/branches`        | `{ name, from?: "main" \| "empty" }` | 201 `ConceptBranch` |
| DELETE | `/branches/:name`  | — | 200 `{ name, pages, kept? }` |
| GET    | `/branches/:name/compare?concept=\|tree=&scope=node\|tree&works=&includeSealed=` | — | 200 `KnowledgeCompare` |
| POST   | `/branches/:name/merge` | `{ dryRun?: boolean }` | 200 `MergeResult` |

`ConceptBranch` is `{ name, namespace, createdAt, createdBy?, from, pages,
links }`: `from: "main"` (the default) copies every live Concept of the
graph's own namespace and the `PARENT_OF` edges among them — `pages` and
`links` count them — and `"empty"` copies nothing. A copy carries the
page's attributes and docs, never its source stamp (`unique_source_id`):
nothing reads it as a seeded or a package's page. `name` is lowercase
letters, digits, `-` and `_`, a letter first, at most 56, and never `main`,
the history's own branch (400 otherwise); a name in use is a 409. `DELETE`
removes the branch's pages and its record (`pages`: how many); 409 while a
run on it is in flight here, 404 for no such branch. A parked run on a
dropped branch ends `no_branch:` when it is woken. `kept` is `{ ref, commit
}`: where the history keeps the branch's git branch, `refs/dropped/<name>/<time>`
(what its runs last wrote committed first), so the name is free again and
what was tried still reads by its commits; absent with no history.

CLAIMS FOLLOW A PAGE ONTO A BRANCH (`plans/concept-evals.md` item d): the
claims on a Concept (§5.6) are shared, and a work whose root ran on a
branch is judged by them on the branch's page of that name. Its evidence
carries the branch, and a Concept's status is per side (`GET
/claims?…&branch=`). In a run on a branch, `knowledge/add-claim` writes a
claim on main's page of that name (refused for a page the branch alone
has) and `knowledge/add-evidence` records a person's word about the run it
cites, on that run's branch.

`GET /branches/:name/compare` sets main against the branch over the same
claims: one Concept (`concept`), a tree (`tree`: its root's name, the root
and every Concept under it on main), or, with neither, every Concept that
carries claims; `scope` (`node | tree`, default `node`) selects each
Concept's own `version` vs the whole subtree's `treeVersion` — an eval's
measure, which trial runs record; `works` (1–50, default 10) is the most works
listed on each side of a claim; `includeSealed=true` (admin auth required)
includes sealed Claims. `KnowledgeCompare` is `{ branch, concept?, tree?,
scope, claims, totals, cases, suite }`. Each of `claims` is `{ concept, id,
text, sealed?, changed, main, branch, outcome, p, shareDelta }`: `changed`
when the branch's version differs from main's; `main` and `branch` are each
`{ version?, status, supports, refutes, count: { passed, judged, low },
works }` (`low` is the one-sided 95% Clopper–Pearson lower bound, `null`
when `judged === 0`); `outcome` is `better | worse` only when two-sided
Fisher exact `p < 0.05`, `same` when both sides are measured and `p >= 0.05`,
`unmeasured` while a side has none. `totals` is `{ better, worse, same,
unmeasured, main: { supports, refutes }, branch: { supports, refutes } }`.
`cases` reports per-`TestCase` fractional `pass_rate` (`{ caseId, workflow,
name?, main: { runs, passed, judged, mean_pass_rate }, branch: { … } }`)
and `suite` reports `{ main_pass_rate, branch_pass_rate, delta, passed_main,
judged_main, passed_branch, judged_branch, runs_main, runs_passed_main,
runs_branch, runs_passed_branch, p }` (unweighted mean across measured cases;
`p` the two-sided Fisher exact over the case runs, a run passing when every
verdict on it did). 404 for no such branch,
400 for an invalid `scope` or a tree main has no root of, 409 where the claims
layer is off. The same read is the `knowledge/compare` step.

`POST /branches/:name/merge` (`src/branch-merge.ts`, item e) applies what
the branch changed since its fork onto main — `base..<name>` under
`concepts/` in the history: pages edited, added or removed, and their
`PARENT_OF` links (a page's `parents`) — then drops the branch as `DELETE`
does. A person's act: made at once. `MergeResult` is `{ branch, base, head,
main, landed, proposed, skipped, notes?, commit?, dryRun?, dropped? }`:
`base` the fork point, `head` the branch's last commit, `main` main's commit
the merge read; `landed` the ordinary pages, each `{ name, path, change:
"added" | "edited" | "removed" }`, on main at once as ONE commit (`merge
<name>`, `commit`); a page whose text comes FROM GIT (main's node carries a
seed or a package stamp: one strut or a package ships) is never changed by
a merge — `proposed` is one `knowledge/write-pages` proposal per writable
checkout, `{ checkout, proposal, url, pages: [{ name, change }] }`, where
`checkout` is `strut` (dev mode, `STRUT_DEV_CONCEPTS=1`) or a package opened
here as a repo (§16), and `skipped` the rest, `{ name, change, source, why
}` (`source`: `<set><file>`, where its text comes from). A page the branch
ADDS is ordinary, even under a page from git. `notes` names a link not
written (a parent main has no page of). `dropped` is the drop's answer.
`dryRun: true` answers what it would do (`proposed` without ids), writes
nothing and keeps the branch. 409 `{ error, conflicts }` when main changed
one of the same pages since the fork (`merge_conflict:`, naming them;
nothing is merged — run the trial again on a fresh branch; a page only main
changed stays as it is, and both ending the same is no conflict); 409 while
a run on the branch is in flight, for a branch made `from: "empty"`, and
where the history is off (`merge_needs_history:`); 404 for no such branch.
The branch's evidence stays on the branch: main's new page versions start
unmeasured. The same merge is the `knowledge/merge` step (granted to
nothing; an eval workflow's door), whose `review: true` makes it a proposal
of that step an admin accepts first. Accepting a `knowledge/write-pages`
proposal (`POST /proposals/:id/decide`, an admin's) writes each page's file
into the checkout in the form its seeder or install reads and reloads it
from there; its result is `{ checkout, dir, written, removed, reloaded,
next }`.

### 5.8 An app's claims (`src/journeys/claims.ts`; `plans/journey-claims.md`)

An app's claims are its JOURNEYS: one per file of its live version's
`journeys/`, the file's `claim:` its text, its one check `app/journey {
app, journey, version: "{{ input.version }}", mode: "{{ input.mode }}" }`
(policy `manual`), the speaker the app's publisher. They are recorded at
boot, after each publish and before each play; a journey whose file is
gone, or whose `claim:` or name changed, retires its claim. No door
writes one: `GET /claims?kind=app&name=<app>` reads them (`ClaimListing`),
and the writes in this section do not take the kind.

A play is evidence ABOUT the app version it played (`StrutAppVersion`)
and sourced to it, with `source.context: { path: "app:<name>#<n>", mode,
job?, checkVersion, checkRun? }` — the n-th play of that version, so the
newest decides — and the walkthrough as its locator (`latest.locator: {
url, file }`). Status, on the live version: `supported`, `refuted`,
`stale` (the newest play was of an earlier version), `unknown`. A play
that never reached the app (the throwaway strut or browser did not
start, the live-data guard, free mode with no recorded answer) writes
nothing: the check returns `{ notEvaluated }`.

Played by `app/verify` (the `journeys` workflow), read by `app/claims`
(§ steps). Each answers a journey's claim as a row: `{ journey, claim,
id?, status, verdict?, walkthrough?, at?, asserted?, played?, notPlayed? }`.
A deliverable `{ kind: "claims", app }` hands an app's claims over (strut's
own app draws them).

### 5.9 A node's claims (`src/journeys/claims.ts`; `plans/workspace-journey-claims.md`)

A NODE a package keeps (e.g., `Workspace/stadeum` or `EnvTask/sample-1`) is a
subject too, `{ kind: "node", name: "<Type>/<name>" }` — the live node of that
graph type with that `name`; strut names no such type and never takes one of
its own (`StrutApp`, `Concept`, `Claim`, …): `GET /claims` and `POST /claims`
answer 400, and `journeys.web` refuses it before anything is played.

Two doors write and verify a node's claims:
- **Journeys:** a package's step calls `ctx.services.journeys.web({ …, node: {
  type, name } })`, recording each journey as a claim (external check named by
  file, `manual`, `yaml`) and each result as Evidence (`recordNodePlay`).
- **Executable node claims:** `POST /claims` (`subjects: [{ kind: "node",
  name }]`), `POST /claims/:id/{attach,detach}`, and the `node/add-claim` step
  dynamically register `Claim —ABOUT→ <Type>` and `Evidence —ABOUT→ <Type>` on
  first write. `POST /nodes/:type/:name/verify` (gated; supports slashed names,
  body `{ version, input, claims?, explicit? }`) and the `node/verify` step run
  the node's executable Checks and record Evidence `ABOUT` the node with
  `SourceContext.version = version` and `HAS_SOURCE → StrutRun` of the
  verifying run. Both `node/add-claim` and `node/verify` are fenced per package
  (`src/packages/fence.ts`, `upstream.graphTypes`) to graph types declared in
  the calling package's `graph/*.yaml`.

`GET /claims?kind=node&name=<Type>/<name>` reads them (`ClaimListing`; sealed
claims require admin auth + `?includeSealed=true`, same on `GET /claims`,
`GET /workflows/:name/evidence`, and `GET /branches/:name/compare`).

A play or verification is evidence ABOUT the node itself, sourced to the run
that played or verified it (`StrutRun`), with `source.context: { path, version,
commits?, mode?, job?, checkVersion?, checkRun? }`. The node's active version
is the newest any of its evidence recorded, so status is `supported` or
`refuted` on it, `stale` once a later verification saw another version without
the claim, or `unknown`. A result that never reached the app (step 0) writes
nothing.

Read by `journeys/claims { type, name }` → `{ node, journeys: rows }`,
the rows of §5.8. A deliverable `{ kind: "claims", node: "<Type>/<name>" }`
hands them over (strut's own app draws them).

### 5.10 Sealed claims (`SEALED_CLAIMS_NAMESPACE = "sealed"`)

An eval's claims. `sealed: true` stores the `Claim`, its `Check`(s), and its
`Evidence` (plus their edges) in the reserved `"sealed"` namespace (`editClaim` /
`addCheck` / `editCheck` inherit it; `TestCase` stays in the default namespace).
Who decides is the caller, never a parameter or a budget: `POST /claims` takes
`sealed: true` with a full-scope key; `knowledge/add-check` and `node/add-claim`
take it from strut's admin page or a step of a workflow `sealed: true` (a
harness), and a `claims:` block only in such a workflow's own YAML — never from
an agent's tool call, a trial's run, an ordinary workflow, a package's files or
the meta surface's tools. The same callers read them: `GET /claims`,
`GET /workflows/:name/evidence`, `GET /branches/:name/compare` and
`POST /nodes/:type/:name/verify` with `?includeSealed=true` and a full-scope key,
and `knowledge/{checks,compare,claims}` and `node/verify` for the admin page or a
sealed harness; every other caller's answer leaves them out (a verify still runs
them). Ordinary `graph/*` reads leave the `"sealed"` namespace out and refuse it
named. Raw Cypher (`graph/query`) is refused only in an eval's runs (a trial, a
job that runs trials on claims sealed ones judge) and to a reader whose
`graphReaders` list does not name `"sealed"`.

## 6. Control a run

### 6.1 Live: cancel, pause, resume

| Method | Path                                      | Response |
| ------ | ----------------------------------------- | -------- |
| POST   | `/workflows/:name/runs/:runId/cancel`     | 202 `{ ok, runId, state }` |
| POST   | `/workflows/:name/runs/:runId/pause`      | 202 `{ ok, runId, state, quiesced }` |
| POST   | `/workflows/:name/runs/:runId/resume`     | 202 `{ ok, runId, state, resumed: "in-memory" }` |

404 when there is no such run; 409 when it is not live — already terminal
(`Run already terminal (success)`), `stale`, or `waiting` for pause and
resume-in-memory; 403 for a peer (Auth) on a run no peer launched, here and
in §6.2. A `waiting` run (§6.3) can be cancelled: 202 `{ ok, runId, state:
"cancelled" }`, at once.

Control is **cooperative**. A request marks the run (`run.cancelling`,
`run.paused`, `run.resumed` in the log) and takes effect at the next
boundary: between steps, between loop or foreach iterations, between retry
attempts, between an agent's tool calls. A step already executing finishes
first — cancel a workflow inside a 20 second `wait` and it stays
`cancelling` for up to 20 seconds, then finalizes as `cancelled`. `state`
is what the run is doing now (`pausing` → `paused` once every branch has
reached a boundary, which `quiesced` reports). Cancel and pause apply to
the whole tree: every nested run launched under this one.

A step that never returns would hold a cooperative cancel forever. For that,
`POST …/cancel` with body `{ "force": true }` also stops waiting on every step
in flight in the tree: the run finalizes as `cancelled` at once. The stuck
step's code is abandoned, not killed — whatever it holds (a subprocess, a
socket) stays until it dies or the process restarts. An agent step's session
is let go when the run ends, so the thread's next turn can start; the
abandoned turn, should it ever finish, commits nothing. The same `force` is on
the `run/cancel` step, the chat builder's `cancel_run` tool, `useCancel`'s
`cancel(workflow, runId, force?)`, and the UI's **Force cancel** button, which
replaces Cancel while a run sits in `cancelling`.

### 6.2 Durable: resume a dead, failed or cancelled run

`POST /workflows/:name/runs/:runId/resume` with no live run replays the
log's journal — every finished step's output, as `step.replayed` events,
at zero cost — and re-executes from the first incomplete step, appending
to the **same** log under the same id.

| Body                  | Effect |
| --------------------- | ------ |
| `{}`                  | resume a `stale`, `error` or `cancelled` run, on the version it executed |
| `{ "from": "<path>" }` | re-run a **successful** run from that step (it, its dependents and later iterations are dropped from the journal); `from` on a live run is a 409 |
| `{ "version": "active" }` or `{ "version": "v5" }` | resume onto THAT version, so a fix to the workflow reaches the run: every top-level step that changed between the run's version and this one (config, type, dependencies, `when`, options, a `params` default it reads; all of them when `settings` changed) re-runs with everything downstream, the rest replays. Combines with `from`. On a live run, a 409 |
| `{ "force": true }`   | resume even though the workflow's content changed since the run started and no stored version matches (with `version`: replay into it without comparing) |

Response: 202 `{ ok, runId, resumed: "journal", replaying: <n>, version?,
changed? }` (`version` when a stored version is what runs — the run's own
by its hash, or the one named; `changed` the top-level steps that re-run
because they changed in it). The log's `run.resumed` records the same
`changed` and the version's `workflowHash`, which a later resume goes back
to. 400 for a successful run without `from`, or a `version` that is not a
non-empty string; 404 unknown run or version; 409 when the log has no
`run.start`, when a resume is already in flight, when the workflow changed
and no stored version matches the run's hash (pass `force`), or when a
`version` is named and the run's own version is no longer on record (pass
`force`, or `from`); 413 when the
run's log is over `STRUT_RESUME_MAX_LOG_BYTES` (64 MB) — refused by its
size, never read (`{ error: "run log is 139.0 MB (…), over the 64.0 MB (…)
resume cap (STRUT_RESUME_MAX_LOG_BYTES) — not loaded" }`); boot-time
auto-resume skips such a run the same way.

### 6.3 Parked runs: a run that waits

A step may PARK the run (`ctx.park("<prefix>:<id>")`, src/park.ts): it, and
every step that depends on it, waits for something outside the run — a
person's answer. Other branches run to their end; then the run leaves
memory as `waiting` (`run.waiting`, a summary with `waitingOn`). It holds
nothing in the meantime: no controller (`GET /runs/active` does not list
it), no `run.end` callback, no room message, no verify pass or graph
projection — those come at its real end. A scheduled workflow's next fire
is not held back by it.

Whatever the step parks on is a SOURCE, registered in the process under its
prefix (`strut.parking.register(prefix, { settled, cancelled? })`, which
returns `{ wake(workflow, runId) }`). When what it waits for happens the
source wakes the run: a durable resume (§6.2) under the same id, its
`run.resumed` marked `woken: true` — every finished step replays, each
parked step runs again from the top and finds its answer, and the run goes
on (or parks again on what is still open). Wakes for one run within a
second are one resume (`createStrut({ wakeDelayMs })`); one that arrives
while the run is live is applied when it next parks or ends; one during a
drain waits for the drain to lift. After a run parks, each source is asked
whether its target already settled, so no wake is lost; and strut keeps the
waiting runs on file (`<dataDir>/parking/`), so a source's registration at
the next boot wakes what settled while no process listened. A wake is not
counted by the boot crash-loop guard. A park fails the step instead, as an
ordinary error, where nothing could wake the run: a prefix no source
registered, a single-step run (§7), a FREE public run (a priced one waits,
§17.4), an agent's tool call.

| Request on a `waiting` run | Effect |
| --- | --- |
| `POST …/cancel` | 202: finalized as `cancelled` at once (`run.cancelled`, the summary, its `run.end`); each source is told |
| `POST …/resume` `{}` | wakes it now; parked steps run again and wait again if nothing answered them |
| `POST …/pause` | 409 |

## 7. Run one step

`POST /steps/:type/run` `{ config?, input?, params?, cassette?: "record" |
"replay", cassetteName?, keep? }` runs a single step in memory and returns
`{ runId, status, output?, error?, events, recorded?, kept? }`
(`RunStepResult`): its events at `__run_step__/<type>` (slashes as dots:
`__run_step__/clip.shout`), `recorded` the number of service calls a
cassette captured. The run is kept (`kept:
"step:<type>"`, readable under that key) only with `keep: true` or when
the step has claims. 404 for an unknown type.

## 8. Steps, automations, health

| Method | Path                            | Description |
| ------ | ------------------------------- | ----------- |
| GET    | `/steps`                        | every step type: core, lib and workspace custom, with its source tier — `{ core: [{ type, source, description?, secrets?, effect?, sealed? }], workspace }`. `sealed: true` marks a step sealed by its own def (a grader: another strut's read tools refuse its runs, src/peer-reads.ts). `secrets` names the secrets the step can take its credential from when its config passes none (it works when any one is set) and `effect` is `read` or `write` (does running it change anything outside the run); each is absent when the step does not declare it, or declares it malformed — treat a missing `effect` as `write` |
| GET    | `/steps/:type/schema`           | Zod-derived field descriptors for a step's config |
| GET    | `/steps/:type/source`           | source code |
| GET    | `/steps/:type/versions`         | a custom step's versions + active id |
| GET    | `/steps/:type/version/:version` | archived source for one version |
| PUT    | `/steps/:type/active` | `{ version }` — switch the active version; rebuilds the registry |
| POST   | `/steps`              | `{ name, code, description?, publisher? }` → `{ version, changed }`; content-hash idempotent |
| DELETE | `/steps/:name`        | delete a custom step |
| DELETE | `/steps?publisher=X`  | delete every step a publisher owns |

Automations launch a workflow on a schedule; the trigger grammar is in
`SPEC.md` §12.1 and `plans/automations.md`. A scheduled run is an ordinary
run whose `run.start` and summary carry `origin: "schedule"` and
`automation: { id }`. An automation's optional `callback: { url }` gets each
fire's `run.end`, as `POST …/run { callback }` does; the URL is the host's
credential, kept in a file of its own (never the deployment's secrets, which
steps read), so every read shows `callback: { origin }` only.

A PACKAGE's schedule (`schedules:` in its `strut.yaml`, `docs/packages.md`)
is an automation like any other, on the package's workflow, with
`package: "<publisher>/<name>"` on it and the id
`packageAutomationId(package, name)` (`a-` and the first 8 hex of the
sha256 of `<package>\n<name>`), the same on every box. Strut makes it at
install, follows each release, and drops it at uninstall: no route makes it.
When it runs, its `name` and its `input` are the package's; `enabled` is the
admin's, and a release keeps it.

WHOM A FIRE RUNS AS (`runsAs`, `src/workspace.ts`; stadeum
`plans/software.md` §5, item 15): a run nobody launched acts as the OWNER of
the workflow it runs, with their secrets and on their bill, and as nobody
else. The owner is whoever brought the workflow in as a person — their
install, their subscription (below), their publish — or whom an admin gave
it to (`PUT /workflows/:name/owner`, `POST /actor/claim`); a release keeps
it. `run.start` carries that `principal` and no `actor`. With no owner, a
package's schedule launches nothing — and so does any automation where the
deployment requires someone to bill (`STRUT_MOTHERSHIP_REQUIRED`) — a 400
from `…/fire` and `lastFireError` on the list, beginning `nobody to run as:`
and saying what to do. The list says both before anything fires:
`runsAs`, the person its fires run as, and `nobodyToRunAs`, that refusal.
An automation a person made, on a box that bills nobody, still runs as
nobody when its workflow has no owner.

A SCHEDULE FOR EACH PERSON (a package's `each: <SECRET>`, below): a fire
launches one run for each person who holds that secret as their own
(`PUT /actors/:actor/secrets/:name`; the deployment's value is nobody's),
as that person, not as the owner: their secrets, their bill, `principal` on
`run.start`. Each person's `last` is their own last successful run of it,
and a person whose previous run is still going is skipped while the others
run. With nobody holding it a fire launches nothing, and that is no error.
The record carries `each`; the list shows `people`, how many hold it now,
in place of `runsAs`. `enabled` covers every person's runs.

```jsonc
// GET /automations → automations[], a package's schedule on a workflow nobody owns
{ "id": "a-1c2d3e4f", "name": "check", "package": "acme/code", "workflow": "acme/code/check", "enabled": true, "…": "…",
  "nobodyToRunAs": "nobody to run as: the package acme/code's schedule \"check\" runs as the owner of the workflow \"acme/code/check\" — whoever brought it in as a person (their install, subscription or publish), or whom an admin gave it to — and it has no owner, so nothing ran. An admin gives it one (PUT /workflows/acme%2Fcode%2Fcheck/owner { \"owner\": \"<actor>\" }) or a person claims it (POST /actor/claim), and it runs as them, with their own secrets." }
// … and once it has one
{ "id": "a-1c2d3e4f", "name": "check", "package": "acme/code", "…": "…", "runsAs": "alice" }
// a schedule for each person
{ "id": "a-7a8b9c0d", "name": "reply", "package": "stadeum/gmail", "…": "…", "each": "GOOGLE_TOKEN", "people": 3 }
```

| Method | Path                                      | Description |
| ------ | ----------------------------------------- | ----------- |
| GET    | `/automations[?workflow=]`                | `[{ …automation, summary, nextRunAt, lastRun, running, lastFireError?, runsAs?, nobodyToRunAs?, people? }]` (`AutomationView`, `src/scheduler.ts`) — `…automation` is `{ id, name, enabled, trigger, input, callback?: { origin }, package?, each? }`. With `each`, `lastRun` and `running` are any person's |
| POST   | `/automations/preview`                    | `{ trigger }` → `{ summary, next }` (the next five fires); writes nothing |
| POST   | `/workflows/:name/automations`  | `{ name, trigger, input?, enabled?, callback?, id? }` (`id`: normally minted, `a-<8 hex>`; a taken one is 400). A trigger with no fire to come (a one-off in the past) is 400 here and on PATCH. No body sets `package` |
| PATCH  | `/workflows/:name/automations/:id` | any subset; `{ enabled: false }` pauses; `{ callback: null }` clears the callback. On a package's: `enabled` alone — a `name`, `trigger`, `input` or `callback` that would change it is 400 `"<name>" is the package <package>'s schedule: …` |
| DELETE | `/workflows/:name/automations/:id` | remove. A package's is 400 (`… made again at each release: pause it, or uninstall the package.`) |
| POST   | `/workflows/:name/automations/:id/fire` | run now → 202 `{ runId }`; with `each`, 202 `{ runIds }`, one for each person it ran for (`[]` when nobody holds the secret); 409 while its previous run is going (with `each`: everyone's); 503 while draining (§8.1); 400 with the reason when it launches nothing (a package's with no owner: `nobody to run as: …`) |

`GET /health` → `{ ok, dataDir, stepCount, workspace: { backend, path? }, drain? }` —
`backend` is `fs`, `neo4j` or `ladybug` (where workflows and steps live;
`STRUT_WORKSPACE_BACKEND`), `path` the LadybugDB file on `ladybug`, `drain`
present while draining (`{ since, reason, until?, idle }`, §8.1); without
the key, `{ ok: true }` and nothing else — the one route a keyless probe may
call.

### 8.1 Drain — a quiet moment to restart (`src/drain.ts`)

Before restarting strut — a new image, a backup — whoever runs it turns on
a DRAIN: nothing new starts, what is running finishes, and `idle` says when
nothing is left. Then it stops the process; the next boot starts undrained.

| Method | Path     | Description |
| ------ | -------- | ----------- |
| GET    | `/drain` | `DrainView` (below) |
| PUT    | `/drain` | `{ reason?, minutes? }` → `DrainView`. `reason` (≤ 200 chars, default `maintenance`) is said in every refusal; `minutes` (> 0, ≤ 1440) lifts the drain by itself, so one whose updater died does not refuse everything forever. A drain already on keeps its `since`. 400 on a bad body. A person's or the deployment's credential: a peer's is 403 |
| DELETE | `/drain` | lift it → `DrainView`. Wake turns it held back launch now |

```ts
interface DrainView {
  draining: boolean;
  since?: string;      // ISO, when it was turned on
  reason?: string;
  until?: string;      // ISO, when it lifts by itself
  idle: boolean;       // no run executing, no builder chat turn running, no public tool call in flight
  active: { runs: number; chats: number; tools: number };
  runs: { workflow: string; runId: string; state: string }[]; // the top-level runs it waits on (first 50)
}
```

While draining:

- **Refused, 503 + `Retry-After: 60`**, body `{ error }` starting
  `draining:`: `POST /workflows/:name[/:version]/run`, a durable
  `POST …/runs/:runId/resume` (unpausing a live run is let through), `POST
  /steps/:type/run` of a step that does not declare `effect: "read"` (a read
  still answers), `POST /chat`, an elicitation answer (the question stays
  open), Run now, and anyone's `POST /public/workflows/:name/run` and `POST
  /public/steps/:type/run` (§17.4, §17.7; a public call is refused whatever
  its step declares, and one in flight is waited on).
- **Refused in process**: every new top-level run whatever starts it — an
  agent's `job/start` / `job/continue` or `meta/run-workflow`, the builder's
  `run_workflow`, an app's `run/launch`, `strut.run()` — reads the same
  `draining:` error. A run a run IN FLIGHT launches (`parentRunId`, as
  meta/run-workflow sets) is that run's work and starts.
- **Held**: a schedule's fire launches nothing and records no failure (a
  missed fire is skipped, as always). A wake turn (`src/wake.ts`) stays queued
  on disk and launches when the drain lifts or at the next boot.
- **Not waited on**: a paused run (it waits on a person; a restart leaves it
  paused), the verify pass and the graph projection after a run (best
  effort).

### 8.2 Secrets — the deployment's and each person's (`src/secret-store.ts`, `src/actor-secrets.ts`)

A step reads both through `ctx.services.secrets.get(NAME)`: the run's
person's value first, then the deployment's, then strut's environment. No
route returns a value. All are 501 when the host injected its own `secrets`.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/secrets` | `{ secrets: [{ name, createdAt, updatedAt }] }`, the deployment's |
| PUT    | `/secrets/:name` | `{ value }` → `{ ok, name }`. A name is letters, digits and `_`, not starting with a digit; one only the server reads (`STRUT_SECRET_KEY`, `CONNECT_TOKEN`, `LIGHTNING_*`) is a 400 |
| DELETE | `/secrets/:name` | `{ ok, name }`; 404 |
| GET    | `/actors/:actor/secrets` | `{ actor, secrets: [{ name, createdAt, updatedAt }] }`, one person's |
| PUT    | `/actors/:actor/secrets/:name` | `{ value, expires_in?, refresh_token?, provider? }` → `{ ok, actor, name }`. The last three come together or not at all (400) |
| DELETE | `/actors/:actor/secrets/:name` | `{ ok, actor, name }`; 404 |

**A person's secret that refreshes itself** (stadeum `plans/software.md`
§5 item 8). The connect seam writes an OAuth access token with its expiry
and refresh token:

```jsonc
// PUT /actors/ada-3f9a/secrets/GOOGLE_TOKEN
{
  "value": "ya29.a0…",          // the access token: what a step reads
  "expires_in": 3599,           // seconds it lasts from now, a positive number
  "refresh_token": "1//0g…",    // never shown again: no step, no GET, no log
  "provider": "google"          // the connect seam's name for it: lowercase letters, digits, - and _
}
```

When a read finds the value within five minutes of its end, and strut has
`CONNECT_URL` and `CONNECT_TOKEN`, strut first calls the seam:

```
POST ${CONNECT_URL}/api/connect/${provider}/refresh
Authorization: Bearer ${CONNECT_TOKEN}
Content-Type: application/json

{ "refresh_token": "1//0g…" }
```

| The seam answers | Strut |
| ---------------- | ----- |
| `200 { access_token, expires_in, refresh_token? }` | keeps the new pair, the old refresh token when none comes back, and hands over the new value |
| `400 { error }` (the provider refused the refresh token) | deletes the secret. The read finds none, and the step says to connect again |
| anything else: `401`, `404`, a `5xx`, a `200` without the pair, a redirect, no answer in 15 s | keeps the secret, and that read fails: `secret_refresh: NAME has expired and the connect service could not refresh it (…). Try again.` |

One (actor, name) refreshes one at a time. Readers that come during a
refresh wait for its answer, so two runs never spend one refresh token.
Without `CONNECT_URL` and `CONNECT_TOKEN`, a value is handed over as it
is. A plain `{ value }` drops any expiry and refresh token kept before.

## 9. Agent sessions

An `agent` step with `session` set continues a thread instead of starting
cold (`plans/agent-sessions.md`). Nothing is added to `POST …/run`: the id
is the caller's, it travels in `input`, and the workflow hands it to the
step.

```yaml
input:
  prompt:  { type: string }
  session: { type: string, required: false }
steps:
  - id: checkout
    type: git/checkout
    config: { repo: "{{ input.repo }}", workdir: "{{ input.session }}" }   # the files come along
  - id: work
    type: agent
    config:
      cwd: "{{ checkout.path }}"
      session: "{{ input.session }}"                                        # the context comes along
      system: You are a careful engineer.
      prompt: "{{ input.prompt }}"
```

```bash
curl -X POST http://localhost:3000/workflows/repo-agent/run -H 'Content-Type: application/json' \
  -d '{ "input": { "repo": "…", "prompt": "Why is login slow?", "session": "6f1c2a9e" } }'
# the follow-up: the same call, the same session
curl -X POST http://localhost:3000/workflows/repo-agent/run -H 'Content-Type: application/json' \
  -d '{ "input": { "repo": "…", "prompt": "Fix it.", "session": "6f1c2a9e" } }'
```

- **The id** is a flat, GLOBAL string: every run of every workflow naming
  it shares one thread. Up to 120 characters; `/`-separated segments of
  letters, digits and `. _ -`, a letter or digit at each end. A slash is
  part of the name (`abc/review` is unrelated to `abc`). Anyone who knows
  an id can continue it — use a uuid.
- **A turn** starts from the thread's system prompt (fixed by its first
  turn; the step's `system` is ignored after) and every earlier message,
  and is appended when the step succeeds. A failed or cancelled turn
  appends nothing.
- **The step's output** gains `session: { id, turn, offset }` (and
  `keptSystem: true` when the step was handed another system prompt than
  the thread's first, which it ran on); its `step.end` records the turn,
  not the thread.
- **`workdir`** on `git/checkout` keeps the working copy under a name: the
  next run naming it gets the same path as it was left (`reused: true`).
  Idle ones are removed after `STRUT_WORKDIR_TTL_DAYS` (default 7).

A run that cannot take its turn fails with one of these at the start of the
error message:

| Prefix | Meaning |
| ------ | ------- |
| `session_busy:` | another run holds the session; one turn at a time |
| `session_full:` | compaction is off (`STRUT_COMPACT_AT=1`) and the thread has no room left in the model's window — start a new session. With compaction on (the default), a thread past the mark is summarized at open instead and the turn goes ahead (plans/compaction.md) |
| `session_mismatch:` | the thread began on the other side of the LLM gateway, or still replays another provider's own server-run tool calls (Anthropic's web tools, called direct). The model and the provider may otherwise change between turns |
| `workdir_busy:` | another run holds the working copy |

| Method | Path | Response |
| ------ | ---- | -------- |
| GET    | `/sessions` | `{ sessions: [{ id, turns, messages, createdAt, updatedAt, createdBy?, jobs?, provider, model, context?: { used, limit }, busy? }], more? }`, newest first: the newest `limit` (default 100, at most 500), `more: true` when there are older ones. `jobs` = the distinct jobs its turns were made under (`plans/job-index.md` §4), present when any turn carried one |
| GET    | `/sessions?id=<id>` | that summary + `turnLog: [{ turn, at, workflow, runId, path, actor?, principal?, job?, attachments?, wake?, tags?, provider, model, routed, offset, count, usage, cost, context?, replayFrom }]`; 404. `tags` = the agent step's `tags` for that turn (the orchestrator's and the job's keep `recent`, the hash of the Recent Work section the turn's prompt carried). `attachments` = the files the turn's prompt carried, `[{ name, mediaType, size, path }]` under `runId`'s artifacts. `wake: true` = a turn strut ran because a job ended (`CALLBACKS.md` §9), not a person's. `replayFrom` is the thread index the NEXT turn replays from — 0 until a turn compacts the thread, then the index of its `[compaction]` message (plans/compaction.md); offsets stay absolute and the whole thread is still served |
| GET    | `/sessions/messages?id=<id>` | the thread, a bare array: the system message, then every message; 404 |
| DELETE | `/sessions?id=<id>` | `{ ok: true }`; 409 while a turn holds it |

400 for a malformed id; 501 when the host
injected its own `sessions` capability.

### 9.1 Conversations (`src/conversations.ts`; `plans/jamie-app.md` §2)

A conversation is a session whose turns are runs of a workflow with
`params.wake` (the seeded `orchestrator`). These routes read it as a person
does: a list, and each conversation's TURNS read back from their runs, never
the model transcript. Sending a message is still `POST
/workflows/orchestrator/run { input: { prompt, session } }`.

**Who sees what.** The viewer is the request's actor (`x-strut-actor` with
the key, or a person token's own). A conversation is listed for everyone who
took a turn in it (the launch's actor, else its principal), for the actor
its id is under (`<actor>/…`), and for anyone who opened it while it was
`shared`. Shared makes it readable to any actor on this strut, and puts it in
every actor's list (`team: true`, never unread) until they open it; taking a
turn makes you a participant. The key with no actor reads any conversation; a
plain peer reads the routes and sees none. A person token may also POST the
two writes.

**An admin reads every one** (ruled 2026-11-19, `plans/jamie-app.md` §2.3).
`everyone` (`?everyone=1` on the two reads, `everyone: true` in a fork's
body) lists every conversation on this strut, whoever's, and opens any, for
full scope alone: an admin's session or the key, with or without
`x-strut-actor`. A person token, a host and a peer asking for it get `403
forbidden: every person's conversations are an admin's read …` (a member's
session never reaches these routes). Reading is not a turn and leaves no
trace: the reader is not made a viewer, the conversation is not added to
their list, and nobody's `seenAt`, unread or archived moves. Its rows and
its read are the record's facts (`unread: false`, no `archived` or
`seenAt`), and its turns show every proposal made in them. `/conversations/update`
takes no `everyone`: a title, a share, archived and seen stay the
conversation's people's. Who may continue it is unchanged (below); a fork
with `everyone` is the admin's own copy.

**Who may continue one.** The key launches a turn on any id. A person's
token (§3) and strut's own app (§14.10) open the person's own ids
(`<actor>`, `<actor>/…`) as they are, and also a conversation the person
took a turn in, or a shared one, under whatever id it has (Hive's are
bare): the run records `continues: <id>` on `run.start`. Another person's
conversation is refused with `conversation_not_yours:` (a `403`, or the
step's error from the app's `run/launch`). Having opened it while it was
shared is not a turn. An id that is no conversation stays in the caller's
own namespace (`peer/<id>`, `app/<name>/<viewer>/<id>`), as before.

**A host's conversation** (`host/<name>/…`, §13.4; `plans/jamie-in-tribes.md`
§5.1): a host opened it, not a person, so several people may speak in it (a
Sphinx tribe's thread). It is listed for each person who took a turn in it,
with `host: "<name>"` on the row, and for nobody named by its id. Only that
host takes a turn in it: a person's token, strut's own app (`run/launch`,
and a job turn's `conversation`) are refused with `conversation_hosted:`. A
person forks it (`/conversations/fork`) to continue it as their own. The
deployment key still launches on any id. The host reads it with
`/conversations/item`, whoever spoke, and no other conversation.

**One a package started** (`conversation/start`, `plans/package-seams.md`
§7): work a package's workflow or page starts for a person is a new
conversation of theirs, `<person>/<12 hex>`, its first turn PREPARED — the
person's message, strut's fixed reply `"On it."` and the job's card, with
no model (the orchestrator's `$prepared`, a launch-level field strut alone
sets: no launch body carries one). It asked for the wake, so the job's end
reports in it. Its record and rows say `about` (the graph node it is about,
a ref_id) and `from` (the package), and `?about=` finds it.

| Method | Path | Body | Response |
| ------ | ---- | ---- | -------- |
| GET    | `/conversations?q=&archived=1&limit=&before=&everyone=1&about=` | | `{ conversations: ConversationListItem[], next? }`, newest first. `q`: every word in the title. `archived=1`: the archived ones alone (default: the rest). `limit` at most 200 (default 50). `next` is the `before` of the next page. `everyone=1` (an admin's, above): every conversation on file, archived or not (`archived` is ignored), `q` matching its title, who started it or its host; 403 to anyone else. `about=<ref_id>`: only the ones about that node (`ConversationListItem.about`), archived or not |
| GET    | `/conversations/item?id=&limit=&before=&wait=&since=&everyone=1` | | `ConversationView`; 404 when there is none, or it is not the viewer's to read. `limit` at most 100 turns (default 20); `before` a turn number (`next`); `wait` (ms, at most 55 000) holds until the conversation's `rev` moves past `since` (default: its rev now), so a turn launched, or one settling, answers it. `everyone=1`: any conversation, read as it is (above); 403 to anyone but an admin |
| POST   | `/conversations/update` | `{ session, title?, archived?, seen?, shared? }` | the viewer's `ConversationListItem`. `title` renames it for everyone (`""` gives back the first message's); `shared` for everyone; `archived` and `seen` the viewer's own. 404 |
| POST   | `/conversations/fork` | `{ session, id?, everyone? }` | 201 the new conversation's `ConversationListItem`. A new session with the source's messages copied turn by turn, so the agent remembers, and its finished turns shown; listed for the forker alone. `id` defaults to `<actor>/<12 hex>`; a person token's must be under its own id. `everyone: true`: an admin forks anyone's (403 to anyone else). 404, 409 when `id` exists |

```ts
// One row of the list.
interface ConversationListItem {
  id: string;            // the session
  title: string;         // the first message (Hive's leading `@<workspace>` line left out), cut at 80; a rename replaces it
  createdAt: string;
  updatedAt: string;     // the last turn launched or ended
  turns: number;
  status?: string;       // the last turn's, once it ended
  shared?: true;
  forkedFrom?: string;
  archived?: true;       // the viewer's
  seenAt?: string;       // the viewer's
  unread: boolean;       // something happened since seenAt
  running?: true;        // a turn is in flight in this process
  jobs?: ConversationJob[]; // the jobs its turns started or continued, most recent first, at most 10
  moreJobs?: number;     // jobs past those listed
  team?: true;           // listed because it is shared, not the viewer's yet; opening it makes it theirs
  startedBy?: string;    // who took its first turn (with `everyone`, for a row from before it was kept: the actor its id is under)
  host?: string;         // a host's conversation (`host/<name>/…`, §13.4): the host's name; continued by it alone
  reasoning?: string;    // its effort: low | medium | high | xhigh, its first turn's `params.reasoning`; every later run of it runs at it
}

// A job as a row shows it. A conversation keeps its job ids, read from each
// turn's log when the turn ends; one kept from before that has none until
// a list reads them, in the background (the next list shows them).
interface ConversationJob {
  job: string;
  title?: string;        // the job's record's
  running?: true;        // a turn of it is in flight in this process
  prs?: Array<{          // the pull requests its turns delivered (artifacts of kind `pull_request` with a pull request's link on any forge), newest first, each once
    url: string; title?: string; repo: string; number: number;
    state?: string;      // as the job reported it; the live state is `git/pull-request-status`'s (§14.11)
  }>;
}

interface ConversationView {
  conversation: ConversationListItem;
  participants: string[];   // who took a turn
  turns: ConversationTurn[]; // newest first
  next?: number;            // `before` for the older turns
  rev: number;              // `since` for `wait`
}

interface ConversationTurn {
  turn: number;             // 0-based, oldest first
  runId: string;
  workflow: string;
  at: string;               // when it launched
  by?: string;              // who took it
  status: string;           // success | error | cancelled; while not settled running | paused | waiting (parked, §6.3), stale when no process runs it
  prompt?: string;          // the person's words (input.prompt) — absent on a wake
  wake?: { job: string; runId: string; peer?: string; also?: unknown[] } | true;  // a wake turn: the job run it woke on (run.start.wake)
  delivered?: Array<{ job: string; runId: string; workflow: string; artifacts: ArtifactRef[] }>; // a wake turn: what each job run it woke on (on this strut) delivered, resolved as its run.end carried it
  attachments?: Array<{ name: string; mediaType: string; size: number; path: string }>; // `path`: read with `run/files` on the turn's run
  text?: string;            // the reply
  ask?: string;             // its question
  artifacts?: ArtifactRef[]; // resolved, as GET …/runs/:runId/artifacts
  error?: string;
  proposals: ProposalBrief[]; // as run.end carries them (§12): every card made in this conversation, whoever's ask made it, for whoever reads it; who decides one is proposal/get's viewer.decides
  jobs: Array<{ job: string; runId: string; workflow?: string }>; // what it started (job/start) or continued; `workflow` the run's (job, builder), absent on a continue logged before job/continue returned it
  concepts?: RunConcept[];  // the Concepts its run read or was given, in the order first read (src/run-concepts.ts)
}

interface RunConcept {
  ref_id: string;
  name: string;
  peer?: string;           // another strut's graph
  uses: Array<"proposed" | "opened" | "neighbors" | "injected" | "searched">; // every way the run touched it, strongest first; a search hit alone is not listed
  at: string;              // when the run first read it; one only given (`injected`), when it was given it
}
```

A turn that failed is listed with its error: turns are recorded when they
launch and end, not only when the agent's session commits. The
`conversation/list`, `conversation/get` (`wait`, `since`),
`conversation/update` and `conversation/fork` steps are the same reads and
writes, as the step's actor; they are refused to an app's page, except
strut's own (first-party, §14.10), which reads them as its viewer's
person token does. `conversation/list` also answers `viewer`, the actor the
list is for — where a page mints a new conversation, `<viewer>/<id>` — and
`admin: true` when the page's viewer is an admin here. `conversation/list`,
`conversation/get` and `conversation/fork` take `everyone: true`, the routes'
`everyone`, only as strut's own page shown to an admin (`AppRef.admin`), in
the page's own call; anything else that asks — a member's page or a person
token's, a model-written page, a workflow, an agent's tool, a run the page
launched — gets `conversation/<name> { everyone } is an admin's: …`. Such a
page also reads the files and reply of any turn it reads that way
(`run/files`, `run/get` on the turn's run); a turn in another person's
conversation is still `conversation_not_yours:`.

### Graph nodes

| Method | Path | Response |
| ------ | ---- | -------- |
| GET    | `/graph/types` | `{ types: [{ type, parent?, domain?, description? }] }` — the graph's node types, sorted, strut's own (`Strut*`), `Thing` and `Schema` left out: the package page's typeahead for Graph types. 501 on a deployment with no graph |
| GET    | `/graph/nodes/:ref_id` | `{ ref_id, node_type, name, properties }` — the node as the graph holds it NOW (vectors and internal stamps stripped); 404 when it is gone; 501 on a deployment with no graph |
| GET    | `/graph/get` | `?ref_id=` or `?node_type=&name=`, and `&children=<EDGE_TYPE>` → `{ node }`: the node as the `graph/graph-get` step answers it — `{ ref_id, node_type, name, properties, edges, children?, paths?, children_truncated? }` — or `{ message }` when it cannot be resolved (the step's own words; always `200`). The step itself, run on a view held to the caller's reader list (a peer strut's `peers`, a person's `ui`), for another strut's `graph/graph-get { peer }`, which may run no step here. 501 on a deployment with no graph |
| GET    | `/graph/changes?types=&since=&wait=&limit=` | `{ cursor, reset?, more?, changes: [{ kind: "node" \| "edge", op: "created" \| "updated" \| "deleted", ref_id, at, node_type?, edge_type?, source?, target?, types? }] }` — the graph writes made THROUGH STRUT after a cursor (`plans/live-feeds.md` §3; the `graph/changes` step is the same read): every run's, a proposal's apply, an app's — the latest per node or edge, the deployment's last 5 000, in memory. Ids, types and time only; read what changed with the reads you already make. `types` (comma-separated, case-blind) keeps nodes of those types and edges with an end of one (an edge's `types` are its ends', where strut could read them; an edge with none passes). Strut's own types (`Strut*`, `Claim`, `Check`, `Evidence`, `Thing`, `Schema`) are never in it; neither is a write through raw Cypher or by another process. `since`, `wait`, `limit` (at most 500), `reset` and `more` as `GET /jobs/:id/updates`. 501 on a deployment with no graph |
| GET    | `/graph/embeddings` | the embedding pass's status (`plans/semantic-search.md` §1; a debugging read): `{ enabled: true, sweep: { n, startedAt, finishedAt, phase, type, cursor }, current, last, skipped, newcomers: { since, embedded }, lastError, ticks }` — `current` / `last` are per type `{ seen, stale, embedded, removed, errors }` for the sweep in flight / the last complete one; `skipped` is `[{ type, reason: "no_schema" \| "no_index" \| "no_embed" \| "invalid_label" }]`. `{ enabled: false }` with `STRUT_GRAPH_EMBEDDINGS=off`; 501 on a deployment with no graph |

What the run view opens when a node in a step's **Nodes** list is clicked: a
run's events say which nodes a step touched (`nodes`, above), never their
content.

## 10. Peers — calling a workflow on another strut

A strut may call workflows on other struts it has on file as **peers**
(`plans/federation.md` §2.2, §3). A peer is `{ id, baseUrl, token?, label? }`:
the caller's own name for it (hive registers a workspace's strut by its
slug), the peer's base URL, and the BOX's bearer the peer accepts, for
everyone here — or none. Beside the record each person may hold their OWN
bearer for the same peer (`plans/peer-person-links.md`): a request reaches
the peer with its person's own token if they have one, else the box's, and
with neither the peer is not there for that person. The records and tokens
are kept encrypted; no token has a read route.

| Method | Path | Response |
| ------ | ---- | -------- |
| GET    | `/peers` | `{ peers: [{ id, baseUrl, token?: true, label?, description?, repos?, ca?: true }] }` — never a token: `token: true` when the box has one, and nothing about the people who hold their own. A peer's credential (`peer`, `peer:person`) gets only the records with a box token, without the mark |
| PUT    | `/peers/:id` | `{ baseUrl, token?, label?, description?, repos? }` → `{ ok, id, baseUrl, token?: true, label?, description?, repos? }` (`repos`: the workspace's repository URLs — what `strut/list-peers` shows an agent choosing a peer); replaces the record and the box's token — with no `token`, a record only people hold their own for — and keeps the people's tokens; 400 for a bad id (`[A-Za-z0-9][A-Za-z0-9._-]*`, ≤ 64), a non-http(s) URL or an empty token |
| DELETE | `/peers/:id` | `{ ok, id }`; the record and every person's token on it; 404 |
| PUT    | `/peers/:id/people/:actor` | `{ token }` → `{ ok, id, actor }` — `:actor`'s OWN bearer for the peer (percent-encoded; this strut's actor id, what a run's principal is): their runs, their builder chat and their requests through the read-through reach the peer with it in place of the box's. Replaces theirs. Full scope (a peer is 403). 404 when no record is on file (`PUT /peers/:id` first); 400 for a bad id, an actor that is empty, over 256 characters or has a control character, or a missing token |
| DELETE | `/peers/:id/people/:actor` | `{ ok, id, actor }`; they reach the peer with the box's token again, or not at all; 404 when they held none |
| GET    | `/peers/:id/jobs/:job/files[/<path>]`, `/peers/:id/artifacts/:runId[/<path>]`, `/peers/:id/apps`, `/peers/:id/apps/:name/usage`, `/peers/:id/apps/:name/:version/files[/<path>]` | READ-THROUGH: that peer's job files, run artifacts and apps (its app list, an app's usage — counted where its calls run, §14.6 — an app version's listing and files, the document among them — §14.3, "A peer's app"), fetched with THIS strut's token for it — the request's actor's own, else the box's — the listing (JSON) or the file, the peer's status passed on; a host's `If-None-Match` goes along and the peer's `ETag` comes back, so a 304 passes through. Prefix `peers/<id>/` for one more hop: `/peers/acme/peers/billing/jobs/<job>/files/report.md` reads `billing`'s file through `acme`, each hop with its own token — how an entry tagged `{ peer, via, job }` opens (`CALLBACKS.md` §4). Those paths only (anything else 404); a peer not on file for the request's actor 404 (`peer_unknown:`), unreachable 502. Served under this strut's artifact headers (sandboxed, no scripts); this strut's `?key=` is never forwarded. A read like any other: a peer may call it |
| POST   | `/peers/:id/mcp` | An app page's tools/call, relayed to that peer's `/mcp` with THIS strut's token for it — the request's actor's own, else the box's (a person token: the peer answers with `step_run` alone, as that person — §14.3, "A peer's app"). The JSON-RPC body as it came, `accept`, `mcp-protocol-version` and `mcp-session-id`; the answer streams back with its own content type (JSON or an event stream). A peer of this strut is 403 (a POST); a peer not on file for the request's actor 404 |
| POST   | `/peers/tokens` | `{ actor, days? }` → `{ token, actor, exp }` — a PERSON token for this strut (Auth): what a person's own strut puts in its peer record for this one. `days` defaults to 60 (at most 365); nothing is stored, and rotating the signing secret (`STRUT_API_KEY`, else `STRUT_SECRET_KEY`) revokes every one. The deployment's call only (a peer is 403); 400 for a missing actor, bad `days`, or no secret to sign with |
| GET    | `/self` | `{ self: { id?, label?, description?, repos? } \| null }` — this strut's OWN workspace (never in `/peers`) |
| PUT    | `/self` | `{ id?, label?, description?, repos? }` → `{ ok, id?, label?, description?, repos? }`; 400 on a bad shape. `STRUT_SELF` / `createStrut({ self })` seed it |
| DELETE | `/self` | `{ ok }`; 404 when none |

`STRUT_PEERS` (a JSON array of the same records) puts peers on file at boot
for a strut nobody pushes to — a desktop strut behind NAT.

**Rooms** — how a strut nobody can call hears its runs here
(`plans/chained-orchestrators.md` §3; `CALLBACKS.md` §8). `GET /rooms` is a
WebSocket: the upgrade passes the gate like any request, and the socket
joins the request's actor's room — a `full` request with an actor (the key
with `x-strut-actor`, a session, a host's credential) or a person's
credential (`peer:person`); the shared peer key and a request with no actor
are `403`, plain HTTP `426`. A launch's `callback` / `jobCallback` `{ room:
true }` (§3) delivers that run's `run.end` and its jobs' `job.update`s and
`run.end`s to every socket in the room, one JSON text message each; with
none open the newest 1 000 wait in memory for the next join. A host that owns
the Node server routes its upgrades to `strut.upgrade(req, socket, head, {
basePath })`. `strut/run-workflow { room: true }` asks a peer for this on its
launch.

**The token** is whatever the peer accepts as a bearer. Give it the peer's
`STRUT_PEER_KEY` (Auth), not its deployment key: that is everything a call
needs — read, launch, cancel what it launched — and nothing more. A
person's own strut (a laptop) holds a person token instead (`POST
/peers/tokens` on the peer, or a host's pairing): the same calls as that
person, plus what only a person's credential opens (a `peer: person`
workflow, their own sessions there). On a strut many people share, each
person may hold a person token of their own beside the box's (`PUT
/peers/:id/people/:actor`), so the peer sees them and not the box's
account.

**Whose token a call carries.** A run's: its principal's own, else the
box's — a run with no principal, the box's; a nobody-run (`runsAs`) is its
workflow owner's. The builder's tools: the chat's actor's. The read-through,
`POST /peers/:id/mcp` and a peer app's channel socket: the request's
actor's. A proposal's apply (a gated `strut/run-workflow`): its proposer's.
What strut does for nobody (pinging the peers when its catalog moved, the
package search over the peers' installs): the box's alone.

**The call** is a step, `strut/run-workflow { peer, workflow, input?,
params?, version?, job?, wait? }`, or the builder's `run_workflow` with
`peer` (and `list_workflows` / `get_workflow` with `peer`, `list_peers`).
It makes two requests of this API on the peer:

1. `POST {baseUrl}/workflows/:name[/:version]/run { input, params?, job? }`
   with `x-strut-actor: <the caller run's principal>` — the peer stamps that
   person as the run's actor and principal, bills them from its own
   delegation and binds `secrets` to them. Nothing of the caller's secrets
   crosses.
2. `GET {baseUrl}/workflows/:name/runs/:runId/stream` (§4), until `done`.
   A dropped connection is reattached with `?skip=<events read so far>`,
   so every event reaches the caller once. The wait is reader-initiated: the
   caller needs to reach the peer and nothing else (no callback, no route
   back).

The step's output is `{ peer, workflow, runId, status, output?, error?,
durationMs }` — the peer's `RunResult` under the handle; each entry of
an `artifacts` list in it comes back tagged `{ peer, job }` — `job` the
job the peer recorded the run under — so its `path` stays the peer's
(`/jobs/<job>/files/…` THERE; `CALLBACKS.md` §4), and a graph `ref_id` in
it is the peer's graph's. An entry the peer itself got from a third strut
(already tagged) comes back as the NEXT HOP: `{ peer: <this peer>, via:
<the third, as the peer names it>, job: <the third's> }`, opened through
the peer's read-through (above). `wait: false`
returns `{ peer, workflow, runId, status: "running" }` at once. Cancelling
the caller's run POSTs `…/cancel` on the peer. `job` names a job ON THE
PEER (kept there as `peer/<job>`, §3); the caller's own job is never
forwarded (no shared directory across struts). On its peer key a peer
runs only a `peer: true` workflow, without `params` (§3). A launch the
peer refuses fails the step with the peer's message (not open to peers,
`job_busy:`, an unknown workflow); an id not on file is `peer_unknown:`; a
peer that stays unreachable is `peer_unreachable:`; a peer run that died
with its process and was not resumed there is `peer_run_stale:`.

Two things ride on the tail. The graph nodes the peer's run touched
(`nodes` on its `step.end` events, §5.3) are folded onto the step's own
`step.end` as `nodes`, each tagged `peer: <id>` — a ref another strut's
graph holds, never opened against this one. And the handle is journaled
right after the launch, as a `step.end` at `<step path>#launch` with
`output: { peer, workflow, runId, launchedAt }` and no `stepType`: a
durable resume of the caller's run (§6, boot-time auto-resume included)
re-executes the step, which REATTACHES to that run instead of launching a
second one.

## 11. MCP — strut for an external agent

Strut serves four tool sets over the Model Context Protocol (Streamable HTTP,
stateless; `src/ai/mcp.ts`), for an agent outside strut — Claude Code, Hermes,
any MCP client:

| Door | Tool set | For |
| ---- | -------- | --- |
| `POST /mcp` | **assistant** (`src/ai/assistant-tools.ts`): nine tools — talk to the workflow builder, read its chats, list workflows and runs, read a run, run a workflow, search the package store and read a package's page | an agent with its own connectors that wants workflows built, run and shared, and should not learn strut's YAML; the default |
| `POST /mcp/builder` | **builder**: the SAME tools the builder chat's model gets — `list_steps` … `create_workflow` … `run_workflow` … `get_run`, the `app_*` steps, the `package_*` reads and the text editor, with their descriptions, input schemas and capped results (`buildTools`, nothing reimplemented) | an agent that authors workflows itself |
| `POST /index/mcp` | **store** (`src/packages/index-tools.ts`; §16): four READ tools over a package INDEX's derived pages — `search_packages`, `get_package`, `get_concept`, and `search_live` (what the listed servers show live and what anyone may run there) — nothing that installs or runs | any agent, with NO credential: a strut with the index role is the store, and this is its face for an agent as `?store=1` is for a person (`claude mcp add --transport http strut-store https://<index>/index/mcp`). An agent that fetches URLs instead reads `GET /llms.txt` (§16): the same store as one markdown page |
| `POST /public/mcp` | **buyer** (`src/public-agents.ts`; §17.8): `list_public`, `run_workflow`, `call_tool`, `get_run`, `get_credit` — what anyone may run here, free or paid in sats over L402 — beside a public app page's `step_run` (§17.3) | any agent, with NO account: `claude mcp add --transport http <name> https://<strut>/public/mcp`. `GET /llms.txt` says the same as one page (§17.8) |

Both doors also list **`step_run`**, the APP door (§14.1): an app-only tool
(`_meta.ui.visibility: ["app"]` — an MCP Apps host hides it from the model
and lets a page call it), served beside each set so a host relays a frame's
`tools/call` to whichever door it connects. A PERSON token (`peer:person`,
Auth) gets `POST /mcp` with `step_run` and nothing else — how a person's own
strut hosts an app that lives here (§14.3, "A peer's app"); `/mcp/builder`
and every plain peer stay 403. A HOST key gets `POST /mcp` with a `step_run`
of its own — the app by name, the app's `hosts:` in place of its grants,
one JSON answer whose status says how the step ended (§13.5).

```bash
claude mcp add --transport http strut http://localhost:3000/mcp --header "Authorization: Bearer $STRUT_API_KEY" --header "x-strut-actor: hermes"
claude mcp add --transport http strut-builder http://localhost:3000/mcp/builder --header "Authorization: Bearer $STRUT_API_KEY"
```

| Method | Path | Response |
| ------ | ---- | -------- |
| POST   | `/mcp`, `/mcp/builder` | JSON-RPC — `initialize`, `tools/list`, `tools/call` (+ `prompts/list`, `prompts/get` on the builder door); the response is an SSE stream carrying the result (and a `notifications/progress` per preliminary result of a tool that yields them — `run_workflow` — when the request carried a `progressToken`); 406 without `Accept: application/json, text/event-stream` |
| GET, DELETE | `/mcp`, `/mcp/builder` | 405 — no standalone stream, no session: every POST stands alone |

Auth is the gate's (Auth): `Authorization: Bearer <STRUT_API_KEY>`; a
peer's key is a `403`; dev mode is open. **The caller's identity is a
header**, `x-strut-actor`, set where the server is added (MCP has none of
its own; `clientInfo` is a client's name, the same for every instance):
honored as on every request, it stamps the chats the caller starts
(`createdBy`), the runs it launches and the workflows it publishes, and it is
what `list_workflow_builder_chats` filters by. Without it nothing is scoped.
`createStrut({ enableMcp: false })` mounts neither door; the default follows
`enableChat`, and with the chat off `/mcp` serves the builder set (there is
no builder to talk to).

**Links.** Every link in a result is ABSOLUTE: `ui` opens the workflow, run
or chat in the web UI (`<base>/?wf=<name>`, `…&run=<runId>`,
`<base>/?chat=<id>`); an artifact link (a run's declared deliverables, §5,
`CALLBACKS.md` §4, resolved like the run callback's) carries the file's read
token (`?t=`, Auth), so it opens the file by itself and the key never rides
in one — a caller shares it with its own connectors as it is (anyone with the
link reads that one run's files, nothing else; it does not expire). The base
is `STRUT_PUBLIC_URL` (`createStrut({ publicUrl })`), else the request's own
origin (`x-forwarded-proto` / `x-forwarded-host` honored). A chat started
over the assistant door is stamped with that base (`ChatMeta.publicUrl`), so
the builder's own tool results in it — and the reply text that copies them —
carry absolute links too.

### 11.1 The assistant set

| Tool | Arguments | Result |
| ---- | --------- | ------ |
| `ask_workflow_builder` | `message`, `chat?` (continue), `title?` (a new chat's), `wait?` (ms, default 45000, max 55000) | `{ chat, turn, status, at?, text?, did?, toolCalls?, asked?, turns?, cursor, question?, settled, hint?, ui }` — the builder's reply for the turn it waited on: `text` (its final text), `did` (below). `status`: `done`; `working` (the turn outlived `wait` — `read_workflow_builder_chat` with `wait`); `asked` (a question for the caller in `question`: a form's `requestedSchema`, or for a secret the absolute `url` the caller's USER opens — the value never passes through the caller; the next message on the chat answers); `parked` (the auto-turn cap); `error` (+ `error`). `settled: false` = a detached run will wake the chat again. A chat with a turn in progress is refused: `{ error, status: "working", hint }` |
| `read_workflow_builder_chat` | `chat`, `since?` (a message index: the previous read's `cursor`, or a turn's `at`), `limit?` (turns, newest kept, default 20), `detail?` (`effects` \| `tools` \| `full`), `wait?` (ms, default 0) | `{ chat, turn, status, turns: [...], cursor, omitted?, hint?, question?, settled, ui }`. A **turn** is `{ at, you? \| notices?, text?, did?, toolCalls?, tools?, asked?, compacted? }`: what the caller said (or the server notice that woke the builder — a run finishing, a verdict), the builder's final text, and `did`; `tools` only with `detail`. Cut to ~20k chars (text first, then the oldest turns), `hint` saying so |
| `list_workflow_builder_chats` | `q?` (title words), `limit?`, `mine?` (default true) | `{ chats: [{ chat, title?, status, updatedAt, turns, createdBy?, asked?, ui }], total, hint? }` — newest first, among the newest 500 chats; `mine` keeps the connection's actor's chats (nothing is filtered without an actor) |
| `list_workflows` | `query?`, `limit?` | §2's slim list + per workflow `schedules?: [{ id, summary, enabled, next }]`, `lastRun?: { runId, at, status }`, `ui` |
| `list_runs` | `workflow`, `limit?` (at most 500), `status?`, `since?` (ISO) | `{ workflow, runs: [{ runId, status, startedAt, durationMs?, cost?, modelCalls?, origin? \| actor?, error?, job?, artifacts?, ui }], total, note? }` — `artifacts` on a successful run, as absolute links; the newest 1,000 runs are looked through (`RUN_LIST_SCAN_MAX`), and `note` says so when that cut the list short |
| `get_run` | `workflow`, `runId`, `fields?`, `files?`, `wait?` | `{ workflow, runId, status, startedAt, finishedAt, durationMs, cost?, error?, artifacts?, input, output, omitted?, files?, hint?, ui }`. Every top-level `output` field over 2 000 chars is HELD BACK in place as `{ $omitted: { chars, kind, preview } }` and named in `omitted`; `fields` includes the named ones whole (cut at 50 000 with a note; a non-object output is the one field `output`). `files: true` lists every file under the run's artifact directory (or its job's) with a tokened link. A run still going is `{ status: "running", hint }` — `wait` holds for it. No step tree: a failing run is debugged by asking the builder |
| `run_workflow` | `name`, `input?`, `params?`, `version?` | the builder's own `run_workflow` — its launch, detach and links — with `output` trimmed like `get_run`'s (+ `omitted`, `hint`). A run still going after the wait window (`STRUT_CHAT_RUN_WAIT_MS`) is `{ status: "running", detached: true, runId }`: poll `get_run` with `wait` |
| `search_packages` | `query?` (empty lists everything), `limit?` (30, ≤ 200) | §16's `PackageSearch` — `{ packages: [IndexHit & { index }], peers, errors }`, each hit with its `detail` (the apps, counts, secrets, `can`) — plus `install`: where a PERSON installs (the UI's Publish dialog, its Store tab, or `<base>/?install=<name>`). The indexes this strut follows; none followed → empty lists, no error |
| `get_package` | `package` (publisher/name), `index?` | the package's page from the index that lists its publisher (§16's `IndexPackage` + `index`), as a model reads it: `detail.readme` cut at 12 000 chars, the Concept pages' `docs` left out; plus `ui` (`<base>/?install=<name>`, the Publish dialog's Store tab on the name) and `install`. `{ error }` with the code first: `package_not_listed` (no followed index lists the publisher), `package_not_found` (listed, but no public catalog has it), `package_index_none` (this strut follows no index), `package_index_unknown` / `package_index_unreachable` |

`did` — what a turn changed, folded from the builder's tool calls by tool
name (`src/chat-view.ts`; never inferred from prose): `workflows: [{ name,
version?, action: created | edited | activated, ui? }]`, `steps: [...]`,
`runs: [{ workflow, runId, status, error?, artifacts?, ui? }]` (a detached run
and its later result are one entry), `automations: [{ workflow, id?,
summary?, next?, action: set | deleted }]`. The `instructions` the door hands
a client at `initialize` are ten lines: what strut is, ask for building and
debugging, read for status and links, how `wait` and polling work, that links
are shareable, never collect a secret's value, search the package store
before asking for an integration from scratch (installing one is the
person's act). Nothing notifies an MCP client: a caller polls with `wait`,
or `list_runs` with `since`.

### 11.2 The builder set

What the door adds for a caller that is not the UI. `instructions` are the
builder's procedure, the web UI's URL and where a missing credential is added
— `<base>/?secrets=1` opens the UI's Secrets dialog, since `ask_user` /
`request_secret` are not offered on this door; the full system prompt — the
YAML rules, every tool's use, the deployment's own section (`createStrut({
chatSystem })`; on a graph, the `Workflow Builder` Concept's page), the step
catalog — is the `workflow-builder` prompt (`prompts/get`), built at each
read, so an edit to that page shows at once (a chat freezes its prompt on its
first turn). The results of `create_workflow` / `edit_workflow` /
`run_workflow` / `get_run` carry `ui` and `artifacts` as above.

Long runs: a `run_workflow` still going after the wait window
(`STRUT_CHAT_RUN_WAIT_MS`, a minute) returns `{ status: "running",
detached: true, runId }` and the run goes on; nothing can notify an MCP
client, so `get_run` takes `wait` (ms, at most 55000) — it holds until the
run settles or the wait is up, then reads the run as it stands, and the
caller calls again until `status` is terminal.

### 11.3 Registered MCP servers — strut as a client (`src/mcp-registry.ts`)

The other direction: MCP servers strut CALLS, registered once rather than
handed over per launch (`POST …/run { mcp }`, §3, is unchanged). A
registration holds secret NAMES, never values: `tokenSecret` (sent as
`Authorization: Bearer <value>`) and `headerSecrets` (header → secret name)
resolve through the run's secrets when an agent connects, so a person's
actor secret (`/actors/:actor/secrets`) wins over the deployment's. Kept in
`<dataDir>/mcp-servers.json`.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/mcp-servers` | `{ servers: McpRegistration[] }`, by name; a peer gets `{ name, origin }` of each |
| GET    | `/mcp-servers/:name` | one registration; 404 |
| PUT    | `/mcp-servers/:name` | `{ url, tokenSecret?, headerSecrets?, toolFilter?, ungated? }` → the registration. `name`: 1-32 letters, digits, `_`, `-`; `url` http(s) with no credentials, query or fragment, and not on loopback or link-local unless `STRUT_MCP_LOCAL=1`; secret names as `PUT /secrets/:name` takes them, never `STRUT_*`; `toolFilter` / `ungated`: tool names or globs. Any other field (a `token`) is a 400 |
| DELETE | `/mcp-servers/:name` | `{ ok, name }`; 404 |
| POST   | `/mcp-servers/:name/test` | connect as the request's actor would and list the tools: `{ ok: true, tools: [{ name, description?, readOnly, gated }] }`, or `{ ok: false, error }` (a secret not set, a 401, a timeout — masked of the credential); 404 |

An `agent` step reaches a server's tools through `agentTools`:
`mcp/<server>/<tool>` (globs: `mcp/linear/*`, `mcp/*`), as
`<server>_<tool>` tools. Every tool asks first — the call records a
proposal (§12), `mcp/<server>/<tool>` its step — unless the server marks
it `readOnlyHint` or the registration lists it in `ungated`; `approve:`
naming one gates it regardless. The proposal's title names the server and
its origin. Accepting it calls the tool once, through the registration as
it is then, with the proposing run's principal's secrets. A params override
may narrow an `mcp/` grant, never widen it; `mcp/` is no custom step's name.
`mcp: false` on an agent stops the launcher's servers, not its registry
grants.

**The server named `browser`** is also the browser the `browser/*` steps
drive, in place of strut's own, from the next run on and with no restart:
a Browser MCP server (docs/browser.md "A browser registered at run time").
Its `tokenSecret` is required and is read from the deployment's secrets,
not a person's. `DELETE /mcp-servers/browser` gives the next run strut's
own browser back. A host that handed strut its own browser is not affected.
An install registers it by itself for a package whose short name says
"browser" when a host of that name on strut's network answers as one
(port 8930, `/mcp`): `POST /packages/install`'s `warnings` then carry
"Browser steps here now use the <host> container.", and uninstalling the
package removes it (docs/browser.md "A package brings its browser by name").

### 11.4 A turn's door — strut's tools for an ACP agent (`src/turn-doors.ts`)

What `acp/prompt` hands a local coding agent (Claude Code, Codex, goose)
for ONE turn (plans/agent-containers.md §8): the tools the step built as the
`agent` step builds them — its `agentTools` (those in `approve` recording a
proposal, §12), the run's MCP servers, and with `schema` the `final_answer`
tool — served over MCP like `/mcp` (stateless, `toolsetServer`). The agent
gets the door in `session/new` and `session/load` as `mcpServers: [{ type:
"http", name: "strut", url, headers: [{ name: "authorization", value:
"Bearer <turn token>" }] }]`; nobody else is handed it. An agent in a
run's sandbox (container mode) gets the URL on the address a sandbox
reaches strut at (`STRUT_SANDBOX_STRUT_URL`, else
`http://host.docker.internal:<port>`).

| Method | Path | Response |
| ------ | ---- | -------- |
| POST   | `/mcp/turns/:id` | JSON-RPC — `initialize`, `tools/list`, `tools/call`, as `POST /mcp`. Every call runs in strut as the turn's run and its person, a run event under the step's path |
| GET, DELETE | `/mcp/turns/:id` | 405 — no standalone stream, no session |

Auth: `Authorization: Bearer <turn token>` (`turnToken`, Auth), an HMAC
minted for that turn's id, and nothing else: the deployment key does not
open a door, and the turn token opens no other route. Once the turn ends
(the step's `finally`) the door is closed and every request is a `401`, as
is a wrong token, an unknown id, or a turn that ended with the server's
restart. The `url` is on the address the server listens on (`listen()`;
loopback when it listens on every interface), else `STRUT_PUBLIC_URL`.

## 12. Proposals — a tool call a person approves before it runs

A record (`src/proposals.ts`) is `{ id, step, input, rationale?, title, summary?, card?, approver?, status, createdAt, by, decision?, result?, reportedAt? }`. `title` is the step description's first sentence, or what the step's `describe` hook gave; `summary` is what that hook read at proposal time for the card (plans/proposals.md §7; `package/install` reads the package's page off the index this strut follows). `GET …/runs/:runId/proposals` and `run.end { proposals }` carry both.

**`card`** (optional; records from before it have none) is what a person
decides on, as data a host draws without knowing the step, computed ONCE at
proposal time (after `describe`) and stored on the record and on the brief:

```ts
card?: {
  v: 1,
  title: string,
  summary?: string,
  fields: { label: string; value: string; kind?: "text" | "code" | "markdown" | "ref"; danger?: boolean }[], // ≤ 12; value ≤ 500 chars
  actions: { accept: string; reject: string },   // button labels, e.g. "Install" / "Don't install"
  full: boolean   // true when `fields` cover everything that will run (nothing cut, nothing left out)
}
```

A host shows the card MINIMAL by default: `title` (the headline: what
happens, "Commit 15 changes to stakwork/strut-canvas → main"), `summary` (one
short line, a commit's message title — never what the title or the fields
say), the `danger` fields, and the buttons; every other field, and the
record's `rationale`, behind Details. A `danger` is only what goes wrong or
is lost — the yes fails, or it deletes or overwrites something — never a
normal value however much it matters (a push to the followed branch, a
pay); a host draws it in the colour of an error. Each name is said once: a
package's items without the package's prefix.

`title` / `summary` are `describe`'s, else the description's first sentence.
A step's `describe` may also return `fields`, `actions`, `full` and `input` — the input to KEEP on the record, the one asked with a default it read now filled in (`app/make-public` names the version live when asked), parsed by the step's schema and ignored when it does not parse, so the yes applies what the card showed; and `replaces`, a WAITING proposal this one replaces (one `ctx.services.proposals.waiting(step, { runId, job? })` found: the step's pending proposals in the run's thread, else its job's, newest first) — strut closes it when this one is made, `rejected` by `strut` with "Replaced by a newer card", `replacedBy` on it (and on its brief) and `replaces` on the new one — recorded only when one was in fact closed, and read back by the proposing agent as `replaced` — reported at once, and only when it is still pending, of the same step, in the same thread, so a host may leave a replaced card out of the thread (Jamie does); with no
`fields` the card is built from the input (`src/proposal-card.ts`): one field
per top-level key, strings as they are, anything else as JSON (`kind: "code"`
for objects and arrays), a value over 500 chars cut with `… (see full input)`,
the first 12 keys kept, `full: false` when anything was cut or left out;
actions `Accept` / `Reject`. The model's `rationale` is its own field, never
in `card.fields`. The job's `job.update { kind: "proposal" }` carries the
proposal's `title` and `state`, not the card (§CALLBACKS 6).

**Who may decide and see.** A full-scope credential (the deployment key, a
session) decides and sees every proposal, as before. A **person token**
(`peer:person`: a `strut-person` token, or a host's credential mapped by
`resolveScope`, its actor its own subject) may decide a proposal only when its
actor equals the proposal's `by.actor` (`403 { error }` otherwise; a proposal
with no `by.actor` is no person token's). `GET /proposals` and `GET
…/runs/:runId/proposals` list it only the proposals made in its own threads:
its actor's, whose `by.conversation` (else `by.session`) is `<actor>` or
`<actor>/…` — the conversations a person's own strut opens here. A
proposal shows where it was made: one from the same person's chat on the
host's key (a Hive conversation, its session the conversation id) is
answered there and never listed to the person's device. `GET /proposals/:id` answers it for ANY proposal on this strut —
it already reads every run's log here (a gated call's `step.start` carries
its input, its `step.end` the proposal's id) and every job's files by id, so
one rule holds for files, jobs and proposals (plans/proposal-links.md). The
plain `peer` scope decides none (`403`) and sees none, by id (`404`) or in a
list. A repeat decide is still `409` with the record.

A **host key** (`host`, §13.4) sees the proposals made in its OWN
conversations: those whose `by.conversation` (else `by.session`) is under
`host/<its name>/` — by id, in `GET /proposals` and on `GET
/proposals/changes`, with or without an `x-strut-account`. They are the ones
it decides as their person, and its turns' `run.end` already carries their
briefs. It follows them to tell the people in its conversation how one ended
wherever it was decided: by a reply there, with the person's own token (Peel)
or in the Jamie app (stakwork/peel `docs/box-proposals.md` §3). Another
host's, a person's or one made in no conversation it never sees (`404` by
id, left out of a list and the feed). Deciding is unchanged: as the person
the proposal was made for, only in its own conversations.

**Only an admin accepts some** (`approver: "admin"`, plans/member-rights.md).
A step may say that only an ADMIN of this strut accepts a proposal of it
(`StepDef.approver`; `package/install` says it: installing a package is an
admin's act; so do `package/commit`, `remote/buy-credit`, `task/set-type`, §22, and `app/make-public`, §17.1). The record and its brief carry `approver: "admin"`, copied
from the step at proposal time. An admin is a decider with full scope: the
deployment key, a key login, an admin's session (a ticket with `role:
"admin"`), a host's server holding the key (Hive decides with the swarm
key). Anyone else — a member's session through strut's own app, a person
token — gets `403 { error, proposal }` on `accept`, the error `admin_required:
only an admin of this strut server accepts "<title>" (<step>) — …`, and the
proposal stays as it was; they may still `reject` their own. A person token
names a person, never their role here, so it counts as no admin. The step's
word holds over a record from before it, and the record's over a step that
dropped it. A turn whose person is known NOT to be an admin is refused the
proposal itself — the gated tool call fails with `admin_required: <step> is
an admin's decision on this strut server, …` and nothing is recorded — since
a proposal shows only where it was made and nobody there could accept it:
a turn strut's own app launched for a viewer who is not an admin
(`AppRef.admin` unset), a peer's launch (a person token, another strut), and
a job's run or a wake that one of those started. A turn nothing says about —
a host's launch with the key, an automation — proposes as before, and the
decision decides.

`plans/proposals.md`. An `agent` step's `approve:` list gates registry
steps: a call to one is RECORDED (`<dataDir>/proposals/<id>.json`) rather
than run, and the person's accept runs it in code. The record (`Proposal`,
`src/proposals.ts`): `{ id, step, input, rationale?, title, status: pending
| accepted | rejected | applied | failed, createdAt, by: { workflow, runId,
path, job?, session?, conversation?, actor?, principal? }, decision?: { action, by?, at,
input?, reason? }, result?: { output?, outcome?, error?, cost?, nodes?, at },
reportedAt? }`. `result.outcome` is the step's line on what the apply did
(`StepDef.outcome`, markdown, cut to 500 characters), when it has one: a
host shows it on the applied card, and the agent's `[proposal-result]` line
ends with it (`package/commit`: the pull request still to merge). `by.conversation` is the thread the work belongs to: the
session the root run's launch named, or, for a job's run, the session of
the turn that started it (`startedBy`). `input` is what the step's schema parsed at proposal time;
on accept it runs with `decision.input` merged over it. `reportedAt` is
when the proposing session was told (its next turn's `[proposal-result]`
lines).

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/proposals?job=&session=&runId=&status=&limit=` | `{ proposals: Proposal[] }`, newest first; `status` one of the five; `limit` a positive integer (200 when none is given), applied after what the caller may see (a person token: its own; a host key: its own conversations') |
| GET    | `/proposals/changes?cursor=&wait=&limit=` | `{ cursor, reset?, more?, events: [{ event: "created" \| "decided" \| "applied" \| "failed", id, status, kind: "tool" \| "step", title, summary?, actor?, at }] }` — what happened to proposals after a cursor (`plans/live-feeds.md`, "Proposal feed"; the `proposal/changes` step is the same read), for a reader that would otherwise poll the list: one event per change, oldest first, never folded — `decided` is an accept or a reject (`status` says which), then `applied` or `failed`. The envelope only: title and summary cut at 200 chars, never the input, rationale, card or result — read the record by id. `actor` is the proposer on `created`, the decider after. Scoped like the list: the deployment key every event, a person token its own threads', a host key its own conversations', the plain peer key none. The last 1 000 events, in memory. `cursor` (`since` also accepted), `wait` (at most 55 000) and `reset` as `GET /jobs/:id/updates`; `limit` at most 200 (`more: true`, read again from `cursor`) |
| GET    | `/proposals/:id` | one record (a person token: any, by its id; a host key: one of its own conversations'); 404 |
| GET    | `/workflows/:name/runs/:runId/proposals` | `{ workflow, runId, proposals: [{ id, step, title, summary?, card?, approver?, status, url, rationale?, createdAt, decidedAt? }] }` — what the run proposed, the `run.end` field's twin (`CALLBACKS.md` §6) |
| POST   | `/proposals/:id/decide` | `{ action: "accept" \| "reject", input?: object, reason?: string }` → the record after the decision. `accept` merges `input` (one level) onto the proposal's, re-parses with the step's schema (400, still pending, when it does not fit), records the decision, runs the step under a minimal context (the decider — the request's actor — as `ctx.actor`, the proposing run's principal binding its secrets, its job, the registry), and records `result`. `reject` records `reason`, runs nothing. 403 `admin_required:`, still pending, for an `accept` of a proposal only an admin accepts (`approver: "admin"`) by anything but full scope. 409 with the record once decided (`failed` may be accepted again); 409 too, still pending, while a proposal its step waits for (`StepDef.after`: `meta/set-automation` waits for a pending `meta/publish-workflow` of its workflow) is pending; 400 for a step no longer in the registry; 404 |

A step that reaches past this strut — `strut/run-workflow`, another org's
strut — holds to the host's gate by any route: when a host delta's `approve:`
names it (`createStrut({ job, orchestrator, builder })`), it runs only as an
accepted proposal (`ctx.proposal`, set by the apply alone). A workflow step
(the builder's `remote` branch: `job/start { peer }`, or
`meta/run-workflow builder` with `input.peer`), `meta/run-step` or another
agent's ungated tool is refused. No host gate: unchanged.

The steps `proposal/list` ({ job?, session?, workflow?, status?, input?,
limit? } → `{ proposals: [brief], more? }`, at most `limit` (50), `more:
true` when there are others; `workflow` keeps those a run of that workflow made,
`input: true` adds each one's `input`) and `proposal/get` ({ id } → the
record) are the same reads for an agent. Called from an app's page, or in a
run an app launched, `proposal/list` holds the list to the viewer's own, as
a person token's; strut's own page, in its own call, also lists an ADMIN
viewer the proposals made in no conversation (`pageSees`: an automation's,
the dream's changes to the Concept tree, §14.13), which their session
already reads at `GET /proposals`. A page's own
`proposal/get` also answers `viewer: { admin, decides }`: whether its
viewer is an admin here (`AppRef.admin`, §14.1), so a card shows "An admin
must approve this" in place of an Accept the decision would refuse; and
whether they decide this one at all (`decides`: their own ask's card, any
card only an admin accepts for an admin, one made in no conversation for an
admin), so someone else's card in a shared conversation says whose it is in
place of buttons. `proposal/standing`
({} → `{ admin? }`) says whether the person a run is for is an admin here,
by the same records (`AppRef.admin`, else the launch the run came from),
`admin` left out when nothing says; the orchestrator puts a line before an
admin's message from it. `proposal/decide`
({ id, action: "accept" | "reject", input?, reason? } → the record after the
decision) is the decide route for strut's own app (§14.10): it runs only as
a first-party page's own call, decides only its viewer's proposals — and,
for an admin, one made in no conversation and any one only an admin accepts,
whoever's ask made it — accepts one only an admin
accepts only when the viewer is an admin, and an agent never runs it.

## 13. Sessions — a browser signs in

The key is a deployment secret; a browser facing the internet should hold
something shorter-lived. The login trades the key for an HttpOnly cookie the
page cannot read, signed under the same secret as a file token
(`STRUT_API_KEY`, else `STRUT_SECRET_KEY`) and stateless like one: no store,
and rotating that secret ends every session.

| Method | Path            | Description |
| ------ | --------------- | ----------- |
| POST   | `/auth/session` | `{ key, actor? }` or `{ ticket, embed_origin? }` → 200 `{ actor?, exp, role?, embedOrigin? }` + `Set-Cookie: strut_session=…; Path=/; Max-Age=…; HttpOnly; SameSite=Lax[; Secure]`. Open to anyone (it IS the login); a wrong key is a `401` after half a second; `400` with no key configured. `actor`: who is signing in, ≤ 120 chars. A `ticket` (below) sets the same cookie naming the ticket's actor and `role` — an `actor` beside it is ignored; one expired, already used, forged or malformed is a `401 { error }`. `embed_origin`: the host origin the ticket arrived beside, which the session keeps as `embedOrigin`, the host that may frame the UI for it (§13.1 "Who may frame it"); a bare http(s) origin, anything else dropped. The key login names no role and no host |
| GET    | `/auth/session` | `{ actor?, exp, role?, embedOrigin? }` of the session the request carries — `role` the ticket's (`admin` \| `member` \| `visitor`), none for the key login; `embedOrigin` the host it was framed for; a visitor's session (§13.2) as cookie or bearer; `404` for a request the key authenticated |
| DELETE | `/auth/session` | clears the cookie → `204`; needs no credential |
| POST   | `/auth/ticket`  | `{ actor, role?, name? }` → 200 `{ ticket, expiresAt }` (`cache-control: no-store`): a SIGN-IN TICKET for that person. `name`, a string: the person's name as the host knows them, kept as a host's (§13.3); `null` is none, anything else not a string `400`. `full` scope only — the deployment key, its session or an admin's, or strut's own in-process request; a peer key, a person token or a member's session is `403`, no credential `401`. `actor` required, ≤ 120 chars, no line break (`/peers/tokens`'s rule); `role` `"admin"`, `"member"` or `"visitor"` (§13.2), **a member when left out** (§13.1); `400` otherwise, and with no key configured. `expiresAt`: ms since the epoch, a minute out |

`exp` is the session's end in ms since the epoch — `STRUT_SESSION_HOURS`
(default 12) from the login. `Secure` is set when the request came over
https (directly, or `x-forwarded-proto: https`).

A request carrying a valid cookie from the key login, or an admin's ticket,
is the key's equal — every route, `full` scope, never more — and its
`actor` is stamped on what it launches and
publishes (`x-strut-actor` beside it is ignored). Two CSRF rules: a request
that is not a `GET`/`HEAD` is honored only with the header `x-strut-ui: 1`
(the UI sends it on every call; a cross-site form cannot), and a file read
(`/artifacts/:runId…`, `/jobs/:id/files…`, or a peer's through
`/peers/<id>/…`) never opens on the cookie alone — fetch the listing with
the header, which mints the `?t=` token (§5), and read the files with that;
a peer's file, which no `?t=` opens here, is read with the header.

```bash
curl -s -c jar.txt -X POST localhost:3000/auth/session \
  -H 'content-type: application/json' -d '{"key":"'"$STRUT_API_KEY"'","actor":"evan"}'
# → { "actor": "evan", "exp": 1790479689808 }
curl -s -b jar.txt localhost:3000/workflows                       # a read: the cookie alone
curl -s -b jar.txt -H 'x-strut-ui: 1' -X POST localhost:3000/workflows/hello/run -d '{}'
curl -s -b jar.txt -X DELETE localhost:3000/auth/session           # → 204, cookie cleared
```

### 13.1 A host signs one person into the UI it frames

The standalone twin of mcp's `/mint-token` JWT handed to `/lab/?key=`: a
host that frames strut's own UI for its people (stadeum) never puts the key
in a browser. Its SERVER, holding the key, mints a ticket for the person —
the actor is the host's to name, an opaque string strut stamps on what the
session does — and frames the UI with it:

```bash
curl -s -X POST https://strut.acme.com/auth/ticket \
  -H "authorization: Bearer $STRUT_API_KEY" -H 'content-type: application/json' \
  -d '{"actor":"evanfeenstra-cm3k9x","role":"member","name":"Evan Feenstra"}'
# → { "ticket": "strut-ticket.eyJhY3Rvci….3q2…", "expiresAt": 1793813291223 }
# frame: https://strut.acme.com/?ticket=strut-ticket.…&app=strut%2Fjamie&solo=1&theme=light
```

The ticket is `strut-ticket.<base64url claims>.<hmac>`, claims `{ actor,
role, exp, jti }`, signed under the session's secret. It lives 60 s and trades
ONCE: a redeemed `jti` is remembered in memory until it expires (a restart
forgets them). Mint one per page load.

The UI, loaded with `?ticket=`, posts it to `POST /auth/session { ticket }`
(with `x-strut-ui: 1`, and `embed_origin`: the host's origin, when the
server vouched for it — "Who may frame it" below) before any other request, takes `ticket` off the
address bar with `history.replaceState` — every other param (`app`, `solo`,
`wf`, `run`, `embed_origin`, `input`) kept as written — and carries on
signed in as that person. The ticket wins: a key or a session the browser
held before is dropped either way. Refused, the page says the sign-in link
expired and to reload from the host — never the Settings → Connection key
prompt — and so it does when that session later ends, telling the host
first (`strut:signed-out`, §14.3) so a host that listens signs the person
in again and the notice is never read.

**Admins and members** (`plans/member-rights.md`). The ticket's `role` is
the host's own word for the person: an **admin** runs the box, a
**member** uses its apps. The session keeps it (`GET /auth/session` says
`role`). An admin's session is the key's equal, the operator console
included. A member's is scope `member`: it is not the key's equal
anywhere — not at the gate, not on a route's own key check, not on the
dictation socket — and the gate passes it exactly what strut's page calls
to show an app alone (`?app=<name>&solo=1`):

| Route | For |
| ----- | --- |
| `GET /auth/session` | who is signed in, and as what |
| `GET /apps`, `GET /apps/:name/versions` | finding the app; the side panel's versions |
| `GET /apps/:name/:version/files[/…]` | the document; the listing mints the app's identity |
| `GET /brand` | the style the app is shown in (§14.12) |
| `POST /mcp` | the page's calls: `step_run` alone, run as the member under the app's grants, as a person token gets (§14.3); `GET` / `DELETE /mcp` answer 405 |
| `POST /apps/:name/channel-ticket` | the app's channels (§14.11) |
| `GET /artifacts/:runId[/…]`, `GET /jobs/:id/files[/…]` | a file the app hands the side panel, under §13's file rule |
| `GET /jobs/:id/urls` | what a job holds at an address (a pod's app), which the side panel frames when the app links `?job=<id>&hold=<kind>` |

Every other route is `403` — reads included, and a route a host mounts
later. What is open to anyone stays open (`GET /health`, which tells a
member `{ ok: true }` alone; `/auth/session`; a `?t=` file token; a
channel ticket; `/public/*`). A member who opens strut directly gets the
list of the apps here, strut's assistant first, each opening alone — never
the console; `?app=…` and `?artifact=…` open alone for a member with or
without `solo=1`. A ticket with no role, including one minted before
roles, signs in a member: a host that does not say signs nobody in with
the console. It is not a sandbox: what a member's apps can do (Jamie
starts a builder job as them), the member can — except what only an admin
accepts: installing a package (`package/install`, `approver: "admin"`, §12)
is an admin's decision whichever door it comes through, so a member's
Jamie neither proposes one nor accepts one, and tells them to ask an admin.

**Same site only.** The cookie is `SameSite=Lax`, so a framed page gets it
only when strut and the page framing it are SAME-SITE — `strut.acme.com`
framed by `acme.com` (or `app.acme.com`). Framed by another site, the
browser neither stores nor sends the cookie: the trade spends the ticket,
and the next request is a 401. Serve strut from a subdomain of the host's
own site.

**Who may frame it.** Same-site is not the host's alone — every hosted box
is a `<box>.stakwork.ai`, same-site with every other — so the cookie does
not decide who frames the UI; the browser does. On a strut with a key,
every page of the UI is served with `Content-Security-Policy:
frame-ancestors 'self' <host>` and `cache-control: no-store`. `<host>` is
the origin the host named as `&embed_origin=` beside a ticket that is
LIVE (signed here, in its minute, not yet traded) — only a host holding
the key mints one — and the page trades the ticket with it (`POST
/auth/session { ticket, embed_origin }`), so the session keeps it and a
reload (the cookie, no ticket) is framed by the same host. With neither,
`frame-ancestors 'self'`: a page that only names a host, same-site or not,
signed in or not, is refused a frame by the browser. Nothing changes for
a host that frames as stadeum does (`?ticket=…&embed_origin=<its own
origin>`), and nothing for a page opened top-level (Peel's web views, a
browser tab). A visitor's page of a public app (`?app=…&solo=1&public=1`,
§14.3; a served box's and a custom domain's pages) is anyone's to frame,
as an index's store frames it from another server. A strut with no key
(dev mode, or behind a host's gate as mcp's `/lab`) sends no
`frame-ancestors`: the gate in front decides. The page is told the same
origin (`<meta name="strut-embed-origin" content="<host>">`, empty for
none; no meta with no key), which is where it posts `strut:location`,
`strut:ready`, `strut:open` and `strut:signed-out` and the only origin it
takes `embed_page` on (§14.3).

**The sockets.** A WebSocket handshake carries no custom header and needs
no preflight, and a same-site page's carries the cookie. So an upgrade
from a page of another origin — the browser's `Sec-Fetch-Site` anything
but `same-origin`, or with no fetch metadata an `Origin` naming another
host than the one asked for (`x-forwarded-host`, else `host`) — is
admitted without this origin's cookies: `/rooms`, `/channels` and
`/audio/stream` open to it only with a credential of its own (a channel
ticket, the key, a person token).

### 13.2 Visitors — a public app's players sign in with a key

`plans/app-repos.md` §5; `src/visitors.ts`. A visitor of a PUBLIC app
(§17) is anonymous until they sign in: they sign strut's CHALLENGE with a
key and are then that key's actor on this server. Strut keeps no key and no
account — it checks a signature and keeps a session. The server's public
view says how one signs in (`visitors`, §17: on a served box,
`serve.yaml`'s `signIn`, `visitorKey`, `limits`). A record that names no
method offers `sphinx` and `key` once an app is in the public view
(`plans/browser-workers.md`: a browser with no Sphinx wallet signs in with
a key it makes and keeps); `signIn: []` is none, and nobody signs in.

The visitor may also be another strut server's person: its `remote`
signs in with a key it keeps for them (method `key`, §21 "Signing in as
the run's person"), so a public run it launches here is theirs (§17.4).
Offer `key` for that.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/visitors` | `{ methods, visitorKey, actor?, exp? }`: the sign-ins offered here and who this request is signed in as. Open to anyone, CORS `*` (below) |
| GET    | `/visitors/challenge` | `{ challenge, exp, methods, visitorKey }` (`cache-control: no-store`). `404` with no method named; `503` with no `STRUT_API_KEY` or `STRUT_SECRET_KEY` to sign it. Open to anyone |
| POST   | `/visitors/session` | `{ challenge, method, …, name? }` (`name`: the visitor's own name, kept as theirs once the sign-in holds (§13.3); one that is not a string is dropped and the sign-in still holds. Method `sphinx`: `{ challenge, method, key, sig, address?, name? }`, `name` the account's alias from `sign_in`; `address` is the account's own Sphinx address `<pubkey>_<lsp_pubkey>_<scid>`, kept in the session's signed claims for a worker's payout (plans/human-steps.md §8.2) only when its pubkey is the `key` that signed — else dropped, and the sign-in still holds; the answer never carries it) → `200 { actor, token, exp }` + `Set-Cookie: strut_visitor=…` (HttpOnly, SameSite=Lax), or for `lnurl` `202 { pending, … }`. `401 { error }`: a challenge expired, spent, for another host or not strut's; a signature that does not hold; a method not offered. `400`: no such method, or `ticket` (traded at `POST /auth/session`). Open to anyone |
| DELETE | `/visitors/session` | clears the visitor's cookie → `204` |
| GET    | `/visitors/lnurl` | LNURL-auth's callback (LUD-04): `?tag=login&k1&sig&key` from the WALLET → `{ status: "OK" }` or `{ status: "ERROR", reason }`. Open to anyone, CORS `*` |
| POST   | `/visitors/withdraw` | A worker who signed in with `key` withdraws (§22 "Withdraw with no Sphinx address"): `{ challenge, key, sig, invoice }`, or `{ challenge, key, sig, address, msat }` for a Lightning address, with the visitor's session. `challenge` is a fresh one of `GET /visitors/challenge`; `key` and `sig` are hex, the browser's public key (SEC1) and its signature (r ‖ s, ECDSA P-256 over SHA-256) over `strut-payout:<challenge>:<invoice>` or `strut-payout:<challenge>:<address>:<msat>`, each part exactly as sent. → `task/withdraw`'s answer, `{ state, key, msat, feeMsat, maxFeeMsat, error? }`; no task store is read or written, so a person with no worker record withdraws alike. `401` with no session, a challenge that is spent, expired or another host's, or a signature that is not the session's key's over that challenge and destination (nor the key of a browser that signed in as them by a live no-Peel invite's link); `400 { error, code }` for `bad_request`, `bad_invoice` (not one, no amount, run out, already used here) and `bad_address` (not one, or its server gave no invoice for exactly the amount that carries its metadata's hash); `409 { error, code, maxMsat?, out? }` for the step's refusals (`no_address` for a session that is not a browser key's, `payouts_off`, `below_minimum`, `over_balance`, `payout_out`, …). A HOST page's call: an app's frame reaches only the app door, where `task/withdraw` takes an amount and nothing else. CORS `*` |

**From another origin.** Every `/visitors` route answers CORS `*`, and a
preflight (`OPTIONS`, open to anyone) allows `content-type`,
`authorization` and `x-strut-ui`: another strut's UI hosting this server's
public app (§17.9) signs its visitor in HERE, with no credential of its own,
and sends the token as `Authorization: Bearer` (`GET /visitors`) or
`x-strut-visitor` (`POST /public/mcp`) — the cookie a cross-site answer
sets is never stored.

**The challenge** is `strut-visitor.<base64url claims>.<hmac>`, claims `{
host, visitorKey, nonce, exp }`, signed like a sign-in ticket. It lives 60 s,
is bound to the request's host (`x-forwarded-host`, else `Host`, without
the port), and is spent ONCE — after its signature holds, so a challenge
someone only saw cannot be burned. `visitorKey` is `root` (one actor on
every box: the same key signs everywhere) unless the app asks for `domain`,
where a provider holding a root key signs with a child derived from the
host (LUD-05), and a method that cannot derive (Nostr) is not offered.

**Methods** — where the key lives is the client's; strut verifies:

| `method` | Body | Verifier | Actor |
| -------- | ---- | -------- | ----- |
| `key` | `{ challenge, method, key, sig }`: `key` the SEC1 public key (hex), `sig` WebCrypto's ECDSA P-256 / SHA-256 signature over the challenge's UTF-8 bytes (r ‖ s, hex) | `ecdsa-p256` | `p256:<compressed key hex>` |
| `nostr` | `{ challenge, method }` with `Authorization: Nostr <base64 event>`: a NIP-98 event (kind 27235) whose `u` is this URL, `method` `POST`, `payload` the sha256 of the exact body, `created_at` within a minute | `bip340` over the event id | `secp:<x-only hex>` |
| `lnurl` | `{ challenge, method }` → `202 { pending, k1, exp, url, lnurl }`: show `lnurl` (LUD-01 bech32) as a QR code; the wallet calls `/visitors/lnurl`; then `{ challenge, method, k1 }` again → `202 { pending }` until it has, then the session (once). The challenge is spent at the first call; the login waits 5 minutes | `ecdsa-secp256k1` (DER over `k1`) | `secp:<x-only hex>` |
| `sphinx` | `{ challenge, method, key, sig }`: the person's Sphinx account through the wallet that holds it (Peel, asked with `specs/WALLET.md` §1.2's `sign_in`). `key` the compressed secp256k1 key (33 bytes, hex); `sig` a Lightning signed message over the challenge's UTF-8 bytes — 65 bytes `[31 + recovery id] ‖ r ‖ s`, recoverable ECDSA over sha256(sha256(`"Lightning Signed Message:"` ‖ challenge)), hex, as sphinx-rs's `sign_bytes` makes it. The key the signature recovers must be `key`. Root or the domain's child key alike: the wallet derives the child (LUD-05) when the challenge asks | `ln-message` | `secp:<x-only hex>` |
| `ticket` | not here: a host's server mints `POST /auth/ticket { actor, role: "visitor" }` and the page trades it at `POST /auth/session { ticket }`, which answers `{ actor, exp, role, token }` and sets the visitor's cookie | — | the host's `actor` |

`webauthn` is a verifier name kept for passkeys; none is built.

**The session** is signed like an admin's (§13), `role: "visitor"`, in a
cookie of its OWN (`strut_visitor`: signing in on a box never replaces the
operator's console session on the same origin) and lives 30 days. The
answer's `token` is the cookie's value and works as one as
`Authorization: Bearer <token>` — what strut's host page sends when the
browser drops the cookie, framed by another site — or `x-strut-visitor:
<token>`, beside a credit token on `/public/mcp`. The cookie keeps §13's
CSRF rule (a write needs `x-strut-ui: 1`).

**Scope `visitor`.** Not a member. Past what is open to anyone (`/public/*`,
`POST /public/mcp`, `/visitors/*`), the gate passes `GET /auth/session`
and `POST /apps/:name/channel-ticket` — a public app's, at the version the
public view serves, naming the visitor — and every other route is `403`.
On `POST /public/mcp` a signed-in visitor's page (§17) may also:

- `app/state`: its own, kept across visits;
- `app/report-error`;
- graph writes on the types the app declares (`data.graph`), each KEPT as a
  `step:<type>` run with the visitor as actor, and `graph/find` on those
  types; the graph reads see those types' nodes besides what the public
  view shows; never a `namespace`;
- `run/launch` of a granted workflow whose closure spends nothing (no
  `agent`, `llm`, `acp/prompt`, `graph/walk`, `remote/*`), as the visitor,
  with `input` and `key` alone — and the run reads of its own runs of one
  (`actor`'s, launched from an app); a workflow that spends launches only
  if it is runnable, through the public run door (§17);
- a WORKER's step the app grants — `task/next`, `task/submit`,
  `task/skip`, `task/file`, `task/me` (§22) — the visitor the worker:
  never kept as a run, and not a daily write;
- `people/names`, when the app grants it: the visitor's own name alone
  (§13.3).

Everything else is the anonymous visitor's rule. **Limits**: each visitor's
writes (state sets, graph writes, error reports) and launches per UTC day —
1 000 and 100 by default, the public view's `visitors.limits` over them.
Visitors who share an address are counted apart. Past one, the call is
refused `visitor_limit: …`.
Counted in memory: a restart starts the day over.

```bash
curl -s https://moon.game/visitors/challenge
# → { "challenge": "strut-visitor.eyJob3N0Ijoi….Zk3…", "exp": 1794…, "methods": ["key","lnurl","nostr"], "visitorKey": "root" }
curl -s -X POST https://moon.game/visitors/session -H 'content-type: application/json' \
  -d '{"challenge":"strut-visitor.…","method":"key","key":"04ab…","sig":"3c9f…"}'
# → { "actor": "p256:02ab…", "token": "eyJhY3Rvci….hZ…", "exp": 1797… }
```

### 13.3 People — a name per person

`plans/people-and-hosts.md` §1; `src/people.ts`. Strut keeps one small
record per person, their name, in `<dataDir>/people.db`. Whoever learns a
name writes it:

| Who says it | How | Kept as |
| ----------- | --- | ------- |
| A host signing a person in | `name` on `POST /auth/ticket` (§13.1) | `host` |
| A person signing in to a public app | `name` on `POST /visitors/session` (§13.2): strut's UI sends the alias Peel's `sign_in` answers (`specs/WALLET.md` §1.2) | `self` |

A name is one line, at most 80 characters, trimmed: whitespace and control
characters fold to one space, and it is cut at 80. A host's name is never
replaced by one a person gave themself; within each kind the newest wins.
A name is for showing. Nothing checks it, and two people may share one.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/people?actor=…&actor=…` | → `{ people: { "<actor>": { name? } } }`: each actor asked, with `name` when one is kept. At most 200 actors (`400` past it, or for an actor empty or over 512 characters). `full` scope only: a peer is `403`, and the gate refuses a member's and a visitor's session |

**An app's page** reads the same with the step `people/names { actors }`
(`effect: "read"`; the kit's `useNames`), granted like any step. It answers
the same shape. On a signed-in visitor's page it names the visitor alone —
every other actor answers with none — and an anonymous visitor's page
reads none. No other answer carries a name: runs, tasks and conversations
keep the actor, and a page asks for the names of its list once.

```bash
curl -s "https://strut.acme.com/people?actor=evanfeenstra-cm3k9x&actor=secp:3fa2…" -H "authorization: Bearer $STRUT_API_KEY"
# → { "people": { "evanfeenstra-cm3k9x": { "name": "Evan Feenstra" }, "secp:3fa2…": {} } }
```

With no name of their own, a person's name is the one on an account linked
to them (§13.4), the newest link's.

### 13.4 Hosts — a host key, and accounts linked to people

`plans/jamie-in-tribes.md` §1, §3, §5.1, §5.2; `plans/people-and-hosts.md`
§2; `src/auth.ts` "Host keys", `src/people.ts`. A HOST is a program that
brings people to strut: it knows who is speaking and where, launches each
turn as that person, and carries the answer back. The Sphinx daemon on a box
is the first. It holds a HOST KEY, narrower than the deployment key:
`STRUT_HOST_KEYS="sphinx:<token>"` (a comma between hosts) names each host
and its token, sent as `Authorization: Bearer <token>`. The name is also the
KIND of account it vouches for.

**An account** is a key on a medium, spelled `<kind>:<key>`: `sphinx:<66
hex>`, the pubkey as the daemon and an address spell it. A person LINKS one
to themselves; one person per account, a person may hold several. Who an
account is (`actorOf`): the person it is linked to; else, for a Sphinx key,
the key's own actor (`secp:<the key without its first byte>`, what a signed
sign-in with it gives), UNLINKED; else nobody.

**What a host key may do**, as the person it names in `x-strut-account:
<kind>:<key>` (its own kind; another is `400`). Every other route is `403`,
reads included.

| Method | Path | As whom | Description |
| ------ | ---- | ------- | ----------- |
| POST   | `/workflows/:name/run` | a linked person | A turn of a CONVERSATION workflow (one with `params.wake`) on the host's own conversation: `input.session` under `host/<name>/`. With `input`, `wake`, `callback` and `attachments` alone: `params`, `paramOverrides`, `runId`, `settings`, `conversation`, `branch`, `job`, `title`, `mcp` and `jobCallback` are `403`. `run.start` records `origin: "host"` and `host: "<name>"`; strut wakes it like a person's turn (§9.1). Never an admin's: a step only an admin accepts proposes nothing in it (`admin_required:`), nor in the jobs and wakes it starts. Its agents' sessions open under `host/<name>/` |
| GET    | `/conversations/item?id=` | — | One of the host's own conversations (`host/<name>/…`), whoever spoke in it; any other id is `404` (§9.1) |
| GET    | `/proposals`, `/proposals/:id`, `/proposals/changes` | — | The proposals made in the host's own conversations (`by.conversation`, else `by.session`, under `host/<name>/`), whoever they were made for: listed, by id, and on the feed, as §12 reads them. Any other proposal is `404` by id and left out of the list and the feed. How the host learns a proposal it posted was decided elsewhere (with the person's own token, or in the Jamie app) |
| POST   | `/proposals/:id/decide` | a linked person | A proposal made in one of the host's conversations, decided as the person it was made for (anyone else `403`, a proposal elsewhere `404`), never as an admin |
| PUT    | `/hosts/me` | — | `{ account, hook }` → `200 { name, account, at, base? }`: who the host is on its medium (`account`, its own key, bare or as `<kind>:<key>` of its own kind; handed to Peel with each place, `POST /people/places`) and where strut nudges it when its places change and hands it a workflow's post in one (`hook`, an http(s) URL of at most 2,000 characters; "Posts in a place", below). Kept in `people.db`; the latest wins. `base` is strut's public address for the host to link back to: `STRUT_PUBLIC_URL` without its trailing `/`, the `url` a link challenge names (so it equals the address Peel is linked to). Without `STRUT_PUBLIC_URL` there is none, never the request's origin: a host reaches strut on the box network (`plans/tribe-cards-from-a-box.md` §1). `400` for an account or hook that is not one. The Sphinx daemon sends it at every start |
| GET    | `/hosts/places` | — | `{ places: Place[] }`: the host's places, every linker's, the oldest first, each with `linkerName` (below) |
| DELETE | `/hosts/places/:key` | — | `{ removed }`: a place the host no longer answers in (it was removed from the tribe, or couldn't join its link) |
| POST   | `/mcp` | the account's person, or (where the app says `unlinked: true`) the key's own actor | `step_run` on an app's tools its `hosts:` lists for this host (§13.5) |

A launch or a decision with no `x-strut-account` is `400`; with an account
nobody linked, `403 not_linked:` — the host falls back to someone who is (a
tribe's linker). The deployment key is no host: `/hosts/*` answer it `403`.

**`x-strut-account-name`**, beside `x-strut-account` on any of these
routes: the name the speaker goes by there, as they wrote it,
percent-encoded (`encodeURIComponent`). It is kept as the person said it
of themself (`self`, never over a name a host gave at sign-in, §13.3): on
the account when it is linked — read beneath the person's own name — else
as the name of the key's own actor (a Sphinx key's `secp:`). One line, 80
characters. Malformed, or without `x-strut-account`, it is `400`.

```ts
interface AccountLink {
  account: string;   // "<kind>:<key>"
  kind: string;      // the host's name: "sphinx"
  key: string;       // a Sphinx key: 66 hex, lowercase
  actor: string;     // the person
  address?: string;  // where the account is reached
  name?: string;     // the account's own name, as its holder wrote it
  host?: string;     // the host that vouched for the key; none for a link Peel made (§13.6)
  at: number;        // when it was linked (ms)
}
```

A person's own links are listed, made and removed in Jamie's Connect (the
`account/*` steps), or by a host that draws them in its own settings, with
the deployment key and `x-strut-actor`: `/people/accounts` (§13.6, "From a
host's settings"). Neither is a host key's route.

**Places** (`plans/jamie-in-tribes.md` §4, §5.4). A PLACE is where a person
asks a host to answer, as them: a tribe, to the Sphinx daemon. A person
links one with the token Peel holds for the box (§13.6); the host keeps
what it is in to the list. Each change to a host's places (a link, or a
link that moved; a removal; the linker's account unlinked, which takes its
places with it) POSTs `{ event: "places" }` to the host's `hook`, as a
callback is posted (retried briefly, then dropped). It names no place: the
host reads `GET /hosts/places` and joins and leaves to match, and reads it
at start and now and then besides, so a lost nudge costs a delay.

```ts
interface Place {
  host: string;        // the host's name: "sphinx"
  key: string;         // the place on its medium: a tribe's pubkey
  link: string;        // how the host joins it: the tribe's link
  name?: string;       // what the person saw it called
  account: string;     // the linker: "<kind>:<key>", what the host launches a turn as when the speaker is nobody here
  linkerName?: string; // the linker's name as strut shows it (§13.3); GET /hosts/places alone
  at: number;          // when it was linked (ms)
}
```

```bash
# The daemon, at its start:
curl -s -X PUT https://strut.box.example/hosts/me -H "authorization: Bearer $HOST_TOKEN" \
  -H "content-type: application/json" -d '{"account":"03b0…","hook":"http://treasury:8095/strut/places?token=…"}'
curl -s https://strut.box.example/hosts/places -H "authorization: Bearer $HOST_TOKEN"
# A mention in a tribe, as Ada:
curl -s https://strut.box.example/workflows/orchestrator/run -H "authorization: Bearer $HOST_TOKEN" \
  -H "x-strut-account: sphinx:02ab…" -H "content-type: application/json" \
  -d '{"input":{"prompt":"Ada: @jamie what did we decide?","session":"host/sphinx/3f9a0c21b7e4"},"wake":true,"callback":{"url":"http://treasury:8095/strut/end?m=1&token=…"}}'
```

**Posts in a place** (`plans/place-posts.md`; `src/people.ts`
`placesCapability`). A WORKFLOW posts in a linked place with the
`place/post` step, `{ host, key, text, reply?, id? }`; it runs only as a
step of a workflow, never an agent's tool, a single-step run (`step_run`,
`meta/run-step`, `POST /steps/:type/run`) or a proposal's apply
(`workflow_only:`). The run's person (who launched it, else the workflow's
owner) must hold a linked account of the host's kind (`not_linked:`), the
place must be one of the host's here (`no_place:`), and the host must be
ready (`no_host:`). Strut then hands the post to the host's `hook`, the
same URL its places' nudge goes to, and waits for the answer:

```json
POST <hook>
{ "event": "post", "id": "9f86d081884c7d659a2feaa0c55ad015", "key": "<the place's key>",
  "text": "…", "reply": "<a message id>", "run": "<runId>", "workflow": "morning-digest" }
```

| Answer | Means | The step |
| ------ | ----- | -------- |
| `200 { id, sats? }` | Posted: the message's id on the medium (what a later `reply` takes), and what it paid | `{ id, sats? }` |
| `200 { id, again: true }` | This id was posted before: nothing posted now | `{ id, again: true }` |
| `4xx { error, code }` | Refused: `no_place` (no such place), `not_joined` (a place it isn't in yet), `bad_reply` (no such message there) | fails `<code>: …`, at once |
| `502 { error, code }` | The medium refused the send (`send_failed`): nothing kept, so the same id may try again | fails `send_failed: …`, at once |
| no answer, `429`, another `5xx` | Tried again after 1 and 5 s, 30 s a try | then fails `host_unreachable:` |
| `2xx` with no `id` | A host from before posts (it answers the nudge `{ ok: true }` whatever the body) | fails `host_cannot_post:`; nothing posted |

`id` is 32 hex: a hash of the run's workflow and the step's `id`, or, with
none, of the run and the step's path. The host posts one id once, so a
retry, a resumed run and a lost answer post once. `reply` is omitted when
the step names none. Errors name the hook's origin, never its URL.

`place/list` answers the places of each host whose kind of account the
run's person holds, `{ places: [{ host, key, name? }] }`: never a link or a
linker. A host takes posts by answering `{ event: "post" }` on its hook as
above, and has places in this table; that is all strut asks of one.

### 13.5 A host calls an app's tools

`plans/people-and-hosts.md` §3; `src/apps/tools.ts` (`hostRefusal`).
Besides launching turns, a host key (§13.4) may call the tools an app lists
for it, directly, as the person who spoke: an email gateway handing a
message to a ticket app, the Sphinx daemon a DM to an inbox. The app says
who may call what in its `app.yaml`:

```yaml
hosts:
  sphinx:                    # the host key's name in STRUT_HOST_KEYS
    steps: [tickets/receive] # the step types it may call (globs as grants.steps)
    unlinked: true           # an account nobody linked may be the caller
```

Only a person's publish (`POST /apps`, a package a person installs) and
strut's own seeded apps write `hosts:`. A model's (`app/publish`,
`app/look`) may keep the active version's `hosts:` or less, and is refused
naming what it adds (a host, a step, `unlinked: true`).

The door is `POST /mcp` with the host key and `x-strut-account` (none:
`400`), JSON-RPC as §11, with ONE tool:

```ts
step_run { app: string /* the app's name: its live version runs */, type: string, config?: object, input?: unknown }
```

| Check, in order | Refused with |
| --- | --- |
| An account with a person: linked, or a Sphinx key's own `secp:` | `403 not_linked:` (HTTP, before the tool) |
| The app exists | `403`, `no app "…"` |
| Its `hosts:` names this host | `403`, `hosts: does not name "…"` |
| Its entry's `steps` lists the type | `403`, `not one this app lets … call` |
| An unlinked account only where the entry says `unlinked: true` | `403`, `not_linked: … does not say unlinked: true` |
| What no caller of an app's tools does: a paid or shell step (`llm`, `agent`, `exec`, …), a sealed step, `run/*` outside `grants.workflows`, a graph write on a type `data.graph` does not declare | `403`, as for a page (§14.1) |

The step runs as that account's person (or the key's own actor), with
`ctx.app` the app and `ctx.host = { name, account, unlinked }`, on the
shared services bag alone: no admin door, no worker's calls, nothing that
pays or sends. It is never first-party or an admin's. Nothing is kept as a
run unless the step's own claim keeps it.

**It is synchronous.** The answer is ONE JSON body (`content-type:
application/json`, never a stream), sent once the step is done: the
JSON-RPC result carrying the step's whole output, as §14.1's `step_run`
does. The HTTP status says how it ended, so a host sends again until a
`2xx` and a `2xx` means the tool finished:

| Status | |
| --- | --- |
| `200` | Every call in the request finished (a `tools/list` or `initialize` too) |
| `403` | Refused: one of the checks above |
| `500` | The step itself failed (its message in the result) |
| `400` | A call the tool could not take: unknown tool, bad arguments, a JSON-RPC error, or a `config` the step's input does not take (`<type> cannot take this config: <field>: …`), which is checked before the step runs. A config with `input` beside it has its templates resolved first, so the step checks it and a bad one is a `500` |
| `413` | The request is over 36 MiB (`HOST_CALL_BODY_MAX_BYTES`: a 25 MiB file as base64, with room for the rest). Every other caller of `/mcp` keeps its own cap |
| `406` | No `Accept: application/json, text/event-stream`: MCP's rule, though the answer is never a stream |

```bash
curl -s https://strut.box.example/mcp -H "authorization: Bearer $HOST_TOKEN" \
  -H "x-strut-account: sphinx:02ab…" -H "x-strut-account-name: Ad%C3%A1" \
  -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"step_run","arguments":{"app":"tickets","type":"tickets/receive","config":{"text":"hello"}}}}'
```

### 13.6 Peel links to a box

`plans/people-and-hosts.md` §2.1 (ruling 9); `src/auth.ts` "Link
challenges", `src/people.ts`. A person signed in here links their Sphinx
account by having Peel sign a challenge their own page shows. Peel's key is
the lasting credential: no device flow, no device record.

1. **The challenge.** In the Jamie app, Connect → **Link Peel** calls the
   step `account/link {}` → `{ challenge, exp, link, qr }`; a host that
   links Peel in its own settings calls `POST /people/accounts/challenge`
   for the same (below). `challenge` is
   `strut-link.<base64url { host, actor, name?, nonce, exp }>.<hmac>`,
   signed like strut's other tokens, naming the viewer (and their name, for
   Peel to show), ten minutes, good once. `host` is the host name in
   strut's address as the page's request reached it (`STRUT_PUBLIC_URL`
   first). `link` is `peel://strut/link?url=<that address, mount path
   included>&challenge=<…>`, both percent-encoded; `qr` is it as a QR, an
   SVG data URL. Refused to anything but a first-party page's own call for
   its viewer, as the other `account/*` steps are: a challenge is worth the
   person it names.
2. **Peel signs** the challenge's UTF-8 bytes as a Lightning signed message
   with its account key (child 0), as its visitor `sign_in` does
   (`specs/WALLET.md` §1.2), and posts it with no other credential.
3. **The token.** A person token ("A person's token" at the top: scope
   `peer:person`) whose claims also name the account, for seven days. On
   every request strut checks that the account is still linked to the
   token's actor: removing the link (`account/unlink`, Connect's Remove)
   ends it at once (`401`). Peel renews it by signing again.

| Method | Path | Description |
| ------ | ---- | ----------- |
| POST   | `/people/link` | `{ challenge, key, sig, name?, address? }` → `200 { actor, name?, token, exp }` (`cache-control: no-store`). `key`: the compressed secp256k1 key, 66 hex; `sig`: the Lightning signed message, 65 bytes as hex. Links `sphinx:<key>` to the challenge's `actor`, keeping `name` (the account's own, its alias: one line, 80 characters) and `address` (`<key>_<lsp key>_<scid>`, naming the same key) on the account. The answer's `name` is the person's as strut shows it (§13.3). `401 unauthorized:` for a challenge not strut's, expired, for another host, already used, or naming nobody (a renewal's), and for a signature that does not hold — a refused signature does not spend the challenge; `400` for a key, sig, name or address that is not one; `409 linked_elsewhere:` when the key is linked to another person (they remove it first); `413` past 8 KB; `503` with nothing to sign a token with |
| GET    | `/people/challenge` | → `{ challenge, exp }` (`cache-control: no-store`): a challenge naming nobody, `{ host, nonce, exp }`, a minute, good once — what Peel signs to renew |
| POST   | `/people/token` | `{ challenge, key, sig }` → `200 { actor, name?, token, exp }` as above, for the person the key is linked to; `403 not_linked:` for a key nobody linked here; the same `401`s |

**Open to anyone.** These three answer without the key: the challenge and
the signature are the credential, as for `/visitors/*` (§13.2). Each is
budgeted per address as those are (`429`).

```bash
# Peel, after the person said yes:
curl -s https://strut.box.example/people/link -H "content-type: application/json" \
  -d '{"challenge":"strut-link.eyJob3N0Ijoi….Xk2…","key":"02ab…","sig":"1f3c…","name":"Ada"}'
# → { "actor": "ada-3f9a…", "name": "Ada Lovelace", "token": "strut-person.…", "exp": 1795000000000 }
# Renewing, a day later:
curl -s https://strut.box.example/people/challenge
curl -s https://strut.box.example/people/token -H "content-type: application/json" \
  -d '{"challenge":"strut-link.…","key":"02ab…","sig":"20aa…"}'
```

**Places.** With that token, a person links a place for a host to answer
in (§13.4, "Places"): a tribe, from Peel's Jamie row. Peel's token alone:
a token naming no account, and every other credential, is `403`. The linker
is the token's account, which must be of the host's kind (`400`). Strut
checks nothing about the place itself (whether the person owns the tribe):
a turn as the linker has the linker's access alone, never an admin's.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/people/places` | → `{ hosts: [{ host, account }], places: Place[] }`: the host ready to take a place from this token's account (a key here, and it said who it is with `PUT /hosts/me`), and the places this person linked, the newest first |
| POST   | `/people/places` | `{ host, key, link, name? }` → `200 { place, account }`, `account` being the host's own (Peel approves its member request with it). `key`: 1 to 200 characters, no space; `link`: 1 to 2,000, one line; `name`: one line, 80 characters. The same person again refreshes `link`, `name` and the account. `409 place_linked:` when another person linked it (they remove it first); `404 no_host:` when no host is ready; `400` for a field that is not one |
| DELETE | `/people/places/:host/:key` | → `{ removed }`: one of the person's own places |

```bash
# Peel, as Ada turns Jamie on for a tribe she owns:
curl -s https://strut.box.example/people/places -H "authorization: Bearer $PEEL_TOKEN" \
  -H "content-type: application/json" -d '{"host":"sphinx","key":"02f1…","link":"sphinx.chat://?action=tribeV2&pubkey=02f1…&host=…","name":"Builders"}'
# → { "place": { "host": "sphinx", "key": "02f1…", …, "account": "sphinx:02ab…" }, "account": "sphinx:03b0…" }
```

**From a host's settings.** A host that links Peel in its own settings
(Stadeum's Your settings) calls these for its signed-in person, over the same
capability as the steps below, so the two never differ. The person is the
request's actor: `x-strut-actor` beside the deployment key, or an admin's own
session (the header changes nothing there). `full` scope only: Peel's token,
a peer and a member's session are `403`, as for `GET /people`. No actor is
`400`. There is no `:actor` segment: it would collide with
`/people/places/:host/:key`.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/people/accounts` | → `{ links: AccountLink[] }` (§13.4), the person's, newest first, without `actor`: `account/links`' shape |
| POST   | `/people/accounts/challenge` | → `{ challenge, exp, link, qr }` (`cache-control: no-store`): `account/link`'s. `link` is `peel://strut/link?url=<STRUT_PUBLIC_URL>&challenge=<…>`, the challenge bound to `STRUT_PUBLIC_URL`, else to the request's origin (and `x-forwarded-prefix`). A host calls strut on the box network, so a box sets `STRUT_PUBLIC_URL`. Peel posts it to `POST /people/link` as above. `503 no_secret:` with nothing to sign it with |
| DELETE | `/people/accounts/:account` | → `{ removed }`. `:account` is `<kind>:<key>` percent-encoded (`sphinx%3A<66 hex>`); `removed: false` when it is not this person's, and nothing changes. Peel's token for it stops working at once. `400` for one that is not an account |

```bash
# Stadeum's server, for the signed-in person:
curl -s -X POST http://strut:3000/people/accounts/challenge -H "authorization: Bearer $STRUT_API_KEY" -H "x-strut-actor: ada-3f9a…"
# → { "challenge": "strut-link.…", "exp": 1795000600000, "link": "peel://strut/link?url=https%3A%2F%2Fstrut.box.example&challenge=…", "qr": "data:image/svg+xml;base64,…" }
curl -s http://strut:3000/people/accounts -H "authorization: Bearer $STRUT_API_KEY" -H "x-strut-actor: ada-3f9a…"
curl -s -X DELETE "http://strut:3000/people/accounts/sphinx%3A02ab…" -H "authorization: Bearer $STRUT_API_KEY" -H "x-strut-actor: ada-3f9a…"
```

The steps, from strut's own app alone:

- `account/link {}` → `{ challenge, exp, link, qr }` (above).
- `account/links {}` → `{ links: AccountLink[], jamieConnect }` (§13.4), the viewer's, newest first, without `actor`. `jamieConnect` is false where the host links Peel in its own settings (`STRUT_HOST_CONFIG`'s `"jamieConnect": false`): Jamie then draws no Connect icon.
- `account/unlink { account }` → `{ removed }`. Peel's token for that account stops working at once.

## 14. Apps — a front-end project over workflows

`plans/apps.md`. An APP is a directory with an `app.yaml` (title, `grants`,
the graph types it declares, extra resource domains), `src/` (TSX, its own
shadcn overrides, CSS), `public/` (assets) and `db/` (its SQLite
migrations, §14.17), built against the KIT (`kit/`, `@strut/kit`: the frozen vendor layer,
the bootstrap, the hooks) into ONE self-contained document,
`dist/index.html`, that any MCP Apps host frames. An app lives in the
workspace (below; a JOB's app directory is retired, §14.4). A workspace app is
versioned by the TREE HASH of its directory (`treeHash`, `src/version.ts`;
`dist/` and `data.db` left out, the kit never in it): identical content
re-activates the version it already is, anything else is the next `vN`. The
workspace store holds the pointers (`listApps`, `getApp`, `publishApp`,
`setActiveAppVersion`, `addAppRelease`, `setAppLive`, `deleteApp`,
`materializeAppVersion`); the files live
under `<dataDir>/apps/<name>/<vN>/` on every backend, `dist/` included. A
name may carry a package prefix (`acme/hvac/invoices`, `strut/views`) —
encoded in a URL (`/apps/acme%2Fhvac%2Finvoices`). Every strut with a built
kit lists `strut/views` (publisher `strut`, no grants): strut's own
components as an app other apps import (`import { RunTimeline } from
"strut/views"`), seeded at boot by tree hash (`createStrut({ views: false
})` seeds none); its page is a gallery over fixtures.

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/apps` | `{ apps: [{ name, activeVersion, versions, title, description?, icon?, grants, publisher?, owner?, pinned?, live?, admin?, workers?, warnings? }] }` — `pinned: true` only on an app pinned as a tab; `live` (the release id) only on an app held at a release; `admin: true` only on an ADMIN-ONLY app, which is listed to full scope alone (§14.14); `workers: true` only on the box's Workers app (§14.15), to full scope; `strut/tasks` (§14.16) only on a box that has a Workers app, though it is seeded and served on every box; `warnings` (§14.6) only when the active version has some from the last day |
| GET    | `/apps/:name[?version=vN]` | one version (the active one by default): the record (`version`, `hash`, `manifest`, `createdAt`, `upstream?`, `active`, `versions: { vN: { createdAt, hash, publisher?, source?, actor?, upstream?, summary? } }`, `publisher?`, `owner?`, `pinned?`) plus `dir`, `files`, `build` (`dist/build.json`: `kit`, `builtAt`, `hash`, `imports: [{ name, version, hash, pinned? }]`, `bytes`, `warnings`, `title?`, `wallet?`, `permissions?` — what the version's frame is granted beyond every app's, `motion` / `camera` / `geolocation` / `live-video` from `app.yaml`'s `permissions:`, which a host adds to the frame's `allow` before the document loads — `live-video` adds nothing there: it lets the page connect to its `csp.resourceDomains` (the build's CSP), to join a live video room itself, docs/apps.md "LIVE VIDEO"), `stale` (the document is older than the sources, or an imported kit moved), `missing` (the directory is not on this host), `inertGrants` (granted workflows that no longer exist), `live?` and `releases?: [{ id, version, createdAt, by? }]` (§14.5, without their locks); 404 |
| GET    | `/apps/:name/usage` | what the app's pages cost the server (§14.6): `{ app, since, lastCallAt?, hour, day, minutes, types, warnings }`; 404 for an unknown app |
| GET    | `/apps/:name/data` | the app's own SQLite database (§14.17) as a file: `application/vnd.sqlite3`, `content-disposition: attachment; filename="<name, / as ->.db"`, a copy taken in one go (`VACUUM INTO`), so consistent while pages write. Full scope only (the deployment key, an admin's session), 403 otherwise; 404 for an unknown app or one with no database yet |
| GET    | `/apps/:name/versions` | `{ name, active, versions` (each `{ createdAt, hash, source?, actor?, publisher?, upstream?, summary? }` — `summary` is the version's ONE-LINE change summary, written by a small model a moment AFTER the publish returns, so absent while pending, when no model was available, and on versions older than the feature), `publisher?, owner?, pinned?, live, releases, behind }` — `live` is the live release's id or `"latest"`; `releases` each with its `lock` (§14.5); `behind: [{ kind: "workflow" \| "step", name, locked, current }]`, what the live release's lock names that has moved on since (`current: null` when gone) |
| GET    | `/apps/:name/:version/files` | `{ app, version, hash, files, token? }` — the version's directory, served exactly as a run's artifacts are (§5): the listing mints the app's FILE TOKEN (scope `app:<name>@<vN>`), absent with no secret to sign it. A version past the newest five (not the active one) is restored from its history and rebuilt first, ~2 s |
| GET    | `/apps/:name/:version/files/<path>` | one file, by `?t=<token>` or the key, sandboxed (`CSP: sandbox`, `nosniff`). `dist/index.html` — the document — read by TOKEN carries the token in `<meta name="strut-app-token">` (written as it is served; `dist/` holds no credential) and gets `sandbox allow-scripts`; read by the KEY it carries no meta and runs no script. The document has an `ETag` and `Cache-Control: private, no-cache`: the same version is the same bytes every time it is served, so a host keeps it and sends `If-None-Match`, answered `304` while it is current. A token for another app or version is `401` whatever else the request carries |
| POST   | `/apps` | `{ name, files: { "<path>": "<text>" \| { base64 }, … }, publisher?, upstream?, reactivateKnown? }` → 201 `{ ok, name, version, changed, hash, bytes, warnings, live, liveVersion?, release?, note?, graph?, migrations?, tasks? }` — `live: false` when the app is held: the version is a draft (§14.5). `tasks: { created, changed }`: the task types its `tasks:` made (turned off) or changed (§16, "An app's task types"). Builds first; a build that fails is `400 { error, errors, warnings }` and publishes nothing. Then the directory's `db/*.sql` migrations are applied to the app's database (§14.17), `migrations` naming those that ran; one that fails is a `400` the same way, and no version is recorded. An app that declares graph types (`data.graph`) registers them before the version is recorded, add-only, on a Neo4j graph only: `graph: { types: [{ type, created, added }], edges: [{ edge, created }] }`. On a LadybugDB file or with no graph it does not build, and a declaration that conflicts with the graph (another attribute type, another key, a required attribute left out, a type strut keeps — `Strut*`, `Concept`, `Claim`, `Check`, `Evidence`) is a build error naming it (§14.7). The new version's one-line `summary` is generated in the background after this answers (not in it): read it from `GET /apps/:name/versions`. A PERSON's door: the grants are unrestricted (`llm`, a sealed step — what `app/publish` refuses, §9 of the plan). The actor becomes the owner when the app has none. |
| PUT    | `/apps/:name/active` | What people open (§14.5). `{ version: "vN" }` PROMOTES: a new release of that version with a lock taken now, made live — the app is held; `{ release: "rN" }` makes an earlier release live again, adding none; `{ version: "latest" }` follows the newest publish. → `{ ok, name, active, live, release? }` (`release` with its lock, on a promote). `400` without exactly one of the two; `404` for an unknown app, version or release; `409` for a refusal: a version that no longer builds on this strut's kit (the build's errors), an app strut seeds, a release whose lock names a workflow or step that no longer exists |
| PUT    | `/apps/:name/pin` | `{ pinned: boolean }` → `{ ok, name, pinned, live, release? }`: pin the app as a TAB, or unpin it — the record's flag (not a version pin), which a publish and a rollback keep and a delete clears. A host that lists this strut's apps (a portal's sidebar for the workspace this strut belongs to) shows each `pinned` one as a tab at its active version. Pinning an app that follows latest also HOLDS it at that version (§14.5): `release` is the one made, `live` its id; unpinning leaves what is live alone. `400` without a boolean, `404` for an unknown app, `409` when the version to hold no longer builds |
| GET    | `/apps/:name/screenshots` | `?version=` → `{ name, version, screenshots: [{ file, caption? }] }`: the list the version's `app.yaml` names (the live version without `version`). `404` for an unknown app or version |
| PUT    | `/apps/:name/screenshots` | `{ version?, screenshots: [{ file, caption? } \| { data, type, caption? }] }` → the publish's answer (`POST /apps`'s, `200`): a person's new list, saved as a NEW VERSION built on `version` (the live one without it) — a draft while the app is held. `{ file }` keeps an image the version has; `{ data, type }` is a new one, base64, `image/png`, `image/jpeg`, `image/webp` or `image/gif`, at most 2 MB, written into `screenshots/` at the app's root. Only `app.yaml`'s `screenshots:` key is rewritten, its comments and order kept; an image taken off the list is deleted only from `screenshots/`. A list that matches an earlier version's files makes no new version: `changed: false` names it. At most 8. `400` for a bad list, a `strut/` app, or one that does not build (the build's errors in `error`); `404` for an unknown app or version. strut's UI: the Versions flyout's Screenshots section |
| GET    | `/apps/look/stream?app=<name>[&version=vN][&input=…]` | a WebSocket: the version as a person opening it sees it, held open while the socket is, its frames sent as 1280×720 JPEG when the page paints (§14.18) |
| POST   | `/apps/:name/screenshots/take` | `{ version?, viewport?: { width, height }, input?, fullPage? }` → `{ type: "image/png", data, bytes, width, height }`: a screenshot of the version as a person opening it sees it (`app/look` in this server's browser, as the caller), handed back for a `PUT` to include; nothing is kept. `400` when the look fails (no browser here, an unknown app), `422` when it shows nothing worth keeping (`No screenshot: …` — the host could not show the app, or the page drew nothing) |
| GET    | `/apps/:name/grants` | `{ name, grants: [{ workflow, kind?, at, by?, proposal? }] }` — what a person granted the app (§14.8), by its name: an app need not be published yet. A SEALED workflow, or with `kind: "automations"` a workflow (or `*` glob) whose schedules its pages manage |
| POST   | `/apps/:name/grants` | `{ workflow, kind? }` → 201 `{ ok, name, grant }`: a person grants the app a sealed workflow (the assistant, `orchestrator`), or with `kind: "automations"` the schedules of a workflow or glob; the actor is `by`. `404` for a workflow that is not there, `400` for one that is not sealed (a manifest grants that itself) — neither checked for `automations` |
| DELETE | `/apps/:name/grants?workflow=<name>[&kind=automations]` | take a grant back → `{ ok, name, workflow, kind? }`; `404` when there was none. The published versions keep naming it: their calls to a sealed workflow are refused, and a model's publish may no longer add an automations entry on its strength (what the active version holds it may keep) |
| DELETE | `/apps/:name` | remove the pointers (soft on the graph); the directories stay; the app's grants go |

The same reads and writes as steps — `app/list`, `app/get { name, version? }` (or `{ path, job? }`, an app directory you are working on),
`app/init { path, template? }`, `app/checkout { name, version?, path }`,
`app/build { path }`, `app/publish { name, path, job? }`, `app/pin { name, pinned? }` — are the authoring
loop (`plans/apps.md` §8): a directory, the editor, build, read the errors,
publish. `app/publish` stamps `publisher: "ai"` and applies the meta
surface's rules. `app/get` (and `GET /apps/:name`) also carries `errors`:
the app's latest client-side errors, newest first, at most 50 — the kept
`step:app/report-error` runs stamped with the app (§14.1) — and `usage`:
§14.6's report without its per-minute series.

### 14.1 The app door — `step_run` (plans/apps.md §5, §7.2, §9)

An app's page holds no credential but its IDENTITY, written into
`<meta name="strut-app-token">` as the document is served under a valid
`?t=`: `app:<name>@<vN>.<token>` — the scope, then the file token minted for
it (`appIdentity`, `src/auth.ts`); on a strut with no secret to sign one
(dev mode: nothing minted, the gate open) the scope alone, `app:<name>@<vN>.`.
The kit sends it as the `app` argument of every call, and the host relays
the call as it is:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
  "params": { "name": "step_run",
              "arguments": { "type": "run/list", "config": { "workflow": "score-wf" }, "app": "app:bench@v1.<token>" } } }
```

`step_run { type, config?, input?, app }` runs one registry step as the
connection's actor (the viewer: `x-strut-actor`, or who signed in) with
`ctx.app = { name, version }` set — the twin of `ctx.job` — after checking
the call against that app's manifest, in every host:

| Call | Rule |
| ---- | ---- |
| `run/*` | only on a workflow in `grants.workflows` (`job` on `run/list` filters them); a sealed workflow refused by name — unless a person granted it to the app (§14.8): then the page reaches only the runs the app launched for the same viewer |
| a `job` in any config | the APP's job: a page's `library` is kept as `app/<name>/library` (an id already there is left as it is), so a page never launches under, uploads into or reads a job it did not start; `job/list` lists only the app's (`prefix` narrows inside it) |
| any other type | only when `grants.steps` names it (globs as `agentTools` takes them) |
| `llm`, `agent`, `exec`, `acp/prompt` | refused whatever the manifest says — the workflow is the unit of spend (§5.1): a paid or shell-shaped step runs inside a workflow the app launches |
| a sealed step | refused |
| a graph write (`graph/create-node`, `edit-node`, `create-triplet`, `create-batch-triplet`, `delete-edge`, `edit-edge`, `delete-node`, `move-node`) | refused on a type the manifest's `data.graph.types` does not declare, and on a type strut keeps whatever it declares — the type from the config for a create, the node read first for an edit or delete by `ref_id` (case-blind); every value checked must be a literal, an edge is located by its endpoints |
| `job/upload`, `job/delete-upload`, `job/get`, `job/read`, `job/list` | only when `grants.steps` names them |
| `sqlite/query`, `sqlite/exec`, `sqlite/batch` | only when the manifest says `grants: { sqlite: true }` (`sqlite/*` in `grants.steps` grants nothing), on the app's own database alone (§14.17) |
| `automation/*` | "not available in this strut yet" (work item 7) |
| `graph/create-schema`, `graph/register-namespace`, `graph/project`, `app/init`, `app/checkout`, `app/build`, `app/publish`, `app/pin`, `app/grant`, `job/dir`, `job/start`, `job/continue` | not a thing a page does (a page runs a workflow in its own job with `run/launch { job }`) |
| `app/report-error { message, stack?, componentStack? }` | always granted |
| `app/upload { upload?, at, data }` | always granted (a signed-in visitor's page too, never an anonymous one's): one PART of a file over 10 MB, `data` base64 written at `at` (the size sent so far) → `{ upload, size }`; the call that uses the file names it `{ name, mediaType?, upload }` where it would carry `data` (`run/launch`'s attachments, `job/upload`, `task/submit`, `task/save`). At most 200 MB; the call that names it takes it, one never named is removed after an hour (the kit's `fileData`) |

A refused call, a missing or foreign token (a run's or a job's file token,
a forged or unsigned one on a strut that signs, another app's) and a
step's own failure are error results: `isError: true` with a text
`{ "error": "…" }` the kit throws as a `StrutError`. A result is the
step's whole output — `structuredContent` when it is an object, the same
JSON as text — never trimmed for a model; past 5 MB it is an error naming
the cap. **Writes are kept** (§9): a graph write, `sqlite/exec`,
`sqlite/batch` and an error report land under `step:<type>` with the actor
and `app` on their summary
(`GET /workflows/step:<type>/runs`); reads are not. A run `run/launch`
starts records `origin: "app"` and `app` on `run.start` and its summary and
hands `ctx.app` to every step.

**`admin`.** When the connection holds full scope — the deployment key, a
key login, an admin's session — the door also sets `ctx.app.admin: true`
(`AppRef.admin`): the viewer is an ADMIN of this strut (§13.1, "Admins and
members"). A member's session and a person token never get it, nor does a
visitor. Like `firstParty` it is set by the door alone and carried by every
run the page launches, so a turn knows whether its person may accept what
only an admin accepts (§12, `approver: "admin"`).

### 14.2 The `run/*` steps (`src/steps/lib/run/`; `plans/apps.md` §5)

Runs as steps, unsealed — what the kit's hooks name, grantable to an agent
as `agentTools: ["run/*"]`, and the §3 … §7 routes' layers one more way
(`ctx.services.runs`, `src/runs.ts`). A sealed workflow is refused by name.

| Step | Config | Result |
| ---- | ------ | ------ |
| `run/list` | `{ workflow, limit? (50, ≤ 500), status?, since? (ISO or ms), automation?, job? }` — or `{ job, … }` with no `workflow`: a job's runs across every workflow it ran, off its record | the summaries newest first, without `input` / `output` / `stepCounts`, each with `artifacts` resolved (§5); a run in flight has a live status. `since` is when a run was LAUNCHED (its id; a resumed run keeps its first launch), and a workflow's list stops at the first run before it. One call reads at most the newest 1 000 runs (`RUN_LIST_SCAN_MAX`): a filter that matches nothing among them answers `[]` |
| `run/get` | `{ workflow, runId, wait? (ms, ≤ 55 000) }` | the summary whole + `artifacts`; in flight, the partial summary (`partial: true`) after holding up to `wait` |
| `run/events` | `{ workflow, runId, skip? }` | the log as `GET …/events` serves it (transcripts as links, long fields replaced by their size), cut at 5 000 keeping the head and the last event |
| `run/transcript` | `{ workflow, runId, path, full? }` | `{ path, messages, full?, truncated? }` — one agent's session by step path, the bare array `GET …/transcripts/<path>` serves (a page cannot follow that link); `full` = `?full=1`, a session turn's thread (`full: true` when stitched). Cut at 2 MB of JSON: long strings to head + tail (64k, 16k, then 4k chars), then messages left out after the system prompt and the task; `truncated: { chars, strings, stringMax, messages?: { at, count } }` says what went. No transcript at the path, or a session gone, is an error with the route's 404 message |
| `run/launch` | `{ workflow, input?, params?, job?, title?, key?, attachments?, conversation? }` | `{ runId }` at once (detached, like `POST …/run`; `params` may narrow a grant, never widen it, and may add to an `approve` list, never take from it); with `key`, the run of this workflow still in flight under the same key: `{ runId, existing: true }`. `attachments`: `POST …/run`'s (§3: `[{ name, mediaType?, data }]`, at most 10, 200 MB each and together, 5 MB an image; one over 10 MB is `{ name, mediaType?, upload }`, sent in parts first with `app/upload`; 15 MB together on a stranger's launch), saved under the run's artifacts as `attachments/<name>` and on each agent's prompt, never in `input`. `conversation`: `POST …/run`'s (§3), the conversation a JOB turn (`job`, `builder`) belongs to, so strut wakes it when the turn ends — strut's own app only, and only a conversation its viewer may continue (their own `<actor>/…`, one they took a turn in, a shared one: §9.1; else `conversation_not_yours:`) |
| `run/cancel` | `{ workflow, runId, force? }` | `{ ok: true, runId, state }`; a run that is not live is an error. `force: true` is `POST …/cancel { force: true }` (§6.1): it abandons a step that never returns |
| `run/workflow` | `{ workflow }` | `{ name, description?, category?, activeVersion?, input? (the \`input:\` block), params?, peer? }` |
| `run/files` | `{ workflow, runId, path }` | `{ path, mediaType, bytes, text }` or `{ …, base64 }`, cut at 2 MB (`truncated: true`) — the job's directory for a job run, else the run's artifacts |

**Files from a page** (plans/apps.md §12). A page can open no connection,
so its files ride `step_run` as base64, a third larger. A file for one run
goes with the launch: `run/launch { attachments }`. A file for many runs, or
for an agent's thread, goes into one of the app's jobs (above: the page's
`library` is `app/<name>/library`):

| Step | Config | Result |
| ---- | ------ | ------ |
| `job/upload` | `{ job, name, mediaType?, data \| upload }` — `data` base64 or a data URL, or `upload` a file sent in parts (`app/upload`), at most 200 MB | `{ job, path, name, mediaType, size }`: saved at `<job's directory>/uploads/<name>`, a taken name numbered (`notes-2.txt`), never overwritten; the job is made when there is none. Takes no hold and is never kept as a run (its input is the bytes) |
| `job/delete-upload` | `{ job, path }` | `{ job, path, removed }` — only a file under `uploads/`; `removed: false` when there was none |

A run launched under the same job (`run/launch { job: "library", input:
{ file: "uploads/notes.txt" } }`) finds the file at that path in the folder
`job/dir` returns. `job/dir { hold: false }` hands the folder out without
holding it, so several runs that only read it run at once; a run that
holds it is still one at a time (`job_busy:`).

**Live, from a page** (plans/live-feeds.md). A page cannot be called, so it
follows what changes by asking and waiting — one call held on the server,
answered when something lands. Grant the step in `grants.steps`:

| Step | Config | Result |
| ---- | ------ | ------ |
| `job/updates` | `{ job, since?, wait? (ms, ≤ 55 000), limit? }` | `GET /jobs/:id/updates` (§5): the job's shots, frames, holds, verdicts, status lines and graph writes. The job is the APP's (its id kept under `app/<name>/`, like every job a page names), including the jobs its assistant starts; kit: `useJobUpdates(job)` |
| `graph/changes` | `{ types?, since?, wait?, limit? }` | `GET /graph/changes` (§9): the graph writes made through strut, whoever made them — what a page showing part of the graph reads again on; kit: `useGraphChanges(types)` → a `rev` to put in the reads' dependencies |

A run says what it is doing with `job/status { title }` (`job.update {
kind: "status" }`, one line per run).

### 14.3 Hosting an app (plans/apps.md §7.3, §7.4)

Strut's own UI is an MCP Apps host (`web/src/app-host.ts`,
`web/src/components/AppHost.tsx`), and any other host — hive, a portal —
is one the same way, with no strut change per host:

1. **Fetch the document.** `GET /apps/:name/:version/files` (the active
   version from `GET /apps`) mints the token; `GET …/files/dist/index.html?t=<token>`
   is the page with its identity written in. A host that shows apps as
   tabs takes the ones `GET /apps` marks `pinned`. Frame the TEXT as the `srcdoc`
   of `<iframe sandbox="allow-scripts allow-downloads allow-forms">` — an
   opaque origin, never `allow-same-origin`, no `src` that carries a
   credential. Leave out `allow-forms` and no `<form onSubmit>` in the page
   works: the browser refuses the submission before it fires the `submit`
   event, so the handler never runs. With it a form still goes nowhere —
   the document's CSP says `form-action 'none'`. Not a `blob:`
   URL: a blob document's `location.origin` is its creator's while its
   pathname is the whole blob URL, and a validator bundled into the MCP
   SDK builds a URL from the two at module time — the page never mounts.
2. **Run the bridge.** ext-apps' `AppBridge` over a `PostMessageTransport`
   on the frame's window, connected BEFORE the document loads, over the MCP
   SDK's `Client` + `StreamableHTTPClientTransport` pointed at `/mcp` with
   the host's own credential (`Authorization`, `x-strut-actor` — the
   viewer; strut's UI sends its session cookie or key and `x-strut-ui: 1`).
   The bridge relays `tools/call` to the client by itself.
3. **Answer the two requests a page makes of its host:** `ui/message` goes
   to the host's conversation (strut's UI: the builder chat, the text
   prefixed with which app it is about); `ui/open-link` opens a strut deep
   link (`?wf=`, `?run=`, `?job=`, `?app=` with its `input`, `?artifact=`)
   in place and anything else in a new tab. A theme change is a `ui/notifications/host-context-changed`.
   Strut's UI sends its brand in the host context too (§14.12).
   Strut's UI opens two of them BESIDE the page, in a side panel, rather than
   navigating away from it (below, "The side panel").
4. **Open it where a link says.** A deep link to an app is
   `?app=<name>&input=<the app's own query string>` (the kit's
   `appLink(name, input)`): read `input` back as flat strings —
   `input=view%3D%252Fruns%26run%3D12` is `{ view: "/runs", run: "12" }` —
   and send it as `ui/notifications/tool-input` after the page's
   `ui/notifications/initialized`; a later link to the same app sends the
   new input in place. Carry it as one param of the host's own URL and
   never read inside it: the keys are the app's.

Nothing else a host says to strut changes: runs, jobs, chat and files stay
on the HTTP API. A page's `tools/call` reaches strut in the shape it left
the frame in.

**A peer's app** (plans/apps.md §7.4). A person's own strut — Peel's, a
laptop's — hosts an app that lives on a peer it holds a PERSON token for,
with every URL above under `/peers/<id>`: `GET /peers/<id>/apps`, `GET
/peers/<id>/apps/:name/:version/files` (the PEER mints the token),
`…/files/dist/index.html?t=<token>` (the peer's identity in the meta, which
the person's strut cannot forge), and the bridge's client pointed at `POST
/peers/<id>/mcp` (§10). On the peer the token gets `step_run` alone, run as
the token's person under the app's grants — a granted workflow runs whatever
its YAML says about peers, as the app's run (`origin: "app"`), never a peer
launch. Open to every app on the peer; a plain peer key gets none of it.
Strut's UI lists each peer's apps beside its own as `?app=@<peer>/<name>`;
for one, it leaves out the version select, the tab toggle and the builder
button, answers no `ui/message`, and opens in place only a link to an app
on that peer (`?app=<name>` from its page is `@<peer>/<name>`) or a file the
peer serves (`?artifact=<path>` from its page is `/peers/<peer><path>`),
both in the side panel.
With `&solo=1` beside `?app=` (any app, here or a peer's) the UI renders the
page ALONE, nothing of strut's around it — what a native host such as Peel
opens in a web view of its own: `/?key=<the local strut's key>&app=@<peer>/<name>&solo=1`,
with `&input=` for a deep link. `&theme=light` (or `dark`) is the theme the
page hands the app, for a host whose own page is light; without it the app
is shown dark, as strut's UI is. The page behind it matches from its first
paint, before a `ticket` is traded, and so does the app's loading screen;
strut's own bar over the side panel and its file viewer stay dark. A host
that passed `&embed_origin=` (on a strut with a key, beside its ticket:
§13.1 "Who may frame it") is posted `{type: "strut:ready"}` once, when
the app's page is on screen (it initialized, or loaded without the apps
SDK) or the page says why it cannot be (no such app, a refused ticket): a
host keeps its frame hidden until then and fades it in, so strut's page
behind the app never flashes. That host is also posted
`{type: "strut:open", app, input?}` each time the page follows a link to
ANOTHER app with `&open=page` (below, "Opening another app as the page"):
`app` is the key as the link names it (`strut/jamie`, `@<peer>/<name>`,
a pinned `bench@v3`), `input` the link's `input` as it is — the app's
own query string, absent for a plain open. The host shows that app as its
own page in place of this one; the frame changes nothing itself. And it
is posted `{type: "strut:signed-out"}` when the session its ticket bought
has ended (§13.1: a session lasts `STRUT_SESSION_HOURS`, a host's own
sign-in usually far longer, so a page left open overnight meets this):
the host opens the page again with a new ticket, at the `input` the last
`strut:location` named, and the person carries on where they were. Posted
once per page, and only for a session that was live when the page loaded;
a host that does nothing leaves the page saying to reload. A link
the page opens to itself changes `input` in place, the URL following
(replaced, as the full UI does); a file or another app opens in the side
panel inside the page (below); any other link opens in a new window. A host that frames the page may name its
OWN page for the app with `&embed_page=<url>` beside `&embed_origin=`
(Stadeum: `https://<box>/apps/<name>`): where a person opens the app on
that host, without its `input`. It counts only while the page is framed
and only on the origin the server vouches for — the `embed_origin` that
came with the host's ticket, or that the ticket's session keeps (§13.1
"Who may frame it"), which the browser also holds the frame to — never on
an `embed_origin` a page merely names, and never on a strut with no key;
it stays on the address bar and is never reported back. So an app can
take `strut/page` as it is: a host's own page, never one a neighbour
chose. The app is handed it as `"strut/page"` in its host context,
so it can give a link to paste: that page with `?input=<the app's own
query>` (@strut/kit `useShareLink`), the same address the host's bar shows
as the page moves. Strut's own UI — the shell, or a member's page of the
app — hands it its own address (`<strut>/?app=<key>`) unless it is framed;
alone with `solo=1` and no host page (Peel's web view) the app is handed
none.
Alone, the page reads only the listing the app is in — `GET /apps`, or that
one peer's `GET /peers/<id>/apps` — then the app's files and its relay: no
workflows, step types or other peers (one that does not answer cannot hold
it at "Loading apps…"), and no `GET /runs/active` poll while it shows.
A key ending in `@vN` shows that version rather than the live one
(`?app=bench@v3&solo=1`, `?app=@acme/hive/ui@v2&solo=1`), the pin an app
import takes — how `app/look` sees a held app's draft. A version the app
does not have reads as no app. A key ending in `@preview-<12 hex>` is an
unpublished build `app/look { path }` hosts (`apps.preview`: built under
a publish's checks, held in memory for an hour, no version recorded); no
listing holds one, so the page reads none, and its files are served at
`/apps/<name>/preview-<hex>/files[/…]` exactly as a version's are, its
file token and identity `app:<name>@preview-<hex>` with them. `step_run`
checks its calls against the preview's own manifest and the usage
monitor does not count them.

**The side panel** (`plans/jamie-app.md` §4; `web/src/components/AppWithPanel.tsx`,
`panelTarget` in `web/src/app-links.ts`). An app's document frames
nothing (`frame-src 'none'`) and `run/files` returns 2 MB at most, so an
HTML page an agent wrote, another app, a PDF or a video cannot show inside
it. The page hands such a thing to its host with `ui/open-link`, and
strut's UI — in the canvas area and alone (`&solo=1`, which is how Hive
and Peel frame an app, so the panel is inside that one page) — opens two
deep links in a panel BESIDE the page, which stays on screen with its
state:

| Link | The panel shows |
|---|---|
| `?artifact=<path>` | the file through the artifact viewer, as "One file alone" below reads it: `path` must be a served file (`isServedFilePath`: `/jobs/<job>/files/…`, `/artifacts/<runId>/…`, either behind `/peers/<id>` hops), else the link is not the panel's. A page this strut serves runs its scripts under its file token (`?t=`, the one credential a file URL carries; a strut with no secret to sign one falls back to `?key=`, as the viewer does everywhere); a peer's is read with the UI's credential and shown from its bytes, scripts off, no credential in any URL. |
| `?app=<key>&input=…` | another app (`@<peer>/<name>` a peer's, a key may pin `@vN`) under a bar with its title, opened with `input`. A link to the page on screen is not the panel's: its input goes to it in place, as before. An app of this strut with more than one version, or held at a release, gets a chip on that bar (`v3 · draft`, `v1 · live · 2 drafts`) listing its versions (`GET /apps/:name/versions`): a click shows that one in the panel. For anyone but a member's session (`GET /auth/session`'s `role`), the list also holds the app's mode (Hold at vN / Follow latest) and each version's Make live or Restore, each confirmed first, over `PUT /apps/:name/active`; then the panel shows what is live. A member's list is for viewing only (the route refuses a member). |

A new link replaces what the panel shows (a link to the app already in it
is its new input, in place); ✕ closes it; its left edge drags its width,
kept in that browser; in a container narrower than 760 px it lies over the
page. Links from the app in the panel route the same way — a file or a
third app replaces it, a link to the page beside it is that page's. Every
other link (`?wf=`, `?run=`, `?job=`) is followed as before: the full UI
navigates, the page alone opens a new window. The panel is not in the
address bar (a reload closes it), and a visitor's page (`&public=1`) has
none. The kit's `appLink(name, input)` builds the app link; a file's is
`?artifact=<encodeURIComponent(path)>`.

**Opening another app as the page.** A link to another app with
`&open=page` (the kit's `appLink(name, input, { open: "page" })`) asks
for that app as THE page, not beside it: `panelTarget` leaves it alone
(`pageOpen` in `web/src/app-links.ts`), so the full UI switches its page
to that app in place, its address bar and `strut:location` following. The
page alone, framed by a host it posts to (above), posts that host
`strut:open` and stays as it is: the host decides what its page becomes
(Stadeum's frame switches to the app's page — Code's link to its chat
opens Jamie as the box's page, not in a panel beside Code). Alone with no
host to tell (Peel's web view), the page goes to its own address with
that app and `input` in place of its own (`soloPageAddress`: `solo` and
`theme` kept), a new history entry its Back returns through. From the
panel, `&open=page` on a link to the panel's own app makes that app the
page too. A link to the page on screen is its input in place, as without
it; a file or a job's hold still opens in the panel. A visitor's page
reads no `open` (below). `open` never reaches the address bar.

**Opening another app in a new tab.** A link to another app with
`&open=tab` (the kit's `appLink(name, input, { open: "tab" })`) asks for
that app ALONE IN A NEW BROWSER TAB, the whole window its own: the host
(`web/src/app-host.ts`, `tabOpen` in `web/src/app-links.ts`) opens this
strut's page with that app, its `input` and `solo=1` in a tab
that starts with a copy of the page's sessionStorage, so it opens signed
in as the page is; nothing in the panel or the page changes. Never from
a remote page. Jamie opens a Concept in the Knowledge app so: its graph
is too big for a side panel. A host that does not read `open=tab` opens
the link as it opens any link to the app.

**Opening another app from a visitor's page.** On a visitor's page alone
(`?app=<name>&solo=1&public=1`), a link to ANOTHER app of this server's
public view (a plain name: not a peer's, not a pinned version) opens that
app in place (`web/src/app-links.ts` `publicAppHop`): the same address
with its `app` and `input`, `solo`, `public` and `theme` kept, and
`&back=<the app it came from>` — a real navigation, so the browser's (or
Peel's web view's) history and swipe-back go back through it, and the
visitor stays signed in (the visitor's cookie is the origin's). A page with
`&back=` draws a slim Back bar over the app, which goes back in history (or
to the app it names, with no history). Any other link opens a new window,
as before. The worker's dashboard (strut/tasks) opens a task type of
another app this way, `appLink(app, { type })`; strut/views' `WorkerPage`
goes straight to work on the `type` input it is opened with.

**The store front** (`plans/marketplace.md` §7; `web/src/components/Store.tsx`,
`web/src/store-links.ts`). `?store=1` renders a third page alone: an index
strut's public face, for anyone with no credential — the apps across the
publishers it lists first (each app a package's face, off the derived
`detail`), then the packages, the Concept pages as a wiki (`?store=1&concept=<name>`,
the tree from `/index/concepts`), the publishers off the signed card, and
a package's page (`?store=1&pkg=<publisher/name>`: apps, the workflows
with their inputs and what each reaches, the steps with their secrets
and lint, the Concepts, the README, what it needs, the publisher's key,
the releases and channels — or, for a package kept in git, its repository,
branch and commit — and its INSTALLS: the last 30 days as a number and a
sparkline, all time and how many boxes). A bundle's page lists its parts
and says it is followed, not installed, with its ref to copy. It reads only `/index/catalog`,
`/index/packages`, `/index/packages/:publisher/:name` and
`/index/concepts[/:name]` (§16), never with a credential; on a strut
without the index role it says so. Nothing on it installs: **Install into
your strut** is a link INTO the visitor's own strut —
`<their strut>/?install=<publisher/name>&index=<the index key>&index_url=<its catalog URL>`
— where the shell opens the Publish dialog's Packages tab, Find, on that
name, offers
to FOLLOW the index first when the strut does not yet (`PUT
/packages/indexes/:id` with the link's key, the id the index's host), and
installs on a tap through the followed card, so the key pinned is the
signed card's, never the page's. The visitor names their strut once
("Your strut", kept in that browser); with none the button asks, and the
name to paste is beside it. On an index strut the UI's root redirects a
visitor with no credential there (§16, `GET /`).

**Running a live item from the store** (`plans/paid-runs.md` §10 "The
store"; `web/src/store-run.ts`, `web/src/store-purse.ts`). A live workflow
or step anyone may run (`/index/live`'s `run`, a price badge on Browse)
shows its PRICE — what a run costs, the credit it needs to start, what
recent runs were charged, its runs in the last 30 days with their
sparkline, every run all time and what they were charged, and what the
server was paid in sats — read fresh from `<url>/public`,
and a **Run** form drawn from its input (a step's: **Call**). The run
happens on the publisher's server, sent from the visitor's browser with no
cookie and no key: `POST <url>/public/workflows/:name/run { input, key }`
(§17.4) or `POST <url>/public/steps/:type/run { config }` (§17.7). One
`key` per press, sent again with every retry of that launch — after a
payment, after a dropped request — so it is the same run while it is in
flight; a call is never sent twice. A priced one with no credit shows the
402's invoice as a QR code (the sheet §17.6 describes), claims it with
`POST <url>/public/credit/claim` until it settles or ends — whether or not
the sheet is still open, so an invoice paid from a phone after Cancel still
buys credit — and sends the same launch again with `Authorization: L402
<macaroon>:<preimage>`, as §17.6's steps 3 to 9. The credential, credentials
paid for and not sent, and every invoice shown live in the store page's
`sessionStorage`, one purse per publisher's server (`strut.store.purse:<url>`),
never in a URL — **Your credit lives in this tab** shows the credential on
request (with Copy) and takes one pasted back, checked with `GET
/public/credit`, to spend it in another tab or browser; the runs a tab launched are kept beside it with their run
tokens and read back until they end — status, output, the declared files
(each link the publisher's, with `?t=<run token>`) and what it was
charged.

**One file alone.** The twin for a deliverable that is a file:
`/?key=<the local strut's key>&artifact=<encodeURIComponent(path)>&solo=1`
renders the artifact viewer alone, filling the window, and reads nothing
but that file (and what it links to in its scope): like the app alone, none
of the UI's other loads and no poll. `path` is a path
on the local strut that serves the file: `/jobs/<job>/files/<file>`,
`/artifacts/<runId>/<file>`, or either behind one or more `/peers/<id>`
hops — `/peers/<org>/jobs/<job>/files/<file>` is an org's file through the
read-through (§10), `/peers/<org>/peers/<via>/jobs/<job>/files/<file>` one
more hop. Each id is one segment, percent-encoded (a job the peer keeps as
`peer/j-1` is `peer%2Fj-1`); the file path keeps its own `/`, and a path
that names a directory shows its listing. Anything else — another route,
an app's files, a URL, a query, an empty or `.`/`..` segment, encoded or
not — shows "Not a file strut serves" and reads nothing
(`isServedFilePath`, `kit/src/folds/artifact-view.ts`). The viewer renders
by extension: markdown (its relative links open in place, its images load,
both inside the same scope), images, video, audio, PDF, text, a directory,
a walkthrough, and HTML — a peer's as a static page in a frame that runs
nothing, since the read-through never serves a peer's page with scripts. A
peer's file is read with the UI's own credential and shown from its bytes
(an object URL, or the page's text), because no file token this strut
mints opens the read-through and the key never goes into an image's or a
frame's URL; a peer's file nothing renders, and the head's link, download
instead. `solo` is read once and stays in the URL; without it a page's
load ignores `artifact` — what a hosted app's `ui/open-link` to it opens
is the side panel (above).

### 14.4 A published app as a deliverable

The `builder` workflow publishes an app in the workspace and hands it over
by NAME in its reply's `artifacts`, with the version it published: `{ id,
kind: "app", title, app: "<name>", version?, input? }` (a DRAFT while a person
holds the app, §14.5; without `version`, the version people open; `input`,
what it opens on), resolved to the version's document with `app: {
name, version, hash, builtAt, input? }` beside the `url` (`CALLBACKS.md` §4) — on
`run.end`, `…/runs/:runId/artifacts` and `GET /jobs/:id`; a job that ran
the builder passes the entry on. Host it as §14.3: the version's listing
mints its token. A directory is no app: a JOB's app (a live directory in a
job's, with an identity of its own) is retired, runtime and all
(`plans/chained-orchestrators.md` §6). A page over a job's own results is
an HTML file in its directory, served as any job file is.

### 14.5 Releases — following latest, or held (plans/app-releases.md)

An app FOLLOWS LATEST by default: every publish is what people open. A
person may HOLD it instead with `PUT /apps/:name/active { version }`, and
PINNING it as a tab holds an app that follows latest at the version it
shows (`PUT /apps/:name/pin`). Either makes a RELEASE — `{ id: "rN", version, lock, createdAt, by? }` — and makes
it live. While held, `active` is the live release's version, a publish
records a DRAFT (`live: false` on its result) and changes nothing people
see, and `{ release }` rolls back (or forward) to another release. An app
keeps every release; one is live. A version a release names keeps its
directory, so a rollback serves the bytes that were live.

The `lock` is taken when the version is made live, never at publish: every
workflow the version grants and every subflow they reach as `{ version,
hash? }`, every workspace (custom) step the closure reaches as `{ version,
hash }` — every one when the closure cannot be read — and `floating`, one
sentence for each thing the lock cannot hold (a subflow chosen by a
template, an agent grant read at run time, a step that starts other runs).
Runs the live release's page launches will run the locked versions; until
that lands, a release holds the page and records the lock.

### 14.6 Usage — what an app's pages cost the server (`src/apps/monitor.ts`)

Every `step_run` of a known app (§14.1) — refused, failed or run — is
counted where it runs, per minute, version and step type, and KEPT in the
app's folder under the data directory, `apps/<name>/.usage/<YYYY-MM-DD>.jsonl`
(one file per UTC day, 30 days kept): one line per minute and version,
`{ "at": "2026-10-24T08:30:00.000Z", "version": "v3", "types": { "run/events": [calls, errors, bytes, ms] } }`
(a minute may span a few lines; they are summed), and a `{ "warning": … }`
line written the moment a warning fires. Counts are written every 15 s and
when the server shuts down cleanly, and read back the first time an app is
asked about after a restart, so a crash loses the last few seconds of
counts — never a warning. Deleting the app deletes its usage.
`GET /apps/:name/usage` reports the last day:

```json
{ "app": "dash", "since": "2026-10-23T09:00:00.000Z", "lastCallAt": "…",
  "hour": { "calls": 1240, "errors": 3, "bytes": 5242880, "ms": 41000 },
  "day":  { "calls": 9800, "errors": 12, "bytes": 40894464, "ms": 310000 },
  "minutes": [{ "at": "…", "calls": 22, "errors": 0, "bytes": 81920 }],
  "types": [{ "type": "run/events", "calls": 8200, "errors": 0, "bytes": 38000000, "ms": 250000 }],
  "warnings": [{ "kind": "fanout", "version": "v3", "type": "run/events", "window": "10s",
                 "peak": 214, "distinct": 214, "times": 6, "firstAt": "…", "lastAt": "…",
                 "message": "run/events called 214 times in 10 s from one page, with 214 different configs — a loop that makes one call per item",
                 "fix": "Gather what the view needs in one call: …", "example": "{\"workflow\":\"w\",\"runId\":\"…\"}" }] }
```

`since` is the oldest minute the report holds (absent before the first
call). `minutes` is the last hour, one entry a minute, oldest first; `hour`
sums it. `day` and `types` (busiest first) are the last 24 hours. `bytes` is the
results' JSON length; `ms` the server's time, a `run/get { wait }` hold
included. A warning is one of five patterns (`APP_MONITOR_LIMITS`), counted
in tumbling windows and kept on the VERSION that caused it:

| `kind` | Fires when |
| ------ | ---------- |
| `fanout` | one viewer calls one step type ≥ 50 times in 10 s with ≥ 25 different configs — a call per item |
| `repeat` | one viewer makes the same call, config and all, ≥ 120 times in a minute (a kit hook's live poll is 30) |
| `volume` | the version is called ≥ 600 times in a minute, or ≥ 5 000 in an hour, whoever calls |
| `bytes` | the version's results pass 50 MB in a minute |
| `failing` | one viewer's call of one step type fails (a refusal or the step's error) ≥ 20 times in a minute; `error` is the last one |

`peak` is the most seen in one window (bytes for `bytes`), `times` how
often it fired (once a window for each viewer it caught), `example` the last such call's config (cut
to 300 chars). `message` and `fix` are written for whoever fixes the app.
A version published and live starts clean: `GET /apps` counts the active
version's warnings only, and the UI shows a dot on the app (its row, the
Apps title, the Usage button) while there are any.

### 14.7 Graph types — what an app declares (`src/apps/graph-types.ts`)

```yaml
data:
  graph:
    types:
      Customer: { name: string, phone: string?, search: [name] }
      Invoice: { number: string, amount: number, due: date, status: string, meta: json?, key: [number], find_by: [status, due] }
    edges:
      - [Invoice, BILLED_TO, Customer]
```

An attribute is `string | number | boolean | date | json`, `?` for
optional; on the graph `number` is a `float`, `date` an ISO string (it
compares as text) and `json` JSON text (a Neo4j property holds no map).
`key` names the attributes that identify a node, which become its
`node_key` (default `[name]`; every type has `name`); `search` the ones the
graph indexes for words and meaning (default the key); `find_by` the ones
`graph/find` filters by, each kept in an index on Neo4j (the type's
`find_by`, docs/graph.md "Types looked up by a field"). Every build checks the declaration
against the graph, and a publish registers it (`createNodeSchema`, the
shape of jarvis's `POST /v2/schema`, then each edge's schema) before the
version is recorded. Registration is add-only: a type another app
declared with the same attribute types, the same key and every attribute
it requires is the same type, a new optional attribute is added to it,
and nothing is removed — rolling back a version keeps what it registered.
Neo4j only: a LadybugDB file's types are fixed in code, so there, and on a
workspace with no graph, an app that declares types does not build.

A page writes the declared types with the graph writes (§14.1) and reads a
list with `graph/find`: `{ node_type, where?, orderBy?, desc?, limit?,
cursor?, count?, namespace? }` → `{ node_type, nodes: [{ ref_id,
node_type, name?, properties }], returned, cursor?, total? }`. `where` maps
a field (an attribute of the type, `ref_id` or `created_at`, whose old name
`date_added_to_graph` is still accepted) to a
value (equal; `null` = not set) or to operators that must all hold: `gt`,
`gte`, `lt`, `lte`, `in`, `contains` (a string field, case-blind). The
default order is newest first; `limit` is 1–500 (default 50); a `cursor`
comes back while there are more. It works on both engines, over any type
the graph holds.

### 14.8 The assistant in an app — a sealed workflow a person grants (`src/apps/grants.ts`)

An app whose chat is the person's assistant grants `orchestrator` in
`grants.workflows` and uses the kit's `useAssistant()`. The orchestrator is
SEALED, so a model's publish (`app/publish`) naming it is refused until a
PERSON grants it to that app, by name, once:

- **On a proposal.** The orchestrator holds `app/grant { name, workflow }`
  behind `approve:` (its template); a call becomes a proposal (§12), the
  card Hive's Jamie chat and Peel's DM draw, and on accept strut records
  the grant with the decider as `by` and the proposal's id. `app/grant` run
  any other way — a direct tool call, `meta/run-step`, a DAG step — throws.
- **Through `POST /apps/:name/grants`**, or a person's own `POST /apps` (a
  package install among them) whose manifest names a sealed workflow.

The same goes for `grants.automations` (an app's pages managing schedules,
which run unattended as their owner): a model's publish keeps what the
active version holds, or less, and the refusal names anything more and asks
for `app/grant { name, automations: [...] }` — a card only an ADMIN accepts,
which the job, the builder and the orchestrator hold behind `approve:` —
that records a grant of kind `automations` per workflow; then the build
publishes again.

Every later version keeps the grant while its manifest names the workflow;
nobody who opens the app is asked anything. With it, the `run/*` steps
open the workflow to the app's pages SCOPED: `run/list` lists, and
`run/get` / `events` / `files` / `transcript` / `cancel` reach, only the
runs the app launched for the same viewer (another's is not found), and a
`run/launch` `key` dedupes within that viewer's launches. A run an app
launched (`origin: "app"`):

- opens its agent sessions under `app/<name>/<viewer>/` — its `input.session`
  is the viewer's thread in that app, never their conversation in a host or
  another viewer's (the run's own job id opens as it is);
- starts its jobs (`job/start`) under `app/<name>/`, and `job/continue`
  continues only those — where the page reads them;
- leaves out every tool its agent's `approve:` gates (graph writes): nothing
  shows an app turn's proposals, and a page must not decide them;
- carries no MCP servers (a page's call has none).

### 14.9 Channels — live messages between an app's viewers (`src/channels.ts`; `plans/app-channels.md`)

A channel is a short in-memory log of JSON messages named by an app and
shared by every viewer of it (every version; a preview has its own). The
page connects nowhere: its HOST holds one WebSocket per open page and
relays it to the page over the MCP Apps bridge. Nothing is kept — no run,
no log line — and a restart empties every channel. Built: the service,
the ticket and the socket below, the bridge methods, the kit's
`useChannel`, strut's own UI as a host, the steps below, and the peer
relay.

**The steps** — for code an app runs (`ctx.app`: a step its page called, a
workflow it launched); refused without it, and refused from a page (a page
uses its host's socket):

| Step | Config | Output |
| --- | --- | --- |
| `channel/send` | `{ channel, data, key? }` | `{ cursor }` — stamped `{ actor?, code }`, `code` the workflow's name or the step the page called |
| `channel/read` | `{ channel, since?, wait? (≤ 55 000 ms), limit? }` | `{ cursor, reset?, more?, messages, members }` |
| `channel/derive` | `{ scope }` | `{ channel }` — `HMAC(per-app key, scope)`, 32 hex characters, nothing stored |
| `channel/device-token` | `{ channel, device, ttlSec? (5–86 400, default 600) }` | `{ token, path: "/channels/device", channel, device, expiresAt }` — for the device socket below |
| `channel/revoke` | `{ channel }` or `{ device }`, `reason?` | `{ revoked }` — the sockets put out now: a channel's (pages leave it, devices are closed; its messages go; they may come back), or one device's, whose tokens minted before now are then refused |

**A ticket** — what a browser host opens the socket with, since a browser
cannot set a header on an upgrade:

```
POST /apps/:name/channel-ticket        { version: "v3", peer? }     (the key, a session or a person token; x-strut-actor = the viewer)
→ 200 { ticket: "strut-channel.<claims>.<hmac>", exp: <ms> }
```

The host names the app and version it is showing; the viewer is the
request's actor (Hive: the member, with the swarm key; Peel: the person
token's own). A ticket lives a
minute (`CHANNEL_TICKET_MS`) and opens only `GET /channels`; the socket
outlives it. 400 without `version`, 404 for a version this strut does not
hold, 403 for a plain peer key. With no secret to sign under (dev mode,
the gate open) the ticket is unsigned and taken at its word.

**A peer's app** (`?app=@<peer>/<name>` in strut's UI): the ticket names
`peer`, a peer on file for the viewer (404 otherwise; the version is the peer's to check),
and the socket it opens HERE is piped to the peer's `/channels?app=<name>@<version>`
with the viewer's own token for the peer, else the box's — a person token, so the peer stamps the
person — and its CA. A clean close is passed on as clean; anything else
ends the peer's side abruptly, so it keeps the place while the host comes
back (`?client=` rides along). What the peer refuses (a version it does
not hold, a strut's credential) reaches the page as an `error` frame and a
1011 close. One hop.

**The socket** — `GET /channels` (WebSocket; plain HTTP is a 426). Through
`strut.upgrade` like `/rooms` (§10), so a host that owns the server routes
`<basePath>/channels` to it (mcp: `/lab/channels`). One credential:

| Who | How | |
| --- | --- | --- |
| a browser host | `?ticket=<ticket>` | the ticket's viewer and app; a ticket strut cannot vouch for is a 401 even beside another credential |
| a server (the peer relay) | its credential in a header + `?app=<name>@<version>` | a person token, or the key with `x-strut-actor`; a plain peer key is a 403 |
| a host coming back after a drop | either, plus `?client=<the client id it had>` | the same viewer within 10 s keeps its place: no `left`, no `joined` |

A `?ticket=` never reaches the request log (`ticket=…`).

**The device socket** — `GET /channels/device?token=<token>` (WebSocket;
plain HTTP is a 426), for a device that is not a page (a robot, a sensor,
a kiosk; plans/app-channels.md §6). The token from `channel/device-token`
is the whole credential: 401 for one strut cannot vouch for or that has
expired, 403 when its device was revoked after it was minted
(`channel/revoke { device }`; remembered until the token would have
ended, or strut restarts), 404 when the app no longer has the version
that minted it. The
socket is in the token's channel from the start and refuses any other;
frames are a host's, `channel` optional. Its messages are stamped
`from: { device }`, its presence `{ device, client, since }`, under the
same limits. A close leaves at once, and strut closes it with an `error`
frame when the token ends or the device is revoked. A `?token=` never
reaches the request log.

**Frames** are JSON, one per WebSocket message.

| Direction | Frame |
| --- | --- |
| host → strut | `{ op: "join", channel, since? }` — `since`: the cursor of the last frame it saw, to get what it missed |
| host → strut | `{ op: "leave", channel }` |
| host → strut | `{ op: "send", channel, messages: [{ key?, data }] }` — a batch goes whole or not at all |
| strut → host | `{ op: "joined", channel, client, cursor, members, messages, reset? }` — `client` is this socket's id; `messages` every state and the recent events (or what came after `since`; `reset` when that is gone) |
| strut → host | `{ op: "message", channel, cursor, message }` — the sender's own too |
| strut → host | `{ op: "presence", channel, joined? \| left? }` — a member `{ actor?, client, since }` |
| strut → host | `{ op: "error", channel?, error }` — a refusal naming its limit; the socket stays open |

A message as strut sends it: `{ from: { actor?, client? | code? | device? }, key?, data, at }`
— `from` is strut's stamp, never what the page wrote. A message with a
`key` is a STATE and replaces that sender's last one with the same key
(no sender can replace another's); without, an EVENT. A channel name
follows the session-id format. Limits (`CHANNEL_*` in
`src/channels.ts`): 8 KB of JSON per message, 256 messages kept (events go
first), 16 keys per sender, 30 messages a second per sender in bursts of
60, 8 channels per socket, 1 000 per app, a channel with nobody in it gone
after 10 minutes. A socket that misses a ping (every 10 s) is closed; a
clean close (1000 / 1001) or a `leave` sends `left` at once and drops the
leaver's states.

**The bridge** — what a host and the page say over MCP Apps
(`@strut/kit/channels`). A host that carries channels says so in its
`ui/initialize` answer, `hostCapabilities.experimental["strut/channels"] =
{ v: 1 }`; without it the kit's `useChannel` reports `available: false`.

| Direction | Method | Params |
| --- | --- | --- |
| page → host (request) | `strut/channels/join` | `{ channel }` — the host opens its socket on the first one |
| page → host (request) | `strut/channels/leave` | `{ channel }` |
| page → host (request) | `strut/channels/send` | `{ channel, messages }` — refused before a join |
| host → page (notification) | `strut/channels/frame` | one of strut's frames above as it came, or the host's own `{ op: "status", connected: false, error? }` when its socket drops |

A host keeps one socket per framed page, mints a ticket for it, and when
it drops comes back with `?client=` and each channel's last cursor as
`since`. `relayChannels` in `@strut/kit/channels` does all of it for a
browser host, given `open(client?)` (mint the ticket, make the
`WebSocket`); strut's UI runs it for an app that lives here.

### 14.10 First-party apps — the apps strut ships (`plans/jamie-app.md` §3)

Names under `strut/` are strut's: no door but strut's seed publishes one
(`app/publish`, `POST /apps`, `app/look { path }`'s preview and a package
install all refuse it). A page is FIRST-PARTY when it is a `strut/` app at a
version strut seeded, shown to a person: the connection has an actor, and
it is not the public door (§17.3). The app door marks the call
(`AppRef.firstParty`, on `ctx.app` and on every run the page launches —
`run.start.app` says so), and the page acts with its viewer's own rights,
what their person token has, where §14.8's rules hold a model-written page:

| | A model-written page | A first-party page |
|---|---|---|
| A sealed workflow (the orchestrator) | only through a person's grant (§14.8), the runs this app launched for the viewer | no grant: the viewer's runs (`actor`), whoever launched them, and every turn of a conversation the viewer may read (one they are in, or a shared one) |
| Its runs' agent sessions | under `app/<name>/<viewer>/` | the viewer's own as they are (`<actor>`, `<actor>/…`), so they are conversations (§9.1), and a conversation the viewer took a turn in or a shared one (§9.1, "Who may continue one"); any other id under the app |
| Gated tools (`approve:`) in its runs' agents | left out | kept: the proposals are the viewer's, listed by `proposal/list` and decided by `proposal/decide` — one only an admin accepts (§12) only by a viewer who is one, and a turn of a viewer who is not proposes none |
| Job ids | under `app/<name>/` | the person's own, as they are |
| The wake (§3) | none: its turns are a relay | strut's: each turn asks for it (`wakeAsked`), so a job the turn starts wakes the conversation |
| `conversation/*` (§9.1) | refused | as the viewer's person token; shown to an admin, also `everyone` (§9.1, "An admin reads every one") |

What stays the same: the manifest's grants, `llm` / `agent` / `exec` /
`acp/prompt` refused from the page, no authoring, nothing past the viewer.
With no actor (the deployment key alone) a `strut/` app is an app like any
other. An app that imports strut's components compiles them into its own
document, which runs on its own grants: rights belong to the document's
identity, never to the code in it.

### 14.11 `strut/jamie` — Jamie, the person's assistant (`plans/jamie-app.md` §5)

The app strut seeds beside `strut/views` (`src/apps/jamie/`,
`src/apps/jamie-seed.ts`): the viewer's conversations with the
`orchestrator` — the list by day, search, show more, rename, archive,
unread, and under each conversation its jobs and their pull requests —
each turn read back (§9.1), the composer (files, a model picker, "/" for a
Concept, the viewer's time zone in `context`), the jobs a turn started
(live while they run, their reply, deliverables, claims, captcha and pull
requests), the proposals it made, and what it made. First-party (§14.10).
`createStrut({ jamie: false })` or `STRUT_HOST_CONFIG`'s `jamie: false`
seeds nothing; `strut/assistant`, its name before, is removed at boot. A
host opens it as `?app=strut/jamie&solo=1`, a conversation as
`&input=session%3D<id>`.

What it calls, beyond §9.1, §12 and §14.2:

| Step | Config | Result |
| ---- | ------ | ------ |
| `llm/models` | `{}` | what `GET /llm/models` serves: `{ default, models: [{ name, provider, modelId, alias?, default, available, contextLimit?, pricing? }], listed, keyNames }` — every model aieo knows; `available` when the deployment's `STRUT_MODELS` lists it (`listed: true`), else when the provider has a key here, never the key; `pricing` is USD per million tokens, present only where the model's own rate is known: Maple's, Numes' and Token Factory's (aieo's tables), and every model bifrost's datasheet holds once the server has loaded it (`STRUT_MODEL_CATALOG`); `contextLimit` comes from the datasheet too, else aieo's table. The picker sends the choice as the turn's `params.model`, and a remembered choice no longer listed as none |
| `job/verify` | `{ job, claims?, detach? }` | `POST /jobs/:id/verify` (§5.5) as a person: every check on the job's claims (or `claims`) against its newest turn, `manual` ones too — the pass and the ledger, or with `detach` `{ job, started: true }` at once, the verdicts on `job/updates` (`evidence`, then `verify` done) |
| `git/pull-request-status` | `{ url, logs? }` | the pull request as its forge has it now — the step its host names as `pull_request_status` (§16's provides.git; github.com's is `github/pr-status`), read with the viewer's own token for that host (github.com: their `GITHUB_TOKEN`, an actor secret, `PUT /actors/:actor/secrets/GITHUB_TOKEN`): `{ url, repo, number, title, state: open \| draft \| merged \| closed, author?, head, base, headSha, body?, mergeable: boolean \| null, mergeableState?, checks: [{ name, status: failed \| running \| passed \| skipped, url?, finishedAt?, log?: { path, lines, end }, logError? }], counts }`, checks failed first; `log` / `logError` only with `logs: true`, on a failed check (docs/steps.md). Errors `pr_bad_url:` (not https, nor http to this machine), `pr_no_provider:` (nothing here serves the host), and the forge's own (github.com: `github_unauthorized:`, `github_not_found:`, `github_rate_limited:`, `github_error:`) |
| `git/merge-pull-request` | `{ url, sha? }` | merges it as the viewer through the step its host names as `merge_pull_request` (github.com's is `github/merge-pr`: squash by default, else the first method the repository allows), at `sha`, the head the viewer saw: `{ merged: true, url, sha }` (sha: the commit the merge made; other fields pass through). Refused before merging when it is not open, is a draft, has conflicts (`pr_not_mergeable:`) or has commits past `sha` (`pr_head_moved:`); `pr_bad_url:` / `pr_no_provider:` as above; github.com's `github_unauthorized:` with no token for the viewer. Runs only as a first-party page's own call, or as a proposal a person accepted — held by strut, whatever the forge's step does |

`job/verify` runs only as a first-party page's own call
(never an agent's tool: an agent verifies with `meta/verify-job`) and only
on a job the viewer launched a run of (the record's `actors`); where the
claims layer is off it says so. The page's turn into a conversation is
`run/launch` of `orchestrator` with `input: { prompt, session, context: {
line, where, timeZone } }`; a new conversation's id is `<viewer>/<12 hex>`.
The page sends into whatever conversation `conversation/list` shows; a
person continues one they took a turn in, or a shared one
(`plans/jamie-app.md` §2.2), and a refused turn
(`conversation_not_yours: …`, someone who read it while it was shared) is
a plain notice. A HOST's conversation (a Sphinx tribe's, `host: "sphinx"`
on its row, §13.4) shows with a `#` in the list and, in place of the
composer, "In a Sphinx tribe: reply there" and **Continue here**, which
forks it (`conversation/fork`) and opens the copy. **Connect** (the list's
header) lists the viewer's linked Peel accounts with Remove
(`account/links`, `account/unlink`) and, on Link Peel, shows a link
challenge from `account/link` as a QR and an Open in Peel link (the host
page hands a `peel:` link to the device), reading `account/links` every
3 s until the link shows (§13.6). A captcha's answer
is a job turn, `run/launch { workflow: <the job's>, job, input: { prompt:
"[captcha-answer] {…}" }, conversation }`; so is a pull request's Fix, when
its checks failed (`prompt`: which checks, and the branch to push the fix
to). A pull request is one card per thread, at its newest mention; a job's
own card keeps its pull requests in sight while it is collapsed, unless the
thread shows them. A person's attached files show under their message: an
image as a thumbnail that opens large, a text file to read, the rest by
name, each read with `run/files` on the turn's run. The page reads any turn
of a conversation its viewer may read (one they are in, or a shared one),
whoever took it. Share puts a conversation in everyone's list
(`conversation/update { shared }`); a reply has Copy. An ADMIN
(`conversation/list` says `admin: true`) also has **Everyone**, folded at the
end of the list (§9.1, "An admin reads every one"): every conversation on
this server (`conversation/list { everyone }`, searched with the rest — a
title, who started it, a host — and Show more), each row with who started it,
a tribe's with its `#`, and no menu. One that is not the admin's opens
read-only (`conversation/get { everyone }`): never marked read, its proposal
cards with their status and no Accept or Reject, and in place of the
composer "<person>'s conversation: you are reading it as an admin" with
**Continue here**, which forks it (`conversation/fork { everyone }`) and
opens the admin's own copy; a host's keeps its own bar; no Share. A link an
admin may not read as themselves (their address to one they were reading,
reloaded) opens the same way, read again with `everyone`. Under the composer
every viewer reads "Admins on this server can read conversations with
Jamie." A deliverable `strut/views`
draws shows in the thread; the rest is handed to the host as
`?artifact=<served path>` or `?app=<key>` (`ui/open-link`, §14.3).

### 14.13 `strut/knowledge` — the Concept tree (`plans/knowledge-app.md`)

The app strut seeds after `strut/views` (`src/apps/knowledge/`,
`src/apps/knowledge-seed.ts`), in place of Hive's org graph view: the
organisation's Concepts as an outline beside their graph. Roots are the Concepts
with `PARENT_OF` children and no parent, biggest tree first; a Concept in no
tree is listed under "Not in any tree"; a Concept with two parents is a row
under each. The main view is the graph (`NodeGraph` on `PARENT_OF` only, so every node
in it is a Concept) round the concept
picked in the outline, search or a link: each node's chip expands its
neighbours or collapses them again, and a click opens the concept in a panel — its
path, description, `docs` as markdown (`DocumentView`), parents and
children, `repo` and `file`. Search is
`NodeSearch` on `Concept`.
First-party (§14.10), so it reads as its viewer. `createStrut({ knowledge:
false })` or `STRUT_HOST_CONFIG`'s `knowledge: false` seeds nothing. A host
lists it from `GET /apps` (title `Knowledge`) and opens it as
`?app=strut/knowledge&solo=1`, a concept as `&input=concept%3D<ref_id>`;
each selection is reported back the same way (`ui/open-link` to the app
itself), so the host's address bar follows it.

Its graph grants are reads only: `graph/find` (every Concept, 200 a page),
`graph/graph-edges` (the edges among them, 1,000 `ref_ids` a call with every
Concept as `among`; past 5,000 Concepts the page says it read part of the
graph), `graph/graph-get-batched` (the selected concept, fresh),
`graph/graph-neighbors` and `graph/graph-search`. The same calls on a Neo4j
and a Ladybug file.

From the HISTORY (`plans/concept-history.md` §8 item 4), with one more read,
`history/read`, drawn by `strut/views`' `ConceptDiff`: a concept's panel has
**History** — `log { path: "concepts/<key>.md" }`, the page followed through
renames, each commit's change drawn from two `show`s, two commits compared —
and **Changes** over the graph is the tree between two moments, `diff { from,
to, path: "concepts" }`, from "1 day ago" to now by default; any time, date,
commit or Concept branch (§5.7; `history/read branches` lists them) may be
typed — `now` against a branch's name is main against that branch — and
"Recent changes" lists the history's last commits on `concepts`. With no history on the server (no graph, no `git`,
`STRUT_HISTORY=0`) both say so. There is no revert: a page may not write a
Concept (`reservedAppType`), so a person puts a page back through a
proposal an agent makes or through `graph/edit-node` outside the app.

The LEARNING LOOP (the `dream`, docs/knowledge.md "The dream"), with these
grants: `knowledge/claims`, `knowledge/checks`, `knowledge/add-check`,
`knowledge/cases`, `knowledge/trial`, `knowledge/test`, `knowledge/use`,
`knowledge/sample`, `knowledge/cycles`, `proposal/list`, `proposal/get` and
`proposal/decide`. A Concept's panel lists its CHECKS (`knowledge/checks {
concept }`, shown only when the page it answers is that node;
plans/claim-trials.md): each claim, the cases that test it (`{ id,
workflow, input }`, `id` the TestCase node several claims may share) and a
dot per verdict on the page's wording now (`byTree`: the page has pages
under it, so the verdicts and each claim's `status` are on the whole tree
as it is now, by `treeVersion`, and an edit to any page under it starts a
fresh count), and the TESTS of
the page, each two wordings (`page`, `change`) with every claim's verdicts
on each, and which of the two it `tried` (`change` until it is used, then
`page`). The answer is `{ concept, ref_id, version, treeVersion?, byTree?, docs, fromGit?, checks:
[{ id, text, status, speaker?, latest?, cases, samples }], tests: [{ id,
at, page: { version, docs, samples }, change: { … }, live, tried }], running: [{
id, test?, claim?, total, done, errors }], problem?, unopened? }` (`problem`: what the
last run left with no verdict, in a line; `unopened`: of those, the samples
whose run never opened the page, by case id), a sample `{ run,
workflow?, supports, content?, at?, case?, trial?, ms?, cost? }` (`case`: the id of
the TestCase a trial replayed; `ms` and `cost`, a trial's only: how long its
run took and what its model calls cost in dollars, 0 when none did, from the
run's summary). An ADMIN's page also
calls `knowledge/trial { claim, n }` (each case `n` times, as trials, each
judged by every claim its case tests: the jobs, proposals and runs on
other servers a trial would start are held, and a case whose workflow is
a job's runs as a job of its own, closed once judged; a trial's
`run.start` and summary carry `trial: { case, claims }`, and no launch
body takes the field),
`knowledge/cases { claim, cases }`, `knowledge/add-check { concept, text }`,
`knowledge/test { concept, docs, n }` or `{ test, n }` (the page against a
changed wording; nothing on the page changes), `knowledge/use { test }`
(the page takes the other wording: `{ ok, landed }`, or `{ ok, proposed }`
for a page whose text comes from git) and `knowledge/sample { workflow, run
}` (a trial run's input and output). Trials return at once; the page reads
`knowledge/checks` again while `running` is not empty. Where the page may
not read the namespace the tree is kept in (a personal strut, whose pages
read `shared`) or the server keeps no claims, the step refuses and the
panel says why in one line. Above them, where the tree is reviewed (the dream's input `review: true`;
by default its changes land at once), the
CHANGES to that Concept the dream proposed and waiting on a person
(`proposal/list { workflow: "dream", status, input: true }`, pending and
failed): a `graph/edit-node`, `move-node` or `delete-node` on its `ref_id`,
or a `graph/create-triplet` adding a page under it along `PARENT_OF`. Each
is drawn by `ConceptDiff`'s `proposal` (its title, rationale and what it
changes on the page as it is now) with Accept and Reject through
`proposal/decide`; an accepted change reads
everything again. Only an ADMIN sees and decides the dream's changes (they
are made in no conversation, §12); a member sees the checks and their
verdicts. **Waiting**
over the graph lists the Concepts with a change waiting or a claim refuted
(`knowledge/claims`: every Concept carrying claims, with them), each
opening its Concept.

WHAT THE DREAM LEARNED, afterwards, for an ADMIN: `knowledge/cycles { tree?,
limit? }` (default 20, at most 100) answers `{ cycles: [{ run, status,
startedAt, finishedAt, tree, source?, review, turns, more?, lessons: [{
session, turn, said, concept, claim, claim_id?, recorded?, change? }],
stuck, error? }] }`, newest first: the dream's runs that read something
(a quiet or parked run is none). Its lessons quote the conversations the
sealed dream read, so it answers strut's own page shown to an admin, in the
page's own call, and refuses everyone else (`… is an admin's`): the same
viewer who sees the dream's proposals. **Learned** over the graph (shown
only when the read answers) lists the recent cycles, each with when it ran,
its tree, `reviewed` when its changes waited for a person, and its lessons
(what a person said, the claim on which page, the change); opened, the diff
of what its run changed (`history/read log { run, path: "concepts" }`, then
the commit before the first: `ConceptDiff { from, to }`). A Concept's panel
lists the cycles about it: a lesson's claim on it, or a run named on its
own history's commits. With no history on the server the diff says so; a
reviewed cycle changed nothing under its own run (what a person accepted
is its own `proposal <id>` commit).

### 14.14 `strut/earnings` — Earnings for an admin, and admin-only apps

The Publish dialog's Earnings tab (§18, §19) as an app strut seeds on every
server (`src/apps/earnings/`, `src/apps/earnings-seed.ts`): for a host that
frames apps for an admin — Stadeum's org admin pages — and never shows
strut's own UI. On top the wallet: its balance in sats and at the rate,
**Add sats** (an invoice as a QR code, paid from the admin's own wallet,
read until it settles) and **Withdraw** (a BOLT11 invoice pasted, read,
confirmed at its amount and fee cap, paid — warning when it would leave the
wallet short of what workers are owed), the credit still owed as service,
once any worker was paid what workers are owed for accepted answers and
whether the balance covers it (§19, `plans/human-steps.md` §8.1), the
books' check, and the sends still on their way (Read it now;
Record as paid or Drop once stale). Then earned, cost, margin, received and
withdrawn over 7 / 30 / 90 days or all time, by item and by day; the credit
this server BOUGHT at other strut servers (what is left there, a purchase
still being paid, with Drop); which wallet is set. The wallet is read-only
here: one the deployment sets (`LIGHTNING_*`, `env: true`, a Stadeum box's
treasury) is changed there, one set by hand in strut's console
(`PUT /earnings/wallet`). Buying credit at another server has no button: it
is an accepted `remote/buy-credit` proposal (§17, `plans/paid-runs.md`
§10), which the assistant makes and an admin accepts. A host opens it as
`?app=strut/earnings&solo=1`; `createStrut({ earnings: false })` or
`STRUT_HOST_CONFIG`'s `earnings: false` seeds nothing.

**`strut/selling`**, its companion (`src/apps/selling/`,
`src/apps/selling-seed.ts`, seeded and turned off with it): what anyone may
run here and for how much (§17.1's `runnable`), for the same host — Stadeum
frames it on its Publishing page. Each workflow anyone may run shows its
price per run and nothing else (empty: free); ⇄ adds a charge for usage
(base + markup × cost), setting the per-run cap that needs; the row's
settings hold the markup, the per-run and daily caps, the credit a buyer
needs (derived), what a buyer gets back (`results`), files
(`attachments`), whether anyone sees how it is built and its past runs, what
running it reaches and what it earned; a switch makes it public or not, and
"Make a workflow public" picks one, saying first when strangers' runs would
act or run code. The apps anyone may open (§17.1's `apps`) are a list of
their own: each with the link a visitor opens and a way to make it private,
and "Make an app public", which says what the app brings into view and
adds it as the Public view tab does with nothing unticked (held at the
version it shows, as any app added there). Who may sign in (`visitors`) is
one card. Edits gather in a draft of the record, saved whole. Its steps,
`selling/view` (`GET /public-view`), `selling/save` (`PUT /public-view`),
`selling/item` (`GET /public-view/runnable?workflow=`), `selling/workflows`
(`GET /workflows`, names and descriptions), `selling/apps` (`GET /apps`:
`{ apps: [{ name, title, description?, admin?, link? }] }`, `link` on an
app in the public view) and `selling/app` (`GET /public-view/needs?app=`),
go through an admin door of their own as `earnings/*` do; it reads the books with `earnings/read` and
the wallet with `earnings/wallet`.

**Admin-only.** `admin: true` in an `app.yaml` makes an app an admin's:
`GET /apps` lists it (with `admin: true`) only to FULL scope — the
deployment key, an admin's session (`POST /auth/ticket { actor, role:
"admin" }`, §13.1) — and leaves it out for a member's session, a person
token or a peer; `GET /apps/:name`, `GET /apps/:name/versions` and the
version's files (`GET /apps/:name/:version/files[/…]`) answer those `403`.
A file read by the version's FILE TOKEN (`?t=`) is served as for any app:
only a full-scope listing mints one, and the framed document is read with
it. The flag also closes its tools to anyone else: a page's call of an
admin's app answers an admin alone (`is an admin's app`), its database
(`sqlite/*`) included — a host still calls what its `hosts:` names.
Within that, what it may DO is its grants and its steps' own checks.
`strut/earnings`, `strut/selling` and the Workers app (§14.15) say it; their
usage (`GET /apps/:name/usage`, §14.6) is an admin's too. A PACKAGE's
`admin: true` app — its version installed by the package, under its
prefix — shown on a full-scope connection gets the admin's scope for that
package's own steps: each call's `secrets` is bound to it, so they find
`secrets.deployment` for the names the package provides (§16, "Secrets a
package provides"). A member's session, a run the page launches and any
other package's step get none of it.

**Its steps** go through the admin door (`src/steps/lib/earnings/_door.ts`):
each is the route it names, made as an in-process request in the viewer's
name (`inProcessRequest`, so a withdrawal is booked with who paid it out),
answered as that route answers. The door is never on the shared services
bag: the app door (`POST /mcp`) hands it to the bag of one call — a
FIRST-PARTY page's (§14.10) whose connection holds full scope
(`AppRef.admin`) — and to nothing else, so no workflow, agent, model-written
page or member's page reaches it, and each step refuses without both.

| Step | The route | Answers |
| ---- | --------- | ------- |
| `earnings/read { by?, days?, from?, to?, package?, wallet? }` | `GET /earnings` (through `ctx.services.earnings`) | §19's view |
| `earnings/wallet` | `GET /earnings/wallet?check=1` | §18's info with `check`; `{ provider: null, receive: false, pay: false, host: true }` where the host brought its own wallet |
| `earnings/entries { kind?, runId?, before?, limit? }` | `GET /earnings/entries` | `{ entries }` |
| `earnings/deposit { sats }` | `POST /earnings/deposit` | the deposit, plus `qr`: the invoice (`LIGHTNING:` and upper case) as an SVG `data:` URL, since a page has no QR library |
| `earnings/deposit-read { paymentHash }` | `POST /earnings/deposits/:hash/read` | the deposit |
| `earnings/read-invoice { invoice, balanceMsat?, usdPerBtc?, provider?, owedToWorkersMsat? }` | none: `src/payments/withdraw-reading.ts`, the reader strut's own Withdraw dialog uses | `{ ok: true, msat, maxFeeMsat, expiresIn, usd?, overBalance, network?, shortOfWorkers?, invoice } \| { ok: false, error }` (`shortOfWorkers` as §19's Withdraw says); pure, needs no door |
| `earnings/withdraw { invoice, msat, maxFeeMsat? }` | `POST /earnings/withdraw` | `{ ok: true, state, paymentHash, msat, feeMsat, … }`, or the refusal as an answer, `{ ok: false, status, error, code?, walletCode? }` |
| `earnings/withdrawal-read { paymentHash }` | `POST /earnings/withdrawals/:hash/read` | as `earnings/withdraw` |
| `earnings/withdrawal-resolve { paymentHash, action, feeMsat? }` | `POST /earnings/withdrawals/:hash/resolve` | `{ action, entry? }` |
| `earnings/remote-credit { balance? }` | `GET /remote/credit` | `{ sellers }` |
| `earnings/drop-purchase { seller }` | `DELETE /remote/purchases?seller=` | `{ seller, dropped? }` |

Any other refusal is the step's error, the route's `code` first.

### 14.15 The Workers app — an installed package's admin app (`plans/human-steps.md` §9)

The staff's `/tasks` routes (§22) as an admin's page. Strut ships none:
it shipped `strut/workers` until 2026-12, and the page left with it. The
box's WORKERS APP (`src/apps/workers-app.ts`) is an installed package's
`admin: true` app whose `app.yaml` says `workers: true` — at a version the
package installed (a fork's carried forward); with several, the first by
name; `workers: true` on any other app means nothing. With none, a box has
no Workers app: its human steps still run, and these routes serve an
admin. Strut finds it in four places:

- **Support** keeps its tables in its SQLite (§22, "Support"): it carries
  `db/001-support.sql`, the tables the `support/*` steps write (the test
  package `src/apps/__fixtures__/workers-package/` has them). The payout
  and welcome lines go there, and a run it launches carries `sphinx`.
- **The Sphinx daemon's push** names `strut/workers` (or `strut/staff`,
  §14.16): the host door reads either as the Workers app (`host.app`).
- **`GET /apps`** marks it `workers: true` (full scope alone), and strut's
  UI opens a waiting run's `task:<id>` in it.
- **Its page, shown to an admin** (`AppRef.packageAdmin`), is answered by
  the `staff/*`, `support/*` and `earnings/read` steps it grants: its bag
  holds the staff door and `sphinx`, never the earnings door, and the
  package's own steps see neither. Like every admin's app (§14.14), its
  tools answer an admin alone.

TAKING strut/workers' PLACE. A box that ran strut's own keeps its database
and viewers' state under `strut/workers`; a boot deletes that app's record
alone. The package's install takes them before its own migrations run,
when its app has none of its own — so the package carries
`db/001-support.sql` as it is — and a boot copies the customers strut's
task store kept (2026-12-01 until then: `customers`, `customer_deposits`,
`customer_requests`, a type's `customer_id`) into the app's tables of the
same names (and `customer_types`) once, while those are empty, leaving
strut's own as they were. `STRUT_HOST_CONFIG`'s `"workersApp": false` is
still taken, and changes nothing.

**Its steps** go through the STAFF DOOR, `staffAdmin`
(`src/steps/lib/staff/_door.ts`): one request to a `/tasks…`
route — no other path — in process and in the admin's name (`inProcessRequest`), so a
grant's `by`, a type's `changedBy`, a take-back's `takenBackBy` and a
verdict's `by` name the admin. The door and its check are `src/steps/lib/_admin-door.ts`'s, which
the `earnings/*` steps share: only an admin's page shown to an admin of
this server (strut's own, or the Workers app), never a workflow, an
agent's tool, a model-written page, a package's own step or a member's. A route's refusal is the step's error, its `code` first. None is
kept as a run, and a call through an admin door hands the deployment's
`onRunEvent` no event (src/apps/tools.ts `adminBag`), so a test's expected
answer and a grader's note, which the test steps read and write, stay
behind the routes; the steps that write one list `expected` in `redact`,
and the app monitor keeps a call's config with those fields redacted.

| Step | The route | Answers |
| ---- | --------- | ------- |
| `staff/stats { type? }` | `GET /tasks/stats` | `TaskStats` |
| `staff/numbers { type?, days? }` | `GET /tasks/numbers` | `{ types: TypeNumbers[] }` |
| `staff/types` | `GET /tasks/types` | `{ types, tasks? }`, each type with `share: { public, link?, peelLink?, qrSvg? }` — whether its `app` is in the public view and, when it is, its share links (`publicAppLinks`, §17) and `peelLink` as a QR code (an SVG string); `tasks` the same for Tasks (`strut/tasks`), the page every invite opens; neither when the public view door has no share read (a host's own) |
| `staff/save-type { name, title?, app, answer, leaseSeconds?, withinHours?, enabled?, open?, starter?, retake?, pick?, paySats?, payUnit?, holdHours?, payOn?, limits?, tests?, copies?, attachments?, standing?, round?, check?, keep?, payPer? }` | `PUT /tasks/types/:name` | `{ type }` |
| `staff/delete-type { name }` | `DELETE /tasks/types/:name` | `{ name, revoked }` |
| `staff/round-items { type }` | `GET /tasks/types/:name/round` | `{ type, workflow, input?, items, last? }` |
| `staff/send-round { type, input? }` | `POST /tasks/types/:name/round` | `{ runId, workflow }` |
| `staff/type-workflows { type }` | `GET /tasks/workflows?type=` | `{ type, workflows: [{ name, standing }] }` |
| `staff/workers { status? }` | `GET /tasks/workers` | `{ workers }` |
| `staff/worker { actor }` | `GET /tasks/workers/:actor` | `{ worker, holding?, week, recent }` |
| `staff/set-worker { actor, status?, note? }` | `PUT /tasks/workers/:actor` | `{ worker }` |
| `staff/grant { actor, type, qualify? }` (`actor` `@me`: the admin themself, "Try it yourself") | `PUT /tasks/workers/:actor/grants/:type` | `{ worker, notice? }` |
| `staff/revoke { actor, type, why? }` | `DELETE /tasks/workers/:actor/grants/:type` | `{ worker }` |
| `staff/tasks { type?, status?, workflow?, runId?, group?, by?, review?, test?, before?, limit? }` | `GET /tasks` | `{ tasks }`; each task's `group` when its run named one |
| `staff/task { id }` | `GET /tasks/:id` | `{ task, run }`; `task.reply` is the run's reply to its workers, when it made one (§22, "A run's reply") |
| `staff/file { task, path }` | `GET /tasks/:id/files/<path>` | one file, as `run/files` answers: the task's own, an answer's, or one its reply lists |
| `staff/take-back { task, worker?, why }` | `POST /tasks/:id/take-back` | `{ task, earnings }` |
| `staff/review { task, worker?, verdict, why?, marks? }` | `PUT /tasks/:id/review` | `{ task, worker, lease, review, earning? }` |
| `staff/groups { type?, group?, status?, limit? }` | `GET /tasks/groups` | `{ groups: [{ group, type, tasks, answers, ok, rejected, unreviewed, workers, first, last, status, statusAt?, statusBy?, why? }] }`, the one with the newest task first |
| `staff/review-group { group, type?, verdict, why?, adjustment?, adjustmentWhy?, key? }` | `POST /tasks/groups/review` | `{ reviewed, more, adjustments? }`: the verdict on every answer in the group with none yet, one `review` each; a verdict given stays. With `ok`, `adjustment` (`{ percent }` of the pay of the answers it marks, or `{ sats }` once per worker) pays each an adjustment (kind `bonus`) at once |
| `staff/adjust { worker, type, sats, kind?, why?, key? }` | `POST /tasks/adjustments` | `{ adjustment }`: an adjustment with no approval, paid at once, counted in the type's spend and budget; on an owner's type charged to its account (`409 insufficient_funds` when that is short) |
| `staff/owners` | `GET /tasks/owners` | `{ owners }`: each owner's account and the types it owns (`plans/task-owners.md`) |
| `staff/owner { owner, before?, limit? }` | `GET /tasks/owners/:owner` | `{ owner, entries }` |
| `staff/open-owner { owner }` | `PUT /tasks/owners/:owner` | `{ owner }` |
| `staff/owner-credit { owner, kind, sats, key?, why? }` | `POST /tasks/owners/:owner/credit` | `{ owner, entry, existing }` |
| `staff/owner-deposit { owner, sats }` | `POST /tasks/owners/:owner/deposits` | the deposit invoice, `{ state: "pending", invoice, paymentHash, msat, owner, expires }` |
| `staff/owner-deposit-read { owner, paymentHash }` | `GET /tasks/owners/:owner/deposits/:paymentHash` | `{ state, owner, deposit? }` |
| `staff/group-status { type, group, status, why? }` | `POST /tasks/groups/status` | the group as `staff/groups` lists it: its status `open`, `submitted` or `done`, every change kept with who and when |
| `staff/tests { type?, retired? }` | `GET /tasks/tests` | `{ tests }` |
| `staff/test { id }` | `GET /tasks/tests/:id` | `{ test, instances }` |
| `staff/save-test { id?, type?, show?, files?, expected?, grade? }` | `POST /tasks/tests`, or with `id` `PUT /tasks/tests/:id` | `{ test }` |
| `staff/test-file { id, path, base64 }` | `PUT /tasks/tests/:id/files/<path>` (the bytes) | `{ test }` |
| `staff/test-from-task { task, expected?, grade? }` | `POST /tasks/:id/test` | `{ test }` |
| `staff/retire-test { id }` | `DELETE /tasks/tests/:id` | `{ test }` |
| `staff/invite { sats?, type?, types?, label?, lang?, peel?, name?, app?, note? }` | `POST /tasks/invites` | `{ code, link, shortLink?, sats, status, type?, types?, peel?, name?, app?, note?, qrSvg }` — `qrSvg` the link as a QR code (an SVG), the step's own, as staff/types' share |
| `staff/invites {}` | `GET /tasks/invites` | `{ invites, sats, why? }` |
| `staff/cancel-invite { code }` | `POST /tasks/invites/:code/cancel` | `{ code, status }` |
| `staff/tasks-online {}` | `POST /tasks/online` | `{ app, public: true }` |

A Workers app grants beside them `app/list` (a type editor's app picker,
whose grants it checks with `taskAppProblem`), `earnings/read` (what
workers are owed beside the wallet) and `people/names` (the workers'
names, §13.3). `staff/invite` and `staff/tasks-online` are how it brings
workers in: a one-use invite link with its QR code, and Tasks put in the
public view (`staff/types`' `tasks`: the share of `strut/tasks`).

### 14.16 `strut/tasks` — the worker app every server has (`plans/human-steps.md` §5)

AN OLD NAME (`src/apps/renamed.ts`): `strut/staff` is `strut/workers` and
`strut/worker` is `strut/tasks`. `GET /public/apps/<old name>` and its
`/document` answer for the new name (`name` in the body is the new one),
the web UI's `?app=` / `?back=` is put to the new name before it loads, and
an invite token naming the old app opens the new one. A box that ran the
old names carries them over at its first boot: the old app's database and
viewer state move to the new name, the old app is deleted, and each task
type's `app` and the public view's entry name the new one.

ONCE A PACKAGE ANSWERS THE WORK (`src/apps/tasks-seed.ts` `tasksStandIn`):
while `strut/tasks` is OUT of the public view, `GET /public/apps/strut/tasks`
and its `/document` answer for the box's WORKER PAGE — an app of the package
that answers `human` (`provides.human`, §17) whose `app.yaml` says `worker:
<that package>`, in the public view, the first by name (`name` in the body is
its own, which a visitor's host hosts). So when a box's work moves to that
package, an admin takes Tasks out of the public view and puts the package's
page in, and every link to Tasks — an old invite's, the page a worker saved
in Peel — opens the package's page. Staff's invites still count Tasks as
online then, so an old invite's link keeps working. While Tasks is in the
public view it is itself.

A worker app strut seeds on every server (`src/apps/tasks/`,
`src/apps/tasks-seed.ts`, after `strut/views`: it is `WorkerPage`),
titled "Tasks" (named `strut/worker` until 2026-11-25), for any task type
whose answer is plain fields and photos:
a type names `strut/tasks` as its `app`, and no app is built for it. It is
NOT an admin's: anyone with the deployment's key or a member lists it, and
nobody outside reaches it until an admin puts it in the public view (`PUT
/public-view { apps: [{ name: "strut/tasks" }] }`, or `app/make-public`).
Its page signs a VISITOR in (the public view); a member or an admin — the
page in their assistant's chat, or strut's UI — is signed in already, as
`task/me` says, and works and earns as themselves. Then it shows their
DASHBOARD (`WorkHome`, from
`task/me { all }` and `task/history { all }`): the server's one work link,
across every app of the public view. The task in their hand (Continue), each
kind of work they can do with its pay and whether there is work of it now
("Any time" for a standing type, "3 waiting", "None right now"; a kind
another app draws says "in <app>" and opens that app on it,
`?app=<app>&input=type%3D<type>`, with a Back bar returning here — "Opening
another app from a visitor's page", above), what they earned
here (ready to withdraw, held), and their own tasks newest first with how
each ended and what it earned — and, on an answer the workflow replied to
(`task/reply`, §22), a "Reply" line that opens to draw it (`TaskReplyView`:
`show.ask` or `show.title`, `show`'s other plain fields, its pictures read
through the answered lease, any other file named; a picture is read only
when its line is opened). Choosing a kind (or Start working, any kind)
takes its tasks one after another (`useTask(type)`), each drawn by
`WorkerTask`: what it pays, what
it asks (`show.ask`, `show`'s other plain fields, its image files), Take a
photo or Choose one when the type takes files (held to its `attachments`
rule), the answer's fields in `TaskForm`, Send and Skip; then what the last
one earned — and the workflow's reply, drawn as it lands while they are
still there (`task/history` read every 4 s for at most 2 minutes, stopping
when it comes; a later one shows on the task's row; a type whose workflow
never replies shows nothing more) — with Next task (only when there is more of that kind; no task is
leased until it is pressed) and Back to your work. Strut's account widget
(`account:`) shows the balance and Withdraw. Grants `task/next`,
`task/submit`, `task/skip`, `task/file`, `task/me`, `task/history` and
`task/withdraw`; `permissions: [camera]`. First-party, but a
visitor's page gets no first-party rights, and its grants are the worker's
steps alone. `createStrut({ worker: false })` or `STRUT_HOST_CONFIG`'s
`"worker": false` seeds nothing. The same screen runs over a package's worker steps on a page whose
app.yaml names the package (`worker: acme/work`): the kit's worker hooks,
the account widget and its withdraw sheet call `acme/work/next`,
`acme/work/me`, `acme/work/withdraw`… in the place of `task/*`
(docs/apps.md "WORKER STEPS BY APP").

### 14.17 An app's own SQLite (`src/apps/data.ts`; `plans/apps.md` §4.4)

**The file.** One per app, `<dataDir>/apps/<name>/data.db`, beside its
versions and shared by all of them; owner-only (the file `600`), on
`node:sqlite`, extensions never enabled; the rollback journal, so the file
at rest is the whole database. A strut whose run store is in memory keeps
them in memory. A delete of the app keeps it.

**Migrations.** `db/*.sql` in the app's directory, applied in name order
(code-unit order: `001-…`, `002-…`, `010-…`), each ONCE, each in its own
transaction, and recorded in the database's `_strut_migrations` (`name`,
`sha256`, `applied_at`). Applied:
- at every publish (`POST /apps`, `app/publish`, a package install — they
  all go through it), after the build and before the version is recorded:
  the first that fails rolls back and the publish is refused with its
  error (`400 { error, errors }`), recording no version; those before it
  stay applied;
- at a preview (`app/look { path }`), as a publish would;
- for strut's own seeded apps, at every boot.

`app/build` runs them on an empty database in memory and reports the one
that fails as a build error. A migration that ran is never run again: one
whose file changed since is a publish WARNING, never a re-run (on a
package install, one of the install's `warnings`, under the app's name). Rolling
the app back never rolls its schema back, so migrations are additive. A
migration that commits or rolls back strut's transaction itself fails.

**The steps.** Each runs ONE statement (text holding another is refused,
never cut short; comments after it are fine):

| Step | Config | Answer |
| ---- | ------ | ------ |
| `sqlite/query` | `{ sql, params?, maxRows?, app? }` | `{ columns, rows, truncated }` — one object per row keyed by column; at most `maxRows` rows (default 1000, at most 10000) and 4 MB of them, `truncated: true` past either. It runs under `PRAGMA query_only`: a write in it fails |
| `sqlite/exec` | `{ sql, params?, app? }` | `{ changes, lastInsertRowid }` |
| `sqlite/batch` | `{ statements: [sql \| { sql, params? }], app? }` (at most 1000) | `{ results: [{ changes, lastInsertRowid }] }` — in ONE transaction: a failing statement rolls all of them back and is named (`statement 2: …`) |

`params` is a list for `?` or an object for `:name` / `@name` / `$name`.
`:actor` (or `@actor`, `$actor`) is strut's: the caller's own actor — a
page's viewer, the person a host's call is for, a run's actor; NULL with
none — so a page reads and writes "mine" without being told who its
viewer is; a value the caller names `actor` is replaced, and a statement
naming it takes its other values by name. A
whole number goes in as an INTEGER, a boolean as `1` or `0`, `{ base64 }`
as a blob and any other object or list as its JSON text. A blob comes back
as `{ base64 }`, an integer past 2^53 as its decimal text. Refused, by a
keyword pre-check that reads past strings, comments and quoted names:
`ATTACH`, `DETACH`, `VACUUM INTO`, `load_extension`, a PRAGMA outside
`table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`,
`index_xinfo`, `foreign_key_list`, `foreign_key_check`, `integrity_check`,
`quick_check`, `user_version`, `page_count`, `page_size`, `freelist_count`
(and any of them set, `= x` or `(x)` on the last four), the same names as
`pragma_<name>` functions, and a statement that opens or ends a transaction
(`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`). A
statement's run time is not bounded: `node:sqlite` has no interrupt.

**Which database.** `ctx.app`'s: a page's `step_run`, a host's call of the
app's tools (§13.5: listed in its `hosts:` entry, and the manifest grants
`sqlite`), a run the app launched. There, `app` is refused, even naming
itself, so a page never reaches another app's file. With no `ctx.app` (a
workflow of its own, an agent granted `sqlite/*`), `app` names an app that
exists. A visitor's page (§17) gets none of them. The kit's `useSql(sql,
params?, { maxRows?, refetchInterval? })` and `useSqlMutation()` → `{
exec, batch }` are over them, and a write that lands refetches every
`useSql`.

### 14.12 Branding — the look every app here is shown in (`src/brand.ts`)

A page takes its look from its host: the kit's stylesheet reads the MCP
Apps style variables a host sends in `hostContext.styles.variables`
before its own defaults (`kit/src/styles/base.css`). Strut keeps one
brand per server and its UI sends it to every app it hosts (§14.3), here
or a peer's, published before the brand or after. No app is rebuilt: a
change shows the next time a page loads.

```
GET /brand[?app=]         any credential
PUT /brand                full scope: { name?, color?, colorDark?, radius?, font?, palette?, scheme?, unbranded? }
GET /public/brand[?app=]  no credential: { styles } (the look alone, for a visitor's page)
```

A visitor's page has no credential, so strut's host reads `GET /public/brand?app=<name>`
for it (`cache-control: public, max-age=60`) and sends it the same styles
(without exposing `unbranded`).
The host draws its own frame around an app alone (`?solo=1`: the loading
screen, the Back bar) in the brand's font, on the palette's background (the
kit's neutral surface without one), so the page reads as one from its first
paint.

Both `/brand` routes answer `{ brand, styles }`. `PUT` replaces the whole brand: a field
left out (or `""`, `null`) is unset, and `{}` resets it (`styles` then carries the default font alone).
400 with `error` on a bad field, and nothing changes. Kept in
`<dataDir>/brand.json`, so it moves and is backed up with the data.

| Field | What | Sent as (light and dark) |
|---|---|---|
| `name` | who this server is to the people who use it — the employer a worker works for, the org: plain text, 1 to 60 characters. Not a style, so `styles` ignores it | each app document as it is served (`<meta name="strut-name">`, the kit's `useHost().name`): Tasks heads its page with it, "Tasks" under it; strut's host signs a visitor in, and a native host (Peel) keeps the connection, under it; the invite page (`/public/join`) says "‹name› invites you" |
| `color` | `#rrggbb` (or `#rgb`): primary buttons, the selected item, focus rings | `--color-background-inverse`, `--color-ring-primary`, and `--color-text-inverse`: the theme's palette `background` when that reads on it (4.5:1 — dark green on lime), else near-black or white, whichever reads better |
| `colorDark` | the color in the dark theme; `color` when unset (and the reverse) | the same, in the dark theme |
| `radius` | a length in `px`, `rem` or `em` (`0.5rem`) | `--border-radius-md` |
| `font` | a font-family list (`"Avenir Next", system-ui, sans-serif`). An app's page loads no font from the network, so only fonts the viewer's machine has render. Unset: the humanist sans, `"Avenir Next", Avenir, "Segoe UI", system-ui, sans-serif` (`DEFAULT_FONT`: Avenir Next on Apple devices, else the system's) | `--font-sans`, always: an app in `unbranded` alone keeps the kit's font |
| `palette` | the page's colors, `{ light?, dark? }`, each `{ background?, muted?, card?, text?, textMuted?, border?, success?, warning?, danger? }` in `#rrggbb`. A theme or color left out keeps the kit's | `background` → `--color-background-primary`; `muted` (a choice to tap, a quiet fill) → `--color-background-secondary`; `card` → `--color-background-tertiary` (`muted` without one); `text` → `--color-text-primary`; `textMuted` → `--color-text-secondary`; `border` → `--color-border-primary`; `success` / `warning` / `danger` → `--color-text-success` / `-warning` / `-danger`, in that theme only |
| `scheme` | `"light"` or `"dark"`: every page in this one theme, whatever its host asks for — a brand whose palette is drawn for one | `styles.scheme`; strut's host hands the page that theme and its variables (`hostContextFor`, web/src/app-host.ts) |
| `unbranded` | app names that opt out of visual brand styles (colors, palette, radius, font, forced `scheme`); deduped and sorted | `GET /brand?app=` and `GET /public/brand?app=` answer `styles: null` for opted-out apps (stripping any `@...` version/preview suffix). Never exposed on `/public/brand`; `name` still rides in their documents |

`styles` is what a host sends: `{ light: { variables }, dark: { variables }, scheme? }`,
the standard names only. The MCP Apps client refuses a host context that
carries a name the spec does not list, so `--primary` or `--chart-1` can
never be sent this way. In the kit, the color is `bg-primary` /
`text-primary-foreground`, `ring`, and the sidebar's primary; `text-brand`
is words in the color where it reads on the page (the kit sets
`data-brand-text` on `<html>` when the color and the page's background are
4.5:1 apart), the page's own text where it does not; the palette is
`bg-background`, `bg-muted`, `bg-card`, `text-foreground`,
`text-muted-foreground`, `border`, and `text-success` / `text-warning` /
`text-destructive`; the radius is every `rounded-*`, `2xl` and `3xl` scaled
with it. An app that names a color of its own (`bg-blue-500`) keeps it. A
brand change needs no rebuild; a kit that maps more of the variables
reaches an app the next time it is built. A visitor's page (§17) is not branded: it has no credential to
read the brand with.

### 14.18 A look that streams — an app's page as video frames (`src/browser/look-stream.ts`)

An app shown to people who cannot open it, a call's shared screen (stadeum
`plans/call-canvas.md` §6.2): strut's browser opens the app as a person
opening it sees it, the way `app/look` does, keeps the page open while a
WebSocket is, and sends what the page shows as JPEG frames. Any app the
caller may open; nothing about it is a call's.

```
GET /apps/look/stream?app=<name>[&version=vN][&input=<deep link>]     (a WebSocket)
```

- **As the person.** The upgrade passes the one gate, as any route does: a
  person token (its own actor), the deployment key with `x-strut-actor`
  (the voice service), or an admin's signed-in session. The plain peer key
  is a `403`, and so are a host key and a member's or a visitor's
  session. The page is strut's UI from `https://strut.invalid`, every
  request it makes answered by strut in this process as that person
  (§14.3, `app/look`): the browser holds no credential and has no route to
  strut.
- **The app:** `app` its name (a package's app is `<package>/<folder>`: the
  canvas package's is `stadeum/canvas/canvas`), `version` a published
  version (the live one without it), `input` what a deep link to it carries (`k=v&k2=v2`,
  URL-encoded): the query the kit's `appLink(name, input)` writes, so the
  app opens where that link takes a person.
- **Refused before the upgrade**, as JSON with the status: `401` no
  credential, `403` one that may not (above), `400` no `app`, `404` an app
  or a version that is not there, `503` no browser here that streams one (it
  takes strut's own browser on a Playwright server, `BROWSER_WS_URL`, or a
  local Chrome, and the UI served; never a CDP Chrome or a Browser MCP
  server). A plain `GET` without an upgrade is `426`.

Once open, strut sends and never reads:

| Message | What |
| ------- | ---- |
| binary  | One frame: a JPEG, 1280×720, of the page as it is. A frame comes when the page paints (Chrome's screencast), never more than 5 a second; when a burst paints faster, the last of it is the one sent. The first comes as the stream opens, the app as it drew; a page that does not change sends nothing more until something moves. |
| text    | `{"type":"error","error":"<why>"}`: the stream could not open (the host shows no app, the browser could not be reached, every place is taken) or ended on its own (the page closed or crashed, the browser went away). A close follows at once. |

- **Close:** the client closing the socket closes the page. Strut closes
  with `1011` and the same `<why>` as the reason (cut to 123 bytes) after
  an error message. No clock ends a stream: it has no idle timer and no
  run budget.
- **Places:** an open stream counts against `BROWSER_SESSIONS_MAX` (4) with
  the jobs' kept pages (`browser/keep`). One past it is the error message,
  `… kept pages and streams are open (BROWSER_SESSIONS_MAX)`, then `1011`.
- A frame the socket cannot take (over 4 MB waiting: a client that stopped
  reading) is dropped; the next paint sends another. A client that shows
  the frames as video sends the last one again itself to keep a picture up
  (the voice service does, every second).

```js
const ws = new WebSocket("ws://strut:3000/apps/look/stream?app=stadeum%2Fcanvas%2Fcanvas&input=" + encodeURIComponent("present=job-12"),
  { headers: { authorization: `Bearer ${STRUT_API_KEY}`, "x-strut-actor": person } });
ws.on("message", (data, binary) => (binary ? show(data) : console.error(JSON.parse(String(data)).error)));
```

## 15. Dictation — speech to text, its models and the user's vocabulary

Speech-to-text over sherpa-onnx (`src/audio/`, plans/local-desktop-and-stt.md
§4; the client contract is plans/native-dictation-client.md, the vocabulary
§7a; the design plans/dictation-models.md). 501 on a build without the sherpa
addon.

| Method | Path | Body / reply |
| ------ | ---- | ------------ |
| POST   | `/audio/transcribe[?model=&hotwords=&hotwordsScore=&session=&lingo=]` | a WAV body → `TranscribeResult` below. The model is `?model=`, else the user's speech pick once it is installed (`dictation/use`), else `STRUT_STT_MODEL` (Kroko); `model` names the one used. An offline model (Parakeet) decodes the clip in one pass: one segment |
| GET    | `/audio/stream` | WebSocket: PCM in, partials and finals out (as heard: no vocabulary). Streaming models only — an offline model is refused |
| GET    | `/audio/models` | `{ available, modelDir, models }` — every STT model with `installed` and `default` |
| POST   | `/audio/models/:id/download` | SSE progress of one STT model's download |

```ts
{
  text: string;            // what to type: the transcript with the vocabulary applied
  segments: { text: string; words: SttWord[] }[];  // as heard
  model: string;           // the speech model used
  hotwords: string | null;
  durationMs: number;
  fixer: string | null;    // the fixer model that read it; null: none ran (none picked or installed, too slow, lingo=0)
  heard?: string;          // the transcript as heard, only when `text` differs from it
  changes?: { heard: string; written: string; at: number }[];  // each edit, in text order: `heard` at offset `at` of `heard` became `written` ("" for a removal)
}
```

The vocabulary is memory/lexicon's, read on each call (src/audio/lingo.ts).
With the user's fixer (a small local model, src/audio/fixer.ts), spans that
may be a vocabulary word are found in code and each is kept when the model
scores the sentence likelier with the word; fillers ("um", "uh") and a word
said twice in a row are removed by rule ("that that", "had had" stay); a
phrase the speaker took back ("Tuesday, no, Wednesday") is removed when the
model names it and code finds it right before its cue. The model never
writes text: every edit is a span code found. With no fixer, or when it has
not answered within 1.5 s (a cold model loads meanwhile), only exact learned
mishearings are applied and `fixer` is null. `lingo=0` returns the
transcript as heard; so does a strut whose memory cannot be read (logged
once, never the text). 400 for a body shorter than a WAV header, 501 without
the speech addon.

Everything else is steps (`POST /steps/<type>/run`, §7), the same for any
client:

| Step | Config | Output |
| ---- | ------ | ------ |
| `dictation/models` | `{}` | `{ models: [{ id, kind: "speech" \| "fixer", name, summary, recommended, bytes, description, state: "available" \| "downloading" \| "installed", progress?, downloaded?, selected, active, removable, error? }] }` — `name` / `summary` what a picker shows, `recommended` true for `qwen3-1.7b-q4` only; `progress` 0..1 and `downloaded` (bytes) while downloading; `selected` the user's pick for its kind, `active` what strut uses now (the installed speech pick, else the default speech model; the installed fixer pick — differs from `selected` while a pick downloads); `removable` false for an active model and the default speech model; `error` why the last download failed |
| `dictation/use` | `{ speech?, fixer? }` — `fixer: null` is none | the same list. A pick that is not installed starts downloading in the background (sha256 checked, extracted into the model dir) and is used once installed; until then dictation keeps to what it had. A speech model is refused where sherpa cannot run |
| `dictation/remove-model` | `{ id }` | the same list. Deletes the model's files. Refused for a model not `removable` (active, or the default speech model) and while it downloads; a pick removed before it was installed goes back to the default speech model, or to no fixer |
| `dictation/correction` | `{ typed, edited }` (each ≤ 20,000 characters) | `{ learned: [{ heard, written, undo: string[] }] }` — what the user's edit of dictation's text teaches. Send it once the edit settles. With no fixer `active`, `learned` is always empty: a client need not send edits then |
| `dictation/enable` | `{ ref_id, on: boolean }` | `{ ref_id, on }` — dictation off (`false`) or back on for one entity: off, its mishearings are not applied, its forms not looked for, nothing learned for it (`memory/lexicon`'s `dictation_off`). The entity stays. `ref_id` is the entity changed |
| `dictation/add` | `{ written, heard }` | `{ heard, written, undo }` — the same write as a learn, by hand |
| `dictation/undo` | `{ undo }` | `{ undone }` — takes back a learn; the pair is never learned again. Refused for ids dictation did not write |
| `dictation/remove` | `{ ref_id }` | `{ forgotten }` — a mishearing, or a word of `lingo_type` with all its mishearings |

Speech models: `zipformer-en-kroko` (streaming, the default) and
`parakeet-tdt-en-0.6b-v2` (offline). Fixer models (GGUF Q4_K_M on
node-llama-cpp, Metal on a Mac): `qwen3-1.7b-q4` (1.1 GB, the one to offer
first) and `qwen3-0.6b-q4` (0.4 GB, faster, worse at telling a mishearing
from a changed word). Only a strut that has node-llama-cpp offers them — the desktop
package; a server install does not carry it — and elsewhere
`dictation/models` lists none and `dictation/use { fixer }` is an error.
The picks live in `<dataDir>/audio/dictation.json`;
with none, Kroko and no fixer — a fixer is never downloaded unless picked.
The fixer loads on first use and unloads after five minutes idle.

`dictation/correction` diffs the two texts word by word; each change of at
most four words a side that could sound like what was typed is asked of the
fixer, yes or no, and learned when it says yes. Nothing is learned with no
fixer installed (or one that, once loaded, takes longer than 1.5 s). Each
pair is written with memory/remember (episode `Dictation: corrected “heard”
to “written”.`, kind `note`, created_by `dictation`, on the entity that
writes `written`, else a new word of memory/lexicon's `lingo_type`); `undo`
is what `dictation/undo` takes back — the new entity, else the new fact,
empty when memory already had the pair. Undone pairs, words turned off
for dictation, and a change whose `heard` side is already a vocabulary form
("BTC" → "Bitcoin", "PH" → "P8") are never written, whatever the fixer says. Only the pair is stored. The sentence is in
the run's own events, returned to the caller and kept only as §7 says
(`keep: true`, or claims on the step), so a caller that wants no record of it
never passes `keep`.

### 15.1 Speaking — text to speech (`src/audio/tts.ts`)

The other direction (plans/private-voice.md §3.3): Kokoro v1.0 through the
same sherpa addon, on CPU, in a worker thread of its own, one speech at a
time. 501 on a build without the addon.

| Method | Path | Body / reply |
| ------ | ---- | ------------ |
| GET    | `/audio/speak` | `{ available, modelDir, models }` — each `TtsModel` (`src/audio/models.ts`) with `installed` and `default`; `voices` is its voice table, `defaultVoice` the one a request that names none gets, `sampleRate` its rate |
| POST   | `/audio/speak` | `{ text, voice?, speed?, model? }` → mono 16-bit little-endian PCM, below |

`text` is what to say, not blank, at most 10,000 characters; `voice` a name
from the model's `voices` (`af_heart` by default; `af_`/`am_` American,
`bf_`/`bm_` British English, female/male); `speed` 0.5–2, 1 the voice's own
pace; `model` a `TTS_MODELS` id, `kokoro-en-v1.0` (the one there is).

A 200 is `content-type: audio/pcm`, `x-sample-rate: 24000`, `x-voice: <the
voice used>`, `cache-control: no-store`, and a body of raw samples with no
WAV header — the shape of Tinfoil's streaming TTS — written a sentence at a
time as Kokoro finishes each (sherpa splits where espeak-ng ends a
sentence), so a client plays the first while the rest is generated:

```bash
curl -sN -X POST localhost:3000/audio/speak -H "authorization: Bearer $STRUT_API_KEY" \
  -H 'content-type: application/json' -d '{"text":"Sure. The meeting moved to Thursday."}' \
  | ffplay -f s16le -ar 24000 -ch_layout mono -nodisp -autoexit -
```

400 for a body that is not `{ text: string, voice?: string, speed?: number,
model?: string }`, a blank or too-long text, an unknown voice (the error lists
the known ones) or model, or a speed out of range; 500 when the model fails
before the first sentence. Once the first sentence is sent the status is
too: a later failure ends the body early (logged).

A model not on disk is downloaded on first use (350 MB, sha256-checked, into
`STRUT_MODEL_DIR/tts/<id>`), and the first speech after a start loads it
(0.3–0.7 s); the request waits for both. `installed` says which a request
will meet; one short warm-up request does both ahead of a call. A strut
with a voice service (`STRUT_VOICE_URL`, §15.2) makes that request itself,
and the recognizer's, when it starts listening, in the background: the
first call after a start meets both loaded.

Hanging up stops the speech: nothing more is sent, and Kokoro stops at a
sentence boundary — sherpa hears a stop only when a sentence ends, by which
time it has begun the next, so up to two sentences are generated for nothing
while the next speech waits its turn (1.7 s, measured with long sentences).
A client that sends one sentence per request keeps that to the one in
flight. Measured on four cores of an M4 (Docker, `npm run test:tts`): a
two-sentence reply's first audio in 0.36 s, all 5.5 s of it in 1.2 s.

### 15.2 A voice call — handed to the voice service (`src/voice.ts`)

A person's call to their agent is set up by the voice service running beside
strut (plans/private-voice.md §4.1); strut only says who the call is for. A
group call (stadeum `plans/group-calls.md` §5, §7) adds two routes, forwarded
the same way.

| Method | Path | Body / reply |
| ------ | ---- | ------------ |
| GET    | `/voice/calls` | → the service's `GET /calls`: its status and body, as they came |
| POST   | `/voice/calls` | the body as it came (≤ 16 KB) → the service's `POST /calls`: its status and body, as they came |
| POST   | `/voice/calls/ticket` | the body as it came (≤ 16 KB) → the service's `POST /calls/ticket`: its status and body, as they came |

- **`GET /voice/calls`** says whether the box can be asked into a group call:
  the service answers `{ group, livekit }`, `group` true once its streaming
  speech model answers, `livekit` the LiveKit URL it joins. Peel offers the
  box in a group call only when `group` is true and `livekit` is the call's
  server.
- **`POST /voice/calls`** with `{ mode: "group", room, key, record? }` asks
  the box into a group call (the body goes through as it came, so `mode`
  needs nothing of strut); without `mode`, a 1:1 call, as before.
- **`POST /voice/calls/ticket { room, name }`**: a person's own join ticket
  for a group call the box is in. The service mints a LiveKit token under a
  `box_<32 hex>` identity and records it against the person for that call,
  so what they ask Jamie there runs as them.

The caller is a **person token** (the call runs as its actor, whatever
`x-strut-actor` says) or the deployment key with `x-strut-actor` (a test,
the deployment itself). strut sends the request to the service's path (a
POST's body unchanged, with `content-type: application/json`; a GET with
none) with `x-strut-actor: <the person>` and `authorization: Bearer
<STRUT_VOICE_TOKEN>`, the secret the two share (`createStrut({ voice: { url,
token } })` wins over the env, `false` turns it off), and answers what the
service answers (`cache-control: no-store`) — a `402` from it stays a `402`.

```bash
curl -s -X POST localhost:3000/voice/calls -H "authorization: Bearer $PERSON_TOKEN" \
  -H 'content-type: application/json' -d '{}'
# → 200 { "url": "ws://127.0.0.1:7880", "room": "sphinx.call.voice.<32 hex>", "token": "<LiveKit JWT>", … }
curl -s localhost:3000/voice/calls -H "authorization: Bearer $PERSON_TOKEN"
# → 200 { "group": true, "livekit": "wss://livekit.example" }
curl -s -X POST localhost:3000/voice/calls/ticket -H "authorization: Bearer $PERSON_TOKEN" \
  -H 'content-type: application/json' -d '{"room":"sphinx.call.<name>","name":"Tom"}'
# → the service's answer: the person's LiveKit token for that room, under a box_<32 hex> identity
```

401 with no credential strut can verify; 403 for the plain peer key (a GET
included, which the gate lets a peer make), or the deployment key with no
`x-strut-actor` (a call always runs as a person); 413 for a body over 16 KB;
503 with no voice service configured, or one that does not answer within
15 s. A route, not a workflow: the body and the
answer hold the call's key and room tokens, so nothing of either is logged,
kept or recorded as a run.

## 16. Packages — sharing workflows, steps, apps, Concepts and graph types (`plans/marketplace.md` §1–§5)

A PACKAGE is a directory: `strut.yaml` (`package: publisher/name`,
`version`, `description?`, `license?` — an SPDX expression, never
enforced — `requires?`, `job?: { tools, approve? }` — the steps the `job`
workflow's agent may call, and the ones among them that ask first: the
package's own by their names inside it (or globs over them, which reach its
own steps alone), and strut's own by their type, one by one (`git/push`: a
name the package does not ship), each one strut lets a package grant — its
own core or lib step, not sealed, its config naming no secret, declaring
its `effect` — else the install is `400 bad_package: strut.yaml: job.tools:
<why>`; a glob that matches none of its steps, a helper or another
package's step refuses the package, `plans/followed-repos.md` §3, stadeum
`plans/software.md` §5 item 16, `provides?: {
secrets?, git?: [{ host, secret, repositories?, pull_request?, pull_request_status?, merge_pull_request? }], human?: { ask, settled, cancel?, declare? }, worker?: [<step>] }` — the secrets its steps manage, "Secrets a package
provides" below, the hosts a token it holds serves, "Git credentials
by host" below, its steps that answer the `human` step, "A package
answers the human step" below, and its worker steps, "A package's worker
steps" below; `requires.git: true` — its steps read the run's token for a
repository's host themselves, the same section; `requires.pay: true` — its
steps record what people earn here, "A package records pay" below; `requires.invites: true` — its
steps invite people to its own pages, "A package invites people" below; `requires.sphinx: true` — its steps send as
Support on its own Workers app's calls and runs, "Support" (§22) — `schedules?: [{ workflow, name?, trigger, input? }]` — workflows of
the package strut runs on its own, "Schedules a package ships" below;
`maxRunCostUsd?: { <workflow>: <dollars> }` — the most one run of a
workflow of the package may spend, "A run cap a package ships" below;
`on?: [{ created|updated|deleted: <Type>, workflow }]` — workflows of the
package strut runs when a node of a type is written, "Workflows on graph
writes" below;
`private?: { domains: [<domain>] }` — graph domains the package keeps to
itself, "Graph domains a package keeps to itself" below;
`calls?: { kind, app }` — what a group call on the box records onto:
`kind`, the scribe's job kind, the name of a Concept page the package
ships, and `app`, the app Jamie's screen shows, one of its apps by its
folder; a kind or an app it does not ship is `400 bad_package: strut.yaml:
calls.kind|calls.app: <why>`, and `GET /packages` lists it with the app by
its full name (stadeum `plans/call-canvas.md` §8);
`bundle?: [<git+ ref>, …]` — a BUNDLE, which lists other packages and holds
nothing of its own, "Bundles" below) and
the folders `workflows/`,
`steps/`, `concepts/` and `apps/`, each file an item named under the
package's prefix (`steps/create-issue.ts` is the step
`acme/linear/create-issue`, `workflows/sync.yaml` the workflow
`acme/linear/sync`, the folder `apps/issues/` the app
`acme/linear/issues`), and `graph/`, one `<Type>.yaml` per graph type,
named by its type (`src/packages/graph-types.ts`). It is pinned by its DIGEST, `sha256:<hex>` over every
file in it (`readPackage`, `src/packages/format.ts`). A strut keeps every
package it resolved under `<dataDir>/packages/`, one directory per digest,
and serves any of them by digest — whether it built the package or
installed it, it can be a mirror. `file:`, `pk:` and `git+` refs resolve
("Installing from a repository" below).

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/packages` | What is installed: `{ packages: InstalledPackage[] }` (`src/packages/installed.ts`), a fold over the workspace, never a store. `graphTypes`: the types its release declares (`graph/*.yaml`), absent for a release from before they were recorded. Each with `git: true` and `pay: true` when its `strut.yaml` requires them ("Git credentials by host", "A package records pay" below), and `missing: { secrets, binaries?, runtimes?, images?, types? }`: `types` the task types its apps declare that are not turned on here ("An app's task types" below), present when they declare any. Each says its `home` (`PackageHome`): where its newest version is kept and where a change to it goes — `{ here: true }` (this box's own catalog: Commit… releases it here), `{ repository }` (opened here, or followed from a branch; `host/owner/name`), `{ peer }` (a team's, followed from that peer's `main`) or `{ publisher, url? }` (installed by a person, or followed from a catalog at an address). A TEAM's package (one a subscription follows from a peer's `main`) also carries `team: { peer, subscription }`, and it and one kept here `changes: PackageChange[]` (`src/packages/pushes.ts`): `{ kind, name, change: "edited" \| "new" \| "set-aside", locked?, replaces?, version?, at? }`, what is edited, made, set aside and locked here ("Pushing from your own strut" below) |
| POST   | `/packages/build` | `BuildRequest` → 201 `{ package, version, digest, files, requires, warnings, leftToInstaller, suggested }` (`src/packages/build.ts`): a package built from this workspace into the cache. With `dryRun: true`, 200 and the same answer with nothing kept: the package page's preview of what comes along. Both pack the package as the archive route would and read it back as a fetching strut does: one past what a strut fetches (10,000 files, 256 MB unpacked, 64 MB as `.tar.gz`) is 400 `package_unarchivable: …`, and nothing is kept. A person's act like install: full scope, one at a time with install and uninstall |
| POST   | `/packages/export` | A `BuildRequest` (`version` optional, default `export-<date>`). Runs the build DETACHED (a big app's build outlasts one request): 202 `{ export: { id: "exp_…", status: "running", package, version } }`. Poll `GET /packages/export/:id` → `{ export: { id, status: running\|done\|failed, package, version, digest?, warnings?, error? } }` (404 once forgotten: the last 20 are kept, in memory); the file is `GET /packages/:publisher/:name/archive?digest=<digest>&format=zip`. No release, channel or publisher key. 400 for a malformed request; a build's refusal is the record's `error`. Full scope, one at a time with the other package writes |
| POST   | `/packages/import` | Body: an exported `.zip` (`application/zip`). 200 a PREVIEW `{ package, version, digest, description, items: [{ kind, name }], requires }`, nothing installed; with `?install=true`, 202 `{ install }` — the ordinary install of the same file (`file:` of the cached package) in the background, followed at `GET /packages/installs/:id`. 400 `bad_package: …` for a file that is no zip, a path out of the directory, or no package in it; the install's own refusals as `POST /packages/install`. Full scope |
| POST   | `/packages/install` | `{ ref, digest?, url?, index?, wait? }` → 201 `InstallResult` (`src/packages/install.ts`), or with `wait: false` 202 `{ install: InstallState }` at once, the install going on behind it — follow it at `GET /packages/installs/:id` ("An install as it goes" below); a body that is not one is still 400 before anything starts. `ref` is `file:/path/to/package`, `pk:<key>/<publisher>/<name>[@sha256:<hex>]` with `url`, where the publisher's catalog is served (a strut's `…/packages/catalog?public=1`, or the file it uploaded) — see "Installing by key" below — `git+https://host/org/repo[@<branch\|tag\|commit>][#<folder>]`, a git repository read with the token for its host ("Git credentials by host" below; a `tokenSecret` is 400, `tokenSecret is gone: …`) — see "Installing from a repository" below — or a bare NAME, `publisher/name`, looked up in the indexes this strut follows (the first whose card lists the publisher, or the one `index` names) and installed as `pk:` with the row's key and catalog URLs, tried in order. A name with `url` is 400; 404 `package_not_listed` when no index lists the publisher, `package_index_unknown` for an `index` not followed; 502 `package_index_unreachable` when no index card could be read; 400 when this strut follows none. A person's act: behind the key at full scope (a peer is 403), one at a time |
| GET    | `/packages/installs` | `{ installs: InstallState[] }` (`src/packages/progress.ts`): every install as it goes, whichever door started it — this route with or without `wait`, a `package/install` proposal's apply, the boot list (`STRUT_PACKAGES`), a subscription — newest first, and the last 20 that ended within the hour. In memory: a restart forgets them |
| GET    | `/packages/installs/:id` | One `InstallState`; 404 for an id this process does not hold |
| DELETE | `/packages/:publisher/:name` | Uninstall → `{ ok: true, package, removed, kept }` (`UninstallResult`) |
| GET    | `/packages/:publisher/:name/archive?digest=sha256:<hex>[&format=tar]` | With `format=tar`, the package's PLAIN TAR (`content-type: application/x-tar`, `ETag: "<digest>.tar"`): the uncompressed tar of its files in one pinned layout (`packTar`, `src/packages/archive.ts`), the same bytes on every strut that holds the package and what its torrent hashes (`plans/marketplace.md` §13); a strut fetches this form. With no `format`, the package at that digest as a `.tar.gz` of its files, for a strut from before the plain tar — ustar, a path past what its header holds in a POSIX PAX extended header, which a strut from before 2026-11-09 cannot read (`content-type: application/gzip`, `ETag: "<digest>"`, `cache-control: private, max-age=31536000, immutable`; `If-None-Match` → 304). 400 without a well-formed `digest`; 404 when this strut holds no package `publisher/name` at that digest. Behind the key like every route; with `?t=` a subscriber's read of a digest the fleet catalog names; with `?public=1` anyone's read of a digest the PUBLIC catalog names (404 for any other, whatever the gate's mode) |
| GET    | `/packages/:publisher/:name/items?digest=sha256:<hex>` | `{ package, version, digest, items: [{ kind: "workflow" \| "step" \| "app" \| "concept" \| "type", name, alone? }] }`: what the package at that digest holds, each by its name INSIDE the package (`summarize` for `acme/tools/summarize`; a Concept by its page name, a graph type by its type), helpers left out — what the package page ticks from a release (`plans/packages-ux.md` §3). `alone: true` on a Concept page that has pages under it in this graph none of which the release holds: it went alone (`conceptsAlone`), and the page picks it alone again. 400 without a well-formed `digest`; 404 when this strut's cache holds no package `publisher/name` at that digest |
| GET    | `/publisher` | This strut's publisher → `{ key, name?, host: "self", createdAt, public?, publicChannels, membersPush? }` (`src/packages/publisher.ts`); 404 before a key is minted. `key` is the FLEET key, what a subscribing strut follows; `public` the PUBLIC key, once a channel was made public — the only key the world sees; `publicChannels` the channels in the public catalog ("One publisher, two keys" below). `name` is the publisher's prefix segment (`stakwork` in `stakwork/tools`), when set. `membersPush` what a member's push does here ("Pushes" below), absent for `off`. Any credential may read it (a subscriber's, hive's) |
| POST   | `/publisher` | Mint the key → 201 `PublisherInfo`, or 200 with the one already here. 409 `publisher_unsafe_key` on a file store with `STRUT_SECRET_KEY` unset |
| PUT    | `/publisher` | `{ name?, membersPush? }`, at least one → `PublisherInfo`. `membersPush` is `off` (the default), `review` or `on`: what a member's push does here ("Pushes" below). `name`: the publisher's NAME, `[a-z][a-z0-9-]*` — the first segment of every package published here (`plans/packages-ux.md`). The web UI composes package names from it, so nobody types the prefix. Mints the key first when there is none (409 `publisher_unsafe_key` as above); 400 `publisher_name` for a name that is not one |
| POST   | `/packages/publish` | `BuildRequest` + `channel?` + `public?` (with a channel: mark it public first) → 201 `{ package, version, digest, files, requires, warnings, channel?, catalog: { key, seq, digest } }`: build, then the release added to the catalog (and the channel moved to it). Mints the key on first use. Any `package` name is published here (`plans/package-homes.md` Decided 36); with a publisher `name` set, one whose first segment is another never goes on a public channel (409 `catalog_name_not_held`). Full scope, one at a time |
| GET    | `/packages/catalog[?digest=sha256:<hex>]` | The FLEET catalog CARD as served (`application/json`, its RFC 8785 bytes; `ETag: "<catalog digest>"`, `If-None-Match` → 304): the current one (`cache-control: private, no-cache`), or an earlier one by digest (immutable). 404 before the first publish |
| GET    | `/packages/catalog?public=1[&digest=]` | The PUBLIC catalog the same way, sealed by the public key: the public channels and every release one holds or has held — EMPTY (`packages: {}`) on a server whose public key was minted by a listing ask with nothing public yet (`plans/public-view-listing.md` §1). Open to anyone — no credential; 404 before there is a public key (or for a fleet catalog's digest) |
| PUT    | `/packages/channels/:channel` | `{ package, digest, public? }` → `{ channel, package, digest, public, catalog }`: the channel moved to a release the catalog lists — a rollback is moving it back — or, with `digest: null`, the package taken out of it. `public: true` marks the channel public first (**Make public** is this on the channel `public`); `false` on a public channel is 409 `catalog_channel_public` — what was published stays published. Moving `stable` (a Release, a roll back) moves `public` to the same release for a package `public` already holds: the store shows what is Released (`plans/package-homes.md` Decided 28); taking a package out of `stable` leaves `public` as it is. 409 `catalog_name_not_held` when a release of a package under another name than the publisher's would go on a public channel (Decided 36). 409 `catalog_private_requirement` when the release goes public, that way too, but requires a package no public channel holds; nothing moves. 404 `catalog_no_release`; 400 `catalog_channel` for a name that is not `[a-z0-9][a-z0-9._-]*` |
| GET    | `/publisher/listings` | `{ listings: ListingLine[] }` (`src/packages/publisher-listings.ts`; `plans/index-listing.md` §1): one line per index this strut FOLLOWS — `{ index, label?, indexKey, requests?, listed, row?, heldBy?, live?, cardError?, asked? }`: `listed` is this strut's publisher name on that index's signed card with its PUBLIC key, read now; `heldBy` another key holding the name there; `live` the card's live row under the name (`{ url, description? }`: the store shows this server's public view); `requests` where an ask goes (absent when the card is a file no index strut serves); `asked` the last answer, kept in `<dataDir>/packages/listings.json` (`{ status: listed \| pending \| removed \| refused \| error, reason?, base?, description?, url?, live?, at }`) |
| POST   | `/publisher/listings` | `{ index, base, description?, url?, live?, repos? }` → the index's answer + `record` (`repos`: the packages this publisher keeps in git, name → `git+https://…` branch ref — the whole list, `{}` drops it, absent keeps the row's; a server with nothing public lists by them alone, the ask minting the public key and an empty public catalog as with `live: true`; the index reads each repository as anyone would before it lists, `422 listing_repo_invalid` naming one it cannot read or that holds another package, and from a stranger reads only https repositories at public names): ask a followed index to LIST this strut's name, or change its row. Sealed by the PUBLIC key under `strut-listing\n` with the publisher's name as `prefix`, POSTed to the index strut beside the followed card (`…/index/catalog` → `…/index/requests`); the index key comes from the followed record. `base` is where this server is reached — an origin and at most one path segment (`https://<swarm>:3355/lab`); `live` also lists its public view (a live row at the base), `false` drops it. A server with NO package public (`plans/public-view-listing.md`) asks with `live: true`: the ask mints the public key when there is none and seals an EMPTY public catalog with it, which `GET /packages/catalog?public=1` then serves — the index's proof that this base holds the key — and the index lists the name for the public view alone. 200 `{ status: "listed" }`, 202 `{ status: "pending", reason }` (waiting for the index's operator); the index's 4xx passed on with its `error`, 502 when it cannot be reached. 409 `listing_nothing_public` (no package under the name is public and `live` is not `true`: nothing is minted), `publisher_no_name`, `publisher_unsafe_key` (a file store with `STRUT_SECRET_KEY` unset mints no key), `listing_no_route`; 400 `listing_invalid`; 404 `package_index_unknown`. Full scope. After every change to the public catalog, and every save of the public view (`PUT /public-view`, a served box's deploy), this strut also POSTs `{ key }` to `…/index/ping` on every index it asked and has not taken itself off |
| DELETE | `/publisher/listings/:index` | Take this strut's row — or its waiting request — off that index (a request with `remove: true`) → `{ status: "removed" }`; the index's 404 `listing_not_listed` passed on |
| POST   | `/publisher/tokens` | `{ subscriber, days? }` → 201 `{ key, subscriber, token, exp }`: a READ TOKEN for a strut that subscribes to this one's catalog (default 60 days, at most 366). Full scope; the key is minted first when there is none |
| GET    | `/packages/subscriptions` | `{ subscriptions: SubscriptionInfo[] }` (`src/packages/subscriptions.ts`): what this strut follows, what it accepted and applied, the secrets a package of it waits for (`waiting`), the packages another subscription holds (`held`, "One package, one subscription" below), and each package it installed with the items edited here (`diverged`). A bundle's has `parts`, each a `SubscriptionInfo` of its own ("Bundles" below); its parts are never listed beside it. Never a token: a catalog's at a `url` shows `token: boolean`, one through a peer `peer` alone, a `git+` one's the NAME of the secret that serves its host (`tokenSecret`; absent when none does, "Git credentials by host" below) |
| PUT    | `/packages/subscriptions/:id` | `{ key, url, channel?, package?, token? }` (a publisher's catalog), `{ peer, channel?, package?, key? }` (the same through a peer, "Through a peer" below) , `{ ref }` (a git branch, below) or `{ here: true, package }` (this box's own catalog, the package on its latest: the box runs it by the team's rules — an admin's yes to run here a package sent from elsewhere; a Commit… here makes it for one made here) → the `SubscriptionInfo`; the first read starts at once, its outcome on the `GET`. A changed `key` or `ref` starts the state over. The request's actor, when it has one, is the subscription's PERSON (`actor` on the record; "Whose a subscription is", below); a later `PUT` records its own. The operator's act: full scope (a peer is 403). 400 `subscription_invalid`: two shapes at once, a `peer` beside a `url` or `token`, a `package` that is not `publisher/name`, a `key` the peer does not hold, a `ref` that is not `git+…`, one naming a full commit sha, any `tokenSecret` (gone: a branch is read with the token for its host), an `actor` in the body. Through a peer: 404 `peer_unknown` when no token reaches it for this person, 502 `subscription_unreachable` / `subscription_refused` when its `GET /publisher` fails |
| POST   | `/packages/subscriptions/:id/sync` | → 200 `SyncOutcome` `{ id, status: "applied" \| "current" \| "waiting" \| "held" \| "error", seq?, from?, to?, error?, waiting?, held?, result?, parts? }`: one sync now, answered when it is done — `waiting` (`{ secrets }`) when a package lacks a required secret and is not installed (the secrets gate, below), `held` (`[{ package, by }]`) when another subscription holds a package and it is left to it, `seq` a catalog's, `from`/`to` a `git+` ref's commits (the one applied before, the one the branch is at; `to` absent when the read failed), `result` the `InstallResult` when something went in, `parts` a bundle's: each part's outcome, the status then the most pressing of the bundle's and its parts' (`error`, `waiting`, `held`, `applied`, `current`). How a host moves a `git+` subscription in its own window. Full scope: a peer is 403 (it may send only the ping below). 404 when there is none |
| DELETE | `/packages/subscriptions/:id[?uninstall=1]` | Stop following → `{ ok, removed, uninstalled }`, after a sync under way ends; a bundle's parts stop with it. With `uninstall=1` every package it brought (a bundle's: every part's) goes through the distro's door (forks kept); without, they stay as they are, followed by nothing. 404 when there is none |
| GET    | `/packages/indexes` | `{ indexes: IndexSubscriptionInfo[] }` (`src/packages/indexes.ts`): the indexes this strut FOLLOWS, each `{ id, key, urls, label?, read?: { seq, digest, at, url, publishers }, error? }` — the last read of its card in this process |
| PUT    | `/packages/indexes/:id` | `{ key, urls, label? }` → the `IndexSubscriptionInfo`, its card read at once (a wrong key or URL shows as `error`). `key` is the index key; `urls` where its card is served (an index strut's `…/index/catalog`). Kept in `<dataDir>/packages/indexes.json`; `STRUT_PACKAGE_INDEXES` and `createStrut({ packageIndexes })` put entries on file at boot. Full scope; 400 `package_index_invalid` |
| DELETE | `/packages/indexes/:id` | Stop following → `{ ok, id }`; 404 when there is none |
| GET    | `/packages/search?q=&limit=&peers=0` | `PackageSearch`: `{ packages: [IndexHit & { index }], peers: [{ peer, package, version, digest, description? }], errors: [{ index? \| peer?, error }] }` — each followed index strut's `GET /index/packages` (unsigned: install a hit by its NAME, which goes through the index's signed card) and, unless `peers=0`, what each peer KEEPS: its `GET /packages/catalog`'s `main` (its latest), matched against `q` by name and description, read as the request's person reaches the peer (their own link, else the box's). A peer that published nothing gives no hit and no error. A peer asking gets the indexes alone. `limit` 50 (≤ 500) |
| —      | `package/install` (step) | The agent's INSTALL door (`src/steps/lib/package/install.ts`, over `ctx.services.packages.install`; the READS — `package/search`, `package/get`, `package/concepts` — are the steps table below). `package/install { package, index?, digest?, url? }` — a name through the followed indexes, or a `pk:` ref with its `url` — runs ONLY as a proposal a person accepted (plans/marketplace.md §8, ruled 2026-10-29) — and only an ADMIN accepts it (`approver: "admin"`, §12): a member's or a person token's accept is `403 admin_required:`, and a turn whose person is known not to be an admin proposes nothing. The seeds that grant it (`orchestrator`, `builder`, `job`) list it in `approve:`, so the agent's call records a proposal and returns `{ proposal, status: "pending" }`; its card's `summary` is the step's `describe` at proposal time — the index's reading of the package: publisher and key, which index lists it, digest, license, what it brings, what it can spend or act on, the secrets it needs — or that no followed index lists it; `POST /proposals/:id/decide { action: "accept" }` then installs as `POST /packages/install` would, with the decider as actor, and the result reaches the session on its next turn. The door behind the step (`services.packages.install`) checks the ACCEPTED record on disk for that very ref, so no step reaches it any other way; a direct call, a DAG step or `meta/run-step` is refused |
| GET    | `/packages/releases` | `{ releases: PushRecord[] }` (`src/packages/pushes.ts`): every push this box took, waiting ones first, then newest first — `{ package, version, digest, base?, actor?, message?, at, state: "main" \| "waiting" \| "merged" \| "declined", by?, decidedAt? }` — `message`, a Commit… here's ("Pushes" below) |
| POST   | `/packages/releases[?base=<digest>]` | The body a package's plain tar, and `x-strut-message` (optional, URI-encoded, ≤ 4000 characters) the Commit…'s message, kept on the record (`PushRecord.message`, never the catalog) → 201 `{ package, version, digest, state: "main", catalog }` onto `main`, or 202 `{ …, state: "waiting", waiting: true }` held for review. A person token (`peer:person`) as the publisher's `membersPush` says (403 `release_push_off` while `off`); full scope always onto `main`; any other credential 403. 409 `release_behind` (with `current`, what `main` holds of it, or `null`) when `main` does not hold `base`, `release_present`, `release_requirement`; 400 `release_refused` (a bundle), `release_invalid`, `bad_package`; 413 past the unpacked size limit |
| GET    | `/packages/releases/:digest/diff` | What a push changed since the release it was built on, as a repo's diff is shown: `{ package, version, digest, base?, files: [{ path, status }], stat, patch, truncated? }`. 404 `release_unknown`; 409 `release_missing` when the cache lost either tree |
| POST   | `/packages/releases/:digest/merge` | A waiting push onto `main`, behind the same check as a push → the `PushRecord` (`state: "merged"`, `by`) and `catalog`. Full scope alone. 409 `release_behind` (with `current`), `release_not_waiting` |
| POST   | `/packages/releases/:digest/decline` | A waiting push left on no channel, its release yanked `declined` → the `PushRecord` and `catalog`. Full scope alone. 409 `release_not_waiting` |
| POST   | `/packages/push` | `{ peer, package, version?, replace?, …picks }` (the picks as `POST /packages/build` takes them) → 201 `{ package, version, digest, state: "main", base?, caughtUp?, subscription, sync }`, or 202 `{ …, state: "waiting" }`: this strut, the person's own, taking the team's latest first, then building the package as its workspace has it and pushing it to the peer's `POST /packages/releases` with the request's person's token for it ("Pushing from your own strut" below). Full scope. 409 `release_present` (nothing changed), `release_conflict` (taking the team's latest set an edit here aside, or a locked edit the team changed is not named in `replace`; `current`), `release_behind` (the peer holds the package and nothing here follows it); 400 `release_refused` (opened as a repo, followed from elsewhere or on another channel), `release_invalid` (a version strut cannot count on from); 404 `peer_unknown`; 502 `release_unreachable` (the peer, or taking its latest first); a refusal of the peer's with the peer's status |
| GET    | `/packages/:publisher/:name/commit` | What a host's **Commit…** would do for a package whose home is a strut server (`plans/package-homes.md` §2.2, §2.5, Decided 22): kept here → `{ package, home: { here: true }, version?, base?, changes, message? }`, a release onto this box's latest, its `version` counted on from `base`; the team's (followed from a peer's `main`) → `{ package, home: { peer }, base?, changes, reachable, membersPush?, message? }`, what goes to that peer and what it does with it (`membersPush` as the peer answers it; `reachable: false` when it did not), read as the request's person reaches the peer. `changes` is `PackageChange[]` (`replaces: true` on a locked edit the team changed since); `message` the one `package/commit-message` saved. 409 `package_commit_repository` for a package opened from a repository (its Commit… is `POST /packages/repos/:publisher/:name/commit`), 409 `package_commit_no_home` for one nothing here keeps or follows |
| POST   | `/packages/:publisher/:name/commit` | **Commit…**, an admin's (full scope; anyone else 403 — a member's goes through `package/commit`): `{ message, replace? }` → 201 the push's `SendOutcome` (`{ package, version, digest, state: "main", base?, … }`), or 202 `{ …, state: "waiting" }` held for review on the peer. Kept here: released onto this box's latest, with `message` on its record (`GET /packages/releases`), straight on whatever "Members can push" says. The team's: sent to the peer it is followed from, as `POST /packages/push` sends it — over the person's own link when they have one, else the box's — with `to: <peer>` in the answer; `replace` names the locked edits to send over the team's change (`release_conflict` 409 without it). The saved message is spent. Refusals as `POST /packages/push` and the read above; 400 for no `message` |
| PUT    | `/packages/:publisher/:name/lock` | `{ name, kind?, locked? }` (`locked: false` unlocks; `kind` when two edited items share the name) → `{ package, subscription, peer, items: PackageChange[] }`: an edit of a team's package that stays active when a release changes the item. Full scope; nothing leaves this strut. 409 `lock_refused` (not a team's package here, or the item is not an edit: as the team has it, made here, or set aside) |
| —      | `package/push`, `package/lock`, `package/release`, `package/merge` (steps) | The agent's doors for the team's packages (`src/steps/lib/package/push.ts`, `lock.ts`, `release.ts`, `merge.ts`, over `ctx.services.packages.push` / `.lock` / `.release` / `.merge`): `{ peer, package, version? }` pushes from this strut as `POST /packages/push`, `{ package, digest? }` points `stable` at a release (none: what `main` holds; an earlier one rolls back) and, for a package on the store, `public` with it (its card says so in a `Store` field; the answer carries `store: true`), `{ digest }` merges a waiting push. Each of those three runs ONLY as a proposal an ADMIN accepted, like `package/install`; the push's card names, in a field of its own, the locked edits it sends over the team's change, and the door sends only those. `{ package, name, kind?, locked? }` locks an edit as the route does, with no ask. The orchestrator grants `package/lock`, `package/release` and `package/merge`, the last two in `approve:`; a change to the team's package goes back with `package/commit` (the next row) |
| —      | `package/follow`, `package/commit` on the team's package (steps) | `{ from, package? }` (`src/steps/lib/package/follow.ts`, over `ctx.services.packages.follow`): follows a package a linked strut keeps (`from` a peer id, `package` named: `{ peer, package, channel: "main" }`) or a repository's branch (`from` its link: `{ ref }`), writes that subscription and reads it once → `{ package?, from, subscription, status, version?, error?, waiting?, held? }`. ONLY as a proposal an ADMIN accepted, like `package/install`. `package/commit { package, message }` on a package followed from a peer's `main` sends it there as `POST /packages/push` does, its message in `x-strut-message` → the push's answer and `to` (the peer); its `approver` is the person's own when they hold their own link to that peer (`packages.ownLink`), an admin's otherwise, and the door refuses a person's own yes once they have no link of their own. The orchestrator grants both and lists them in `approve:` |
| —      | `package/commit` (step) | The agent's COMMIT door for a package opened here as a git repository (`src/steps/lib/package/commit.ts`, over `ctx.services.packages.commit`): `{ package, message, branch?, pr? }`, run ONLY as a proposal an ADMIN accepted, like `package/install` — the card says where it pushes and which items changed here; the accept commits and pushes as `POST /packages/repos/:publisher/:name/commit` would ("Working on a repository" below). The same seeds grant it and list it in `approve:` |
| POST   | `/packages/subscriptions/sync` | `{ key? }` → 202: read the catalogs now — of the subscriptions to `key`, or all; with the index role on, the index rows whose key it is are read too. What a publisher pings: a PEER may send it, since it carries nothing. It never reads a `git+` subscription: no publisher pings one |
| GET    | `/index` | **Index role only** (`STRUT_INDEX=1`, `createStrut({ index })`; `src/packages/index.ts`). `IndexInfo`: `{ key, createdAt, urls, publishers: { "<prefix>": { key, urls, description?, url? } }, crawled: [{ prefix, key, accepted?: { seq, digest, at, url }, checkedAt?, error?, packages? }], kept: { limit, used: { "<key>": bytes } } }` — the rows as the card has them, each listed publisher's catalog as last read, and the kept store's space: each key that holds a kept row, its tars' bytes on disk, against the space a key may use. Any credential; 404 before the first row |
| PUT    | `/index/:prefix` | `{ key, urls, description?, url?, repos? }` → `IndexInfo`: list a publisher — its PUBLIC key and where its public catalog is served (`urls`, tried in order) — the index key minted first when there is none, the card re-sealed, that publisher read now. `repos`: the packages it keeps in GIT, `{ "<prefix>/<name>": "git+<repo>[@<branch>][#<folder>]" }` (at most 50, each a branch, any repository git reads — the operator's row); sealed on the row, and each branch read at every crawl, anonymously, into the package's page (`source`, `commit`, below); `urls` may then be empty. A box installs such a name from its repository (`POST /packages/install` with a bare name). `IndexInfo.crawled[].repos` is `{ listed, read }`. Full scope. 400 `index_row_invalid`; 409 `publisher_unsafe_key` on a file store with `STRUT_SECRET_KEY` unset |
| DELETE | `/index/:prefix` | Drop the row and re-seal → `{ ok, prefix }`; its crawl state goes. 404 when there is none. A KEPT row that was its key's last takes its publisher down (`reason: "delisted"`, below): its kept files are refused at once and deleted after `STRUT_INDEX_TAKEDOWN_DAYS`, and the key stays taken down, listed again or not, until restored |
| PUT    | `/index/live/:prefix` | `{ url, description? }` → `IndexInfo`: a LIVE row (`plans/public-surface.md` §8) — where a publisher server's public view is served (`<url>/public`, §17), no key, no catalog — sealed into the card's `live` map beside `publishers` (a reader that knows only `publishers` reads the card as before), and read now: `<url>/public` and `<url>/public/concepts`, kept until the next read (a failed read keeps the one before and says why, `liveCrawled[].error`). Read again with every crawl. Full scope. 400 `index_row_invalid` (a `url` with a query, or anything but `url` and `description`) |
| DELETE | `/index/live/:prefix` | Drop the live row and re-seal → `{ ok, prefix }`. 404 when there is none |
| GET    | `/index/live?q=` | `{ items: [{ publisher, url, kind: app \| workflow \| step \| concept, name, title?, description?, icon?, version?, runs?, pages?, run?, definition? }] }` — what the live rows' public views show, as last read; `icon` an app's lucide name (`[a-z0-9-]`, else left out), drawn by `GET /index/icons/:name`; the item itself is read from `<url>/public/…` (the store does, in the visitor's browser). `run` (`plans/paid-runs.md` §10): anyone may run it there — `{ base, markup, capUsd, reserve, results, recent? }` as the view's `runnable` listed it (§17.2), each field checked as a stranger's and left out when it is not one the index can show; never its input (read from the publisher). A runnable item whose definition is not public is an item of its own with `definition: false`. **Open to anyone** |
| POST   | `/index/crawl` | `{ crawled: CrawlState[] }`: read every listed publisher's catalog now. Full scope |
| POST   | `/index/requests` | **Index role only.** A publisher's LISTING REQUEST (`plans/index-listing.md`; `src/packages/listing.ts`, `src/packages/index-requests.ts`): the RFC 8785 bytes of `{ v: 1, index, prefix, key, base?, description?, url?, remove?, live?, repos?, keep?, seq, sig }`, sealed by `key` (the publisher's PUBLIC key) under `strut-listing\n` (`listing.test.ts` holds a test vector). Checked cheapest first, nothing fetched until the first five pass: one byte form, ≤ 8 KB, its shape (`base` https on a public name — no IP literal, no local name — an origin and at most one path segment, no query) — `index` this index's key — `seq` (microseconds) within 10 minutes of the index's clock and greater than the last from `key` — the seal — `prefix` not reserved (`strut`, `stakwork`, `sphinx`, `hive`, `stadeum`, `peel`, `jamie`, `index`, `official`, `admin`, + `STRUT_INDEX_RESERVED`) nor refused for this key in the last 30 days (a refusal is of what waited: it never stops a `remove`, nor the row's own key changing its row on the same host) — then `<base>/packages/catalog?public=1` (the ONE URL the index reads: a redirect is refused, never followed, and the body is read no further than 4 MB) is a catalog sealed by `key` — the proof the base holds the key, empty or not — and the name is USED: the catalog lists a package under `prefix/`, or (`plans/public-view-listing.md` §2) the request says `live: true` and `<base>/public` (that URL alone, no redirect, 4 MB, 15 s; read only once the key is proven) shows an app, a workflow, a step, a Concept root or an item anyone may run — node types alone do not count; `live: false` on a name with no package is refused, saying to `remove` it instead. Then: the row's own key on the same host, or a NEW name from a host in `STRUT_INDEX_AUTO_HOSTS` (`*`, `host[:port]`, `*.domain[:port]`) from a key and a host that hold no row → 200 `{ status: "listed", prefix, row, live? }`, the publisher read at once; `remove` by the row's key → 200 `{ status: "removed" }`; anything else → 202 `{ status: "pending", id, prefix, reason }`, `reason` one of `host`, `second name`, `same host`, `move` (the row's key, another host), `takeover` (another key holds the name), `live row` (the name is a live row the operator listed with no key — unless the request's base IS that live row's URL and the key holds no other row: the server the operator listed is the one asking, and it CLAIMS the row at once, 200, logged `claimed`). One request waits per (name, key); 200 at most, 3 per host; 30 days. `live: true` also writes a live row at the base, `false` removes it, absent leaves one alone. A KEPT listing (`keep: true`, `plans/store-keeps-the-file.md`; `src/packages/index-kept.ts`) names no `base` (nor `live`, nor `repos`): nothing is read, and the row's `urls` name this index's own copy, `<index>/index/kept/<key>/packages/catalog?public=1` (beside each of `STRUT_INDEX_URLS`, else at `STRUT_PUBLIC_URL`, else where the request arrived), to which the publisher then sends its catalog and tars (below). A free name from a key that holds no row is listed at once, whatever the host list; the row's own key edits its kept row at once; `second name`, `takeover`, `live row` and `move` (a row served elsewhere moving onto the store) wait; a `remove` of a kept row is 409 `listing_kept` (put on the store is not undone yet). Errors: 400 `listing_invalid`, 403 `listing_reserved` / `listing_refused` (with the operator's reason), 404 `listing_not_listed`, 409 `listing_rollback`, 422 `listing_no_catalog`, 429 `listing_busy` (also 10 a minute per address), 503 `index_no_key` before the first row. **Open to anyone**: the request carries its own proof |
| POST   | `/index/installs` | **Index role only.** A box's INSTALL PING (`src/packages/index-installs.ts`; what a strut sends after an install or update writes a package a followed index lists from that source, `src/packages/install-pings.ts`): `{ package, box, digest, source, commit? }` — `box` the box's random id (32 hex, `<dataDir>/packages/box-id`), `source` the `pk:` or `git+` ref it installed from → 202 `{ counted, reason? }`. Counted when the package is listed here and the source is the row's — its key for a catalog's package, its repository (any branch) for one kept in git — once per box and release; every row kept (`<indexDir>/installs.db`). 400 `index_install_invalid` for any other shape (2 KB at most). **Open to anyone**, 60 a minute per address. A box's word, not a proof: never what money is paid on |
| POST   | `/index/kept/:key/catalog` | **Index role only.** THE KEPT STORE (`plans/store-keeps-the-file.md`; `src/packages/index-kept.ts`): the publisher's sealed PUBLIC catalog, its RFC 8785 bytes (≤ 4 MB), for a key that holds a kept row (else 403 `kept_not_listed`). Read as every reader reads a catalog — one byte form, `key`'s seal (401 `catalog_key` / `catalog_seal`), a `seq` after the newest accepted here (409 `catalog_rollback` / `catalog_conflict`) — and kept as the key's newest → 200 `{ current, need }`: `current` the `seq` of the catalog served (null before the first is whole), `need` the tars still to send, each `sha256:<tar hex>` as its release's `tar` names it (a release's digest for one from before `tar`). What it keeps: for each package under the key's kept prefixes, the newest `STRUT_INDEX_KEEP_RELEASES` (3) by the catalog's order and every release a channel points at. It becomes the catalog served once every tar it keeps is here; until then the one before is served. 413 `kept_over_limit` past 4 MB or below the disk's floor (`STRUT_INDEX_KEEP_FLOOR_GB`); 429 `kept_busy` past 60 sends a minute from one address. **Open to anyone**: the seal is the proof |
| PUT    | `/index/kept/:key/tars/:sha256` | **Index role only.** One release's PLAIN TAR (the archive route's `format=tar`) → 201 `{ have, need }`: the newest catalog's tars held, and still to send. Taken only when its bytes are that sha256 (409 `kept_mismatch`) and a release the newest catalog keeps names it (404 `kept_not_asked`) — or, for a release with no `tar`, when it unpacks to the release's digest (409 `kept_mismatch` otherwise, and for a gzipped one). The last one needed makes that catalog the one served, and every tar no catalog here keeps is deleted. 413 `kept_over_limit`: past one release's limit (`STRUT_INDEX_KEEP_PACKAGE_MB`, 96 MB), the key's space (`STRUT_INDEX_KEEP_GB`, 5 GB: the tars its newest catalog keeps) or the disk's floor; 403 `kept_not_listed`; 429 `kept_busy`. **Open to anyone**: a tar is only ever the bytes the publisher's seal names |
| GET    | `/index/kept/:key/packages/catalog` | **Index role only.** The kept catalog served, byte for byte as the publisher sealed it (`?public=1` taken and ignored; an ETag of its digest, 304 on `If-None-Match`). 404 for a key with no kept row or no whole catalog yet. The path ends in `/packages/catalog`, so an install (`releaseUrls`) builds the archive's address beside it, and a subscription `{ key, url: "<index>/index/kept/<key>" }` reads both: no installing strut changes. **Open to anyone** |
| GET    | `/index/kept/:key/packages/:publisher/:name/archive` | **Index role only.** `?digest=sha256:…[&format=tar][&public=1]`: a kept release's plain tar (`format=tar`) or its .tar.gz (no format, an older strut's), `cache-control: public, no-cache` with its digest as ETag (revalidated, so a takedown holds behind a cache; a 404 or 410 here is `no-store`). 410 `{ error: "kept_dropped: …", kept: [digest…] }` for a release the served catalog lists and the store no longer keeps, naming the ones it keeps; 410 `{ error: "kept_taken_down: … was taken down here: <reason>", reason }` for the release, its package or its publisher taken down (the catalog route answers the same for a publisher taken down, delisted or not; the send doors refuse it with the same code and 410); 404 for one it does not list. **Open to anyone** |
| POST   | `/index/reports` | **Index role only.** REPORTS (`plans/store-keeps-the-file.md` item 2; `src/packages/index-takedowns.ts`): `{ package, digest?, reason }` — a package the store shows, the release the reporter saw, why in a sentence (≤ 500 characters; the body ≤ 2 KB) → 202 `{ id }`. 400 `report_invalid`; 404 `report_unknown` (the store shows no such package or release); 429 `report_busy` past 10 a minute from one address or 500 waiting. **Open to anyone** |
| GET    | `/index/reports` | **Index role only.** `{ reports: [{ id, package, key, digest?, reason, at }], takedowns: [{ key, package?, digest?, reason, at, by?, until, deletedAt? }], days }`, each newest first: the reports waiting for the owner, and every takedown — `until` when its kept files are deleted, `deletedAt` when they were. A credential (the Publish dialog's Index tab) |
| DELETE | `/index/reports/:id` | Dismiss a report → `{ ok: true }`. Full scope; 404 `report_unknown` |
| POST   | `/index/kept/:key/takedown` | `{ package?, digest?, reason }` → the takedown `{ key, package?, digest?, reason, at, by, until }`: the publisher `key` (no package), a package of it, or one release of that package (a digest goes with its package), for a key that holds a row or keeps files here. At once: hidden from `/index/packages`, the package's page and `/index/concepts` (a package while its publisher, itself or the release the store shows is taken down; an older release taken down leaves its page), and on the kept store its files answered `410 kept_taken_down` with the reason, its sends refused (a publisher). Its files stay until `STRUT_INDEX_TAKEDOWN_DAYS` (30) pass, then are deleted (at boot and hourly); the takedown stays. The same target again replaces it. Copies already installed are not touched. Full scope; 400 `takedown_invalid`, 404 `takedown_unknown` |
| POST   | `/index/kept/:key/restore` | `{ package?, digest? }` → the takedown lifted: exactly that target's. Shown and served again at once, the key's catalog read again; after the days its files come back with the publisher's next send. Full scope; 404 `takedown_unknown` |
| POST   | `/index/ping` | **Index role only.** `{ key }` → 202 `{ rows }`: read the rows naming `key` now — at most once a minute each, a ping inside the minute folded into one more read at its end. What a listed publisher sends after a release (its public key). Carries nothing: the catalog is read from the row's own URLs, against the row's key. **Open to anyone**, 10 a minute per address |
| GET    | `/index/requests` | **Index role only.** `{ pending: PendingListing[], refused, autoHosts }`: the requests waiting for the operator, newest first — `{ id, prefix, key, base?, host?, keep?, reason, description?, url?, live?, receivedAt, catalog?: { seq, digest, packages }, view? (what `<base>/public` showed, when the name is used by the view alone: `{ apps, workflows, steps, concepts, runnable }`), heldBy? (a takeover), from? (the host now: the row's on a move, the live row's on a `live row`), request }` — and the refusals of the last 30 days `{ prefix, key, host?, reason, at, by? }`. Every outcome is also appended to `<dataDir>/packages/catalogs/index/requests/log.jsonl`. A credential (the operator's; the Publish dialog's Index tab) |
| POST   | `/index/requests/:id/approve` | List it: the catalog read again, then the row written (a takeover replaces the key; a move the URL) → `{ status: "listed", … }`. Full scope; 404 `listing_unknown`, 422 `listing_no_catalog` |
| POST   | `/index/requests/:id/refuse` | `{ reason }` → the refusal: the request dropped, and a re-send from that key for that name answered with `reason` for 30 days, without a fetch. Full scope; 404 `listing_unknown` |
| GET    | `/index/catalog[?digest=]` | The INDEX card as served (RFC 8785 bytes, sealed under `strut-index\n` by the index key; `ETag`, `If-None-Match` → 304; `cache-control: public`): `{ v, key, seq, publishers, urls?, sig }`. **Open to anyone.** A reader checks it with `readCard(bytes, { key, kind: "index" })`; 404 before the first row |
| GET    | `/index/packages?q=&limit=` | `{ packages: IndexHit[] }` — every listed publisher's public packages, each at its newest release not yanked: `{ package, publisher, key, urls, version, digest, description?, license?, requires?, detail?, source?, commit?, bundle?, installs: { total, recent } }` (`source`/`commit`: a package the row keeps in git, its ref and the commit last read; `bundle`: its packages' refs; `installs`: every install counted, and the last 30 days'); `q` as the sidebar's matcher (every word in the name, description or publisher), at most `limit` (100; ≤ 500). `detail` is the release's archive as the index READ it at the crawl (`src/packages/detail.ts`, below): `{ apps: [{ name, title, description?, icon?, screenshots?, can }], workflows, steps, concepts (counts), secrets, job?: { tools, approve }, can: { spends, acts, code }, readme }` — absent until the archive has been fetched. **Open to anyone**; derived and unsigned — an install re-verifies against the publisher |
| GET    | `/index/packages/:publisher/:name` | `IndexPackage`: `{ package, publisher, key, urls, description?, releases (newest first, yanked kept), channels: { "<public channel>": digest }, readAt, detail?, detailError?, source?, commit?, bundle?, installs }` — a package kept in git has one release (the branch's commit, `readAt` when its repository was read) and no channels; `installs`: `{ total, boxes, recent: { days: 30, installs, boxes, daily: [per UTC day, oldest first, today last] } }`. `detail` is the newest release not yanked read off its archive — `PackageDetail`: `{ digest, version, derivedAt, readme?, apps: [{ name, title, description?, icon?, screenshots?: [{ path, caption? }], grants: { workflows, steps }, can, files }], workflows: [{ name, description?, inputs: [{ name, type, required, description?, default? }], steps, grants, can, secrets, peer?, sealed?, claims?, schedules?, maxRunCostUsd?, on?, error? }], steps: [{ name, helper?, description?, effect?, secrets, lint: [string], bytes, claims? }], concepts: [{ name, description?, parent?, docs? }], secrets, job?: { tools, approve, strut?: [{ name, effect?, secrets?, description? }] }, can, files, bytes }` (names inside the package; `job` the steps `strut.yaml`'s `job:` gives the job agent and, among them, the ones that ask first (plans/followed-repos.md §3), strut's own by their type and each in `strut` with what the index's strut says of it (stadeum plans/software.md §5 item 16); a workflow's `schedules` when strut runs it on its own, each schedule `strut.yaml`'s `schedules:` ships on it as a sentence (`"Every 15 minutes"`, the zone said only when the schedule names one: else it is the installing server's); `can` = what running it reaches: `spends` an `agent` / `llm` step, `acts` a step declaring `effect: "write"`, `code` an `exec` or one of the package's own steps; the steps' facts are regexes over the source, the lint `src/step-lint.ts`'s findings — a reading, never a check); `detailError` says why there is none (the archive not fetched yet, or unreadable). `?docs=0` leaves each Concept page's `docs` out (the store's read: a page's text is `/index/concepts/:name`'s). **Open to anyone**; 404 when no listed publisher's catalog has it |
| GET    | `/index/packages/:publisher/:name/screenshot?path=&digest=` | One of the package's app screenshots (app.yaml `screenshots`, `src/apps/manifest.ts`): `path` one an app of the current release lists in `detail` (`apps/<app>/public/shot.png`), read from the index's cache of the archive, `content-type` by extension (png, jpeg, webp, gif), `x-content-type-options: nosniff`, `content-security-policy: sandbox`, an `ETag`. With `digest` (the store's links carry it) only that release's, `cache-control: public, max-age=31536000, immutable`; without, the current one, `no-cache`. 404 for any path the page does not list, or a `digest` that is no longer the current release. **Open to anyone** |
| GET    | `/index/icons/:name` | An app's `icon` (app.yaml, a lucide name: `detail.apps[].icon`, a live item's `icon`) as an SVG for the store's tiles: drawn white (`stroke="currentColor"`, `svg{color:#fff}`) from strut's own lucide — the kit's, by name, never bytes a package or a live server supplies — `content-type: image/svg+xml`, `x-content-type-options: nosniff`, `content-security-policy: sandbox`, `cache-control: public, max-age=86400`. 404 when the kit has no icon by that name (the store draws the initials). **Open to anyone** |
| GET    | `/index/concepts?q=` | `{ concepts: IndexConcept[] }` — every Concept page across the crawled packages AND the live rows' public trees, one per name: `{ name, description?, parent?, packages: [{ package, version }], live?: [{ publisher, url }] }` (the first package by name gives the description and parent, then a live tree's; a page only a live view holds has `packages: []`, and its docs are read from `<url>/public/concepts/<name>`; `q` over names and descriptions). **Open to anyone** |
| GET    | `/index/concepts/:name` | `IndexConceptPage`: the entry plus `docs?` (the first package's text), `children: [{ name, description? }]` (the pages naming this one as parent) and `parents` (nearest first). **Open to anyone**; 404 when no listed package carries it |
| GET    | `/llms.txt` | On an index strut, the store as ONE markdown page for an agent that fetches URLs (llmstxt.org; `llmsTxt`, `src/packages/index-tools.ts`), `text/markdown`: an H1 naming the index, a blockquote saying what it is (derived, unsigned past the card, an install re-verifies against the publisher), how an agent reaches it (the `claude mcp add` line for `/index/mcp`) and that a PERSON installs; then `## Reads` (the five open routes above, each a link), `## Packages` (every listed package at its newest release — `- [publisher/name](…/index/packages/publisher/name): description — version; N workflows, M steps, K apps; needs SECRET; spends (model calls), acts on the world, runs code`), `## Concepts` (every page the packages carry, each a link to `/index/concepts/<name>`, its parent and packages), `## Live` (`plans/public-view-listing.md`, work item 2: every server whose public view the index lists — `- [prefix](<server>/llms.txt): description — served at <server> — shows N apps, M workflows, K things anyone may run — MCP at <server>/public/mcp`, or `not read: …` — and under it each thing anyone may run there, a link to its run route on the SERVER with its price in words, §17.8's `priceWords`: `- [name](<server>/public/workflows/<name>/run): description — a workflow to run on <prefix> — free` ; run on that server, never here) and `## Optional` (the store page `?store=1` when the index serves the UI), and, when this strut also lets anyone run something, `# Run on this server` with §17.8's run and tool lists. **Open to anyone**. On a strut without the role it is the public view's page (§17.8), and `404` when nothing is public |
| POST   | `/index/mcp` | **Index role only.** The store for an AGENT (§11; `src/packages/index-tools.ts`): the reads above as MCP tools over the same derived pages — `search_packages { query?, limit? }` → `{ packages: IndexHit[], total, store?, install }`; `get_package { package }` → the `IndexPackage` as a model reads it (`detail.readme` cut at 12 000 chars, the Concept pages' `docs` left out) + `store?` + `install`, or `{ error }`; `get_concept { name?, query? }` → one `IndexConceptPage` (+ `store?`) or `{ concepts: IndexConcept[], total }`; `search_live { query?, runnable?, limit? }` (50, ≤ 200; `runnable: true` only what anyone may run) → `{ items, total, store?, how }`, each item `/index/live`'s (`IndexLiveItem`) + `llms` (`<server>/llms.txt`), `mcp` (`<server>/public/mcp`), `run_at` (the server's run route, when anyone may run it) and `price` (in words) — a live item runs ON its server, with no account there, never through the index. `store` links the store page (`?store=1&pkg=`, `&concept=`, `&q=`) when the index serves the UI; `install` says a PERSON installs, and where. The `instructions` say what the index is, that everything is derived and an install re-verifies against the publisher, and how a person installs. **Open to anyone** — the one POST the gate opens with the role; GET and DELETE are 405 |
| GET    | `/` | **Index role, with the UI served:** a request for the UI's root with NO credential (no key, no session cookie, no `?key=`) is a 302 to `./?store=1` — the STORE FRONT (§14.3), the index's public face over the four open reads above; what else the URL carried rides along. With a credential, the shell as always |

**Installed at first boot.** `STRUT_PACKAGES` (and `createStrut({
packages })`) lists packages a box should come up with: a JSON list of `{
ref, url?, digest? }`, the fields `POST /packages/install` takes (a
`tokenSecret` from before 2026-11-20 is left unread, so the box boots). Once the
boot is done, each listed package not installed here (by its name, at any
digest; a `git+` ref's name is known once fetched, so it is here when an
installed package records that very ref) is installed through the person's door, one at a time, in order,
in the background (`src/packages/boot.ts`); one already here is left alone,
so a change to the list never updates anything. A source that does not
answer, or any other failure, is a warning and the next boot tries again;
the server is up meanwhile. A malformed value fails the boot. `GET
/packages` shows what landed.

**The store's reads as steps** (`src/steps/lib/package/`; `ctx.services.packages`,
`src/packages/indexes.ts`) — what an agent on a strut that FOLLOWS an index
reads, the same derived pages through the index's open routes above; the
builder chat holds them as `package_search` / `package_get` /
`package_concepts`, the `builder`, `job` and `orchestrator` seeds grant them,
and `POST /mcp` serves `search_packages` / `get_package` over the same
capability (§11.1). Every one is `effect: "read"`, and every description
says installing is the PERSON's decision: an agent that holds
`package/install` (the row above) proposes it, any other tells them the
name — the Publish dialog's Packages tab, or the store's Install link:

| Step | Input | Output |
| ---- | ----- | ------ |
| `package/search` | `query`, `limit?` (30) | `PackageSearch` (`GET /packages/search`): each hit with its `detail` |
| `package/get` | `package`, `index?`, `full?` | the page from the first followed index whose card lists the publisher (or the one `index` names): `IndexPackage & { index }`, as a model reads it — `detail.readme` cut at 12 000 chars, the Concept pages' `docs` left out — or whole with `full: true`. Throws with the code first: `package_not_listed`, `package_not_found` (listed, but no public catalog has it), `package_index_none` (this strut follows no index), `package_index_unknown`, `package_index_unreachable`, `package_source_invalid`. A miss over memoized cards re-reads them once, so a publisher listed a moment ago is found now |
| `package/concepts` | `query?`, `name?`, `index?` | without `name`: `{ concepts: [IndexConcept & { index }], errors }` — the tree across the followed indexes, one entry per name (the first index's), `query` over names and descriptions; with `name`: `IndexConceptPage & { index }` from the first index that carries it, or `{ error: "concept_not_found: …" }` |

**Build** writes a package from what this workspace holds and puts it in
the cache by its digest, so the archive route serves it and an install
takes it from `file:<the cache directory>` (`<dataDir>/packages/sha256-<hex>/`).

```jsonc
// BuildRequest
{
  "package": "acme/linear", "version": "1.4.0",   // required
  "description": "Linear issues", "license": "Apache-2.0",
  "workflows": ["acme/linear/sync"],   // each with everything it can execute
  "steps": ["acme/linear/create-issue"],  // beyond what the workflows reach
  "concepts": ["Linear"],              // each with the pages under it (PARENT_OF)
  "conceptsAlone": ["Firm"],           // a page WITHOUT the pages under it (a root the package's steps need)
  "apps": ["acme/linear/issues"],      // each with what its grants execute and the apps it imports
  "types": ["LegalParty", "Agreement"], // graph types, each with its parents and the edges among them
  "requires": {                        // packages BUILT on this strut that this one needs
    "packages": [{ "package": "acme/util", "digest": "sha256:…" }]  // the digest their build returned
  },
  "serve": { "app": "issues", "title": "Linear issues" }  // serve.yaml's fields (§21), written as the package's serve.yaml
}
// → 201
{
  "package": "acme/linear", "version": "1.4.0", "digest": "sha256:…",
  "files": ["concepts/Linear.md", "steps/_shared.ts", "steps/create-issue.claims.yaml", "steps/create-issue.ts", "strut.yaml", "workflows/sync.yaml"],
  "requires": {                        // as written into strut.yaml
    "secrets": ["LINEAR_API_KEY"], "binaries": ["sh"],
    "packages": [{ "package": "acme/util", "digest": "sha256:…", "source": "file:/…/packages/sha256-…" }]
  },
  "warnings": [],                      // a claim left out, a closure read only in part, a parent outside the package, an item left to the installing strut
  "leftToInstaller": [],               // [{ kind: "workflow" | "step" | "app", name, publisher? }]: what the closure reaches that the installing strut must already have (below)
  "suggested": { "types": [], "concepts": [] }  // not carried yet, what the package page offers to add (below)
}
```

What goes in:

- **The closure** of each named workflow (`flowClosure`: its subflows,
  `agentTools` with globs expanded against the registry), the workflows
  named by the names they have HERE (`summarize`, not
  `acme/tools/summarize`; `plans/packages-ux.md` §3). A workflow or custom
  step it reaches is an item when it is LOCAL — made here, from no
  package, not the host's — at the path of its local name; one already
  under the prefix keeps the rest of its name. Each item's own name is
  written under the prefix (a workflow's `name:`, a step's `defineStep({
  type })` literal) and nothing else: references stay as written. The
  helpers are every file a carried step imports by a relative path, which
  must sit at the same place beside it in the package, and every `_`
  helper under the prefix. Core and lib steps, and the host's workflow or
  step — a seed's (`source: "seed"`, such as `job`) or one a service
  published (a `publisher` stamp other than the builder's `ai`) — are
  recorded nowhere: the installing strut must have them, and the install
  checks. One that strut does not seed on every server — a host's seed
  (the mcp lab's `artifacts/dir`), a service's item — is listed in
  `leftToInstaller` and said in a warning (`the step artifacts/dir is left
  to the installing strut (published here by artifacts-seed): a strut
  without it cannot install or run what reaches it`); strut's own seeds
  (`job`, `orchestrator`, `builder`, the browser, privacy, system and
  `home-sync` workflows, the `strut/` apps) are not.
- **Another package's item** the closure reaches is a `requires.packages`
  pin: at the digest it was installed at (its `upstream`), or, for a
  package built on this strut, at the digest the request names under
  `requires.packages`. A sibling is checked: every item reached under its
  prefix must be in its cached copy, byte for byte as it is here now. A
  named sibling is pinned whether or not anything reaches it.
- **Each named app** as its active version's sources, `apps/<name>/`:
  the files its version hash covers (never `dist/` or `data.db`), checked
  against that hash, so the app's tree hash in the package is its version
  hash here. Its grants are walked like a workflow's closure: each workflow
  in `grants.workflows` and `grants.automations`, each step in
  `grants.steps` (globs expanded against the registry). So are the apps it
  imports, read off its build (`dist/build.json`): a local one is an item,
  another package's a pin, a seed's (`strut/views`) recorded nowhere. An
  app the package carries has one segment as its path (`apps/<name>/`).
- **The Concepts** named, with every page under each, as
  `concepts/<Name>.md` (front matter `description`, `parent`; the body is
  `docs`). A top page keeps its parent. A page in `conceptsAlone` comes
  without the pages under it, whichever way it is reached. In every
  carried page's docs and description, each carried workflow name and
  custom step type is written as packaged (`legal-task-run` →
  `openlaw/legal-desk/legal-task-run`): a name with a `-`, `_` or `/` where
  neither neighbour is `[A-Za-z0-9_/-]`, a one-word name only as a whole
  code span. A page naming a workflow or custom step this strut has, which
  the package neither carries nor requires and strut does not ship, is a
  warning.
- **A workflow's category** as a top-level `category:` line in its YAML
  (after `name:`), which the install sets as the workflow's category; a
  strut that does not read it ignores the key.
- **The graph types** named, each read off this graph's ontology as
  `graph/<Type>.yaml` in `graph/create-schema`'s grammar (`parent`,
  `domain`, `type_description`, `attributes`, `key_spec`, `index`,
  `title_key`, `description_key`, `role`, `identifiers`, `embed`) plus
  `edges: [[EDGE, Target]]`, the edges whose source it is. Its parents
  come along up to a type every strut has (`Thing`, strut's own, the
  seed's Claim / Check / Evidence / Concept) or one a required package
  carries. Its `key_spec` is the attributes after the key's type prefix,
  whoever declared the key: a type with none of its own (jarvis's
  `Content`, `Legal`, which inherit Thing's `thing-name`) is keyed by
  `name`, the default, and writes no `key_spec`. The edges are the ontology's rules among the carried types and
  every edge the graph HOLDS between two of them — so an edge a Jarvis
  graph let through on its allowlist, with no rule, travels as a rule.
  Rules carry no `temporal`, `cardinality` or aliases yet. An edge the
  graph holds between a carried type and one the package does not carry
  is a warning. A type no package carries (strut's own, the seed's) or
  that the graph does not hold refuses the build.
- **Each step's claims**, as `steps/<name>.claims.yaml`. A claim with a
  check that reaches outside the package and what it requires is left out,
  with a warning.
- **`requires`**, from what can be read: secret names in step configs
  (`secretsEnv`, `tokenSecret` and the other secret-name fields, a step's
  own `secrets` and schema defaults), literal `secrets.get("…")` calls in
  step source, literal `exec` commands, literal `runtime:` fields.

**Suggested** (`src/packages/suggest.ts`): what the package's workflows
wrote and read that it does not carry, for the package page to offer — never
added by itself. `types`: the node types the write steps (`graph/create-*`,
`edit-*`, `assert`, `merge`, `move-node`, `restore-node`; an agent's tool
calls included) reported on their `step.end` `nodes`, in the last five
successful runs of each workflow; strut's own, the seed's and the carried
left out. `concepts`: the pages `context/concept` read in those runs, and
the literal `name` of each `context/concept` step the workflows hold, each
climbed `PARENT_OF` to the top of its tree — naming a page brings every page
under it — stopping below a page another seeder or package stamped.

Building twice from the same workspace gives the same digest. Refusals are
400 `{ error }`, one `package_build_refused: …` naming every problem: one
package reached at two digests, a local name and the same name under the
prefix (both one path), a step that imports a file the package does not
carry or one that would not sit beside it, a workflow whose `name:` line
or a step whose `type:` literal cannot be written under the prefix, a version label (`type@vN`, a subflow's
`version:`, an app import pinned as `name@vN`), an app whose directory is
not its version or that has no build of its sources, an item in a sealed
namespace, a step that does not load here as its own type, a Concept
another seeder stamped, a closure that cannot be read whole (a templated
subflow, a grant read only at run time) unless the request names more than
that workflow, a sibling that is not in the cache or no longer matches.

**Install** resolves the package, then every package its
`requires.packages` pins that is not installed here at that digest (from
the cache when it holds the digest, else from the pin's `source`; a
relative `file:` source is relative to the requiring package's directory),
and installs them FIRST. It is all or nothing: every name and file of every
package is checked before the first write — each step it makes active is
LOADED from a trial directory first, beside the helpers as they will be —
and a step that still fails to load takes back what the install wrote. Each app is copied out of the
cache and BUILT against this strut's kit, with the packages' workflows and
apps in reach, before anything is written — the kit is this strut's, so
the build is the compatibility check — then published after the workflows
through the apps capability (`POST /apps`'s publish), each after the apps
of the set it imports. Each step, workflow and app version it
writes records `source: "install"`, the installing actor, and
`upstream: { package, version, digest, source: { ref }, secrets, at }` (what
`GET /workflows/:name`, the step version records and `GET /apps/:name`
show; `at` is when the release went in, rewritten when a later release's
item is that version again — a branch or channel moved back — and what
`GET /packages` reads to tell which release is here once a fork is
active); a workflow's and an app's `owner` is the installing actor. A Concept is written stamped
`pkg/<package>/<file>@<hash>` (skipped, with a warning, without a graph).
A step's `<name>.claims.yaml` and a workflow's `claims:` block are recorded
with the package as their speaker, and `publish` checks fire. GRAPH TYPES
are checked with everything else — the grammar, a parent and edge ends in
the set or the graph, and the graph as it is: a type it holds keeps its
key and attribute types, and the declaration covers what it requires (the
checks an app's `data.graph` gets) — then registered before any other
write, parents first, add-only; an edge with no rule, so a new edge type
takes the default and an existing one keeps its own. A type is the
graph's: no take-back or uninstall removes one. Without a graph a package
with types is refused (409).

```jsonc
// InstallResult
{
  "package": "acme/linear",
  "digest": "sha256:…",
  "packages": [                       // requirements first, the package asked for last
    {
      "package": "acme/linear", "version": "1.4.0", "digest": "sha256:…",
      "source": { "ref": "file:/srv/packages/acme-linear" },
      // "commit": "8f2c…",           // a git+ ref: the commit it resolved
      "status": "installed",          // or "present": everything was here already; "updated": moved from `from`
      "from": { "version": "1.3.0", "digest": "sha256:…" },  // an update only (the distro's door, below)
      "items": [                      // installed | present | modified (here and forked, left as it is) |
                                      // updated | diverged | retired | kept (+ "reason") — an update only
                                      // (a graph type: installed | updated, extended | present)
        { "kind": "type", "name": "Issue", "status": "installed" },
        { "kind": "step", "name": "acme/linear/create-issue", "status": "installed", "version": "v1" },
        { "kind": "workflow", "name": "acme/linear/sync", "status": "installed", "version": "v1" },
        { "kind": "app", "name": "acme/linear/issues", "status": "installed", "version": "v1" },
        { "kind": "concept", "name": "Linear", "status": "installed" }
      ]
    }
  ],
  "missing": { "secrets": ["LINEAR_API_KEY"], "binaries": [], "runtimes": [], "images": [] },  // reported, never refused
                                      // images: the names of requires.images that do not answer on strut's network (src/packages/images.ts)
                                      // types: present when its apps declare task types (app.yaml `tasks:`): those not
                                      // turned on here, which the install makes turned off ("An app's task types" below)
  "warnings": []                      // a step that reaches past ctx.services; claims that did not record;
                                      // an image's MCP server registered by this install ("Browser steps here now use the package's browser.");
                                      // each warning of an app's publish, "the app <name>: …" (a db/*.sql
                                      // changed since it was applied, which never runs again)
}
```

The same package at the same digest installs again as what is missing (a
deleted item comes back; a fork stays active).

#### An app's task types (`src/tasks/app-types.ts`)

A worker app declares the task types it answers in its `app.yaml`, by name,
with the fields that follow from its page — `title`, `intro`, `answer`,
`attachments`, `pick`, `leaseSeconds`, `withinHours` — so a package brings
the types its workflows' `human` steps ask for:

```yaml
tasks:
  mower-rescue:
    title: Mower rescue
    answer: { type: object, properties: { freed: { type: boolean } }, required: [freed] }
    pick: true
    leaseSeconds: 900
```

Every build checks them as `PUT /tasks/types/:name` would, and refuses a
name another app's type holds and an app whose grants do not reach
`task/next` and `task/submit`. Every publish (an install's included, but
not a version put beside a fork) makes a new type TURNED OFF and
invite-only (`enabled: false`, `open: false`, unpaid) and sets those fields
on an existing one of the app's, leaving the rest; the publish's result
carries `tasks: { created, changed }` and a warning for each made. Whether
it is on, who takes it and what it pays stay the admin's (`PUT
/tasks/types/:name`, the Workers app): `GET /packages` reports each
declared type not turned on in `missing.types` until one does.

An app whose `worker:` names a package (its page's work is that package's)
brings its `tasks:` to that package instead, never to the task store: the
package that answers the human step here and names a `declare` step
("A package answers the human step"), else the app does not build. The
block goes as written, and the package says which fields an app may write
(beyond those above: `keep` or `start`, say), what a new one
starts as, and what it refuses; its refusal refuses the publish. The
result's `tasks` is what the package answered, and `missing.types` leaves
such an app out: the package's admin page shows what is off.

A package's CONCEPTS are seeded in batches (`seedConcepts`,
`src/concept-seed.ts`): the nodes under every page's name in one read per
250, the creates and the updates written 250 at a time, the parents' live
`PARENT_OF` edges read once and only the missing edges written. Their
VECTORS come after: each page is written with its search text (keyword
search finds it at once) and no vector, and the graph's background
embedder — Neo4j's embedding pass, a Ladybug file's backfill, both in a
worker thread — embeds them within the minute (an update clears the old
vector first). openlaw/legal-desk's 752 pages install in about a second
on either engine; their vectors follow some seconds later.

**An install as it goes** (`src/packages/progress.ts`). Every install has a
record from the moment it is asked for until an hour after it ends —
whichever door started it — so a page can say what it is doing: `POST
/packages/install { …, wait: false }` answers 202 with it at once, and
`GET /packages/installs/:id` reads it again (every 600 ms is plenty;
strut's Packages tab polls so, and shows an install another door started
when it finds one at `GET /packages/installs`). A caller that waits for the
201 can read `GET /packages/installs` meanwhile; the newest record whose
`ref` is its own is its install.

```jsonc
// InstallState
{
  "id": "inst_9f2c41d07a3b55e6",
  "ref": "openlaw/legal-desk",        // as asked; a subscription's refs joined with ", "
  "door": "install",                  // or "distro": a subscription
  "actor": "evan",
  "status": "running",                // queued (behind another install or uninstall: one at a time) | running | done | failed
  "phase": "concepts",                // queued | resolving | checking | types | steps | workflows | apps | concepts | concept-tree | retiring | claims
  "package": "openlaw/legal-desk",    // the package of the set the phase is about, when it names one
  "done": 500, "total": 752,          // how far, when the phase counts: steps, workflows, apps, Concept pages, PARENT_OF edges
  "startedAt": 1794272815737, "updatedAt": 1794272816102,
  "finishedAt": 1794272816911,        // once it ended
  "result": { /* InstallResult */ },  // done: what the 201 would have answered
  "error": "package_conflict: …"      // failed: the refusal as the route would have answered it
}
```

A count is how many are DONE as the phase reports (a step, workflow or app
as the next begins; Concept pages and edges after each batch); `done`,
`total` and `package` are always the current phase's, never one before.
A phase a page does not know yet is shown by its name.

**An update** — the package at another digest — is not taken by this
route yet: a person's update asks first (`plans/marketplace.md` §4, §8).
The operator's DISTRO applies one with no ask, in process
(`strut.packages.install(ref, { door: "distro" })`, `plans/marketplace.md`
§12, §12.1; no route takes the door), item by item, and updates a package
the release requires first:

| The item here | What the update does | `status` |
| --- | --- | --- |
| Its active version is one the package wrote (any release) | the release's version is published and made active | `updated` |
| A fork: its active version is one this strut wrote | the release's version is recorded beside it, not active | `diverged` |
| Already the release's content, stamped that release's | nothing | `present` |
| Already the release's content, from another release, its active version the package's | stamped this release's in place, no new version — so a release that changes only its `strut.yaml` (`job:`, `provides`, `schedules:`, `maxRunCostUsd:`) is what `GET /packages` reads as installed | `stamped` |
| Already the release's content, put here by another door or source (a person's install, the boot list, a subscription since deleted) | stamped this release's, `source: "distro"` and this source, in place: the subscription follows it from now on | `stamped` |
| Not in the release, untouched | removed (the runs stay) | `retired` |
| Not in the release, a fork — or a helper while a step of the package stays forked | kept | `kept` |
| A Concept edited here (or whose edit cannot be told) | left as it is | `modified` |
| A Concept not in the release with a page under it that stays (this strut's own, or one kept) | kept, and every page above it | `kept` |

Versions it writes record `source: "distro"`, and `GET /packages` says
`door: "distro"`: such a package is the distro's, and a person's install
or uninstall of it is refused (`package_distro_owned`).

Refusals, as `{ error }` with a code first:

| Status | Code | When |
| ------ | ---- | ---- |
| 400 | `package_source_invalid`, `package_source_unsupported`, `package_digest_mismatch`, `package_name_mismatch` | the ref does not resolve to that package |
| 400 | `bad_package` | a file it cannot install: a workflow naming a step, grant or subflow that is neither on this strut nor in the packages, a workflow whose `name:` is not its path, a claims file that is not a list of claims, a step that does not load or whose `defineStep` type is not its path, an app whose `app.yaml` does not parse, that grants a step that is neither here nor in the packages, or that does not build on this strut's kit (an import the kit lacks, a granted workflow that is nowhere) |
| 409 | `package_conflict` | a local workflow, step or app under the prefix, a step in a sealed namespace, a Concept under the name that is someone else's, a Concept's `parent` that exists nowhere, a package pinned at two digests or installed here at another |
| 409 | `package_update_not_built` | the package is installed here at another digest (a person's update asks first, which is not built yet) |
| 409 | `package_distro_owned` | the distro installed the package here: only the distro updates or removes it |

Once installed, a NEW workflow, step or app name under the prefix is
refused at every door (`package_conflict`, `refuseUnderInstalledPackage`,
`src/workspace.ts`): only the package's own install adds a name there. An
edit of an installed item is a FORK — a new version that carries the
`upstream` forward. And an installed step — a fork too — reads only the
secrets its package declares: any other `secrets.get(NAME)` fails
`secret_fenced: <step> came from the package <package>, which declares
only …` (`src/packages/fence.ts`). That holds in every function of the
step: its run, the card it writes when an agent's call needs approval
(`describe`), its own answer to such a call (`answerGated`) and a resume's
`onReplay`. A card that reads past the fence is never proposed: the call
fails with that error.

**A package's worker steps.** A step that says `worker: true` decides
from the person who called it (`ctx.actor`), and a signed-in visitor's page
may call one its app grants. A package lists the ones of its own that need
more than a visitor's call carries:

```yaml
provides:
  worker: [next, submit]     # steps/next.ts, steps/submit.ts
```

On `POST /public/mcp`, a listed step called by a signed-in visitor runs
with the server's own services, held to the package by its fence: its
private graph domains, a run's files (`ctx.services.artifacts`), the wake
of a parked run (`ctx.services.parking.wake`), `ctx.services.pay` when the
package has `requires.pay`, `ctx.services.invites` when it has
`requires.invites`. Beside them it holds the person's own doors:
`ctx.services.payouts` (their balance, and a withdrawal to the address
their session carries). Every other step a visitor's call reaches,
a `worker: true` step the manifest does not list among them, has only
`http`, `secrets`, a graph that reads the public view, `runs`, `people`
and `dataDir`.

Each name is a step of the package (else `bad_package`). Who may call one
does not change: a signed-in visitor, through an app in the public view
that grants it; an anonymous call is refused (`… is a worker's: sign in
first`). `GET /packages` lists them by full type under `provides.worker`.

**Graph domains a package keeps to itself.** A package may name graph
domains whose nodes only it reads and writes:

```yaml
private:
  domains: [vault]        # the `domain:` of graph types it ships
```

```yaml
# graph/VaultItem.yaml
domain: vault
attributes: { name: string, secret: ?string }
```

Through strut's graph steps (`graph/*`), the `/graph` routes and the
graph tools of the builder and of apps, the nodes of the types in a private
domain are there for the package alone: a step of its own, and a step run
in one of its workflows or apps. For anyone else:

| Call | Answer |
| --- | --- |
| `graph/find`, `graph/get-ontology-type` on a type in it | `unknown node type` / `unknown type` |
| `graph/graph-get`, `GET /graph/nodes/:ref_id` on a node of one | not found (`404`) |
| `graph/graph-search`, `graph/graph-neighbors`, `graph/walk`, `graph/get-ontology`, `GET /graph/types` | without them |
| `graph/create-node`, `graph/edit-node`, an edge to or from a node of one | refused: `… is <package>'s own (its private domain "<d>"): only that package's steps, workflows and apps write it` |
| `graph/delete-node` on a node of one | `NOT_FOUND` (the node is not there to this caller) |
| `graph/create-schema` of a type in the domain, or on a type in it | refused: `the domain "<d>" is <package>'s own` |

One page reads them: strut's own Knowledge page (`strut/knowledge`) shown
to an admin, in its own calls. Its reads answer as the package's do, and
`graph/get-ontology` marks each type in the domain `kept_by: "<package>"`;
its writes are refused as in the table (a delete too, with the refusal).

A raw read-only query (`graph/query`) still reads them: its rows carry
nothing to filter by.

**Raw writes name their types.** A step strut does not ship (a package's,
one a member or the builder wrote) may run Cypher through
`ctx.services.graph.query` and `tx`. A write runs only when every node it
deletes, sets, removes, makes or links comes from a pattern that names its
type (`(n:Type)` on Neo4j, `(n:Node {node_type: 'Type'})` on a LadybugDB
file), and no type it names is in another package's private domain; else it
throws `raw graph write refused: <why>`. Label expressions, procedure calls,
`apoc`, `LOAD`, and schema and admin statements are refused in a write, but
a Neo4j index or constraint. That step's `graph.nodes` and `graph.edges`
refuse another package's private nodes, as the table says.

The install is `409 package_conflict` when a domain
is another package's already, when no graph type of the package is in it,
or when a type that is not the package's is in it (in the set, or on this
graph already). `GET /packages` lists them as `privateDomains`.

**A package answers the human step.** The `human` step asks a person and
waits. A package may hold the people, the task types and the rules, and
name the steps of its own that strut calls:

```yaml
provides:
  human:
    ask: ask            # steps/ask.ts
    settled: settled    # steps/settled.ts
    cancel: cancel      # steps/cancel.ts, optional
    declare: declare    # steps/declare.ts, optional
```

Each is the package's own step by its name inside the package (else
`bad_package`). One package answers on a server: installing a second is
`409 package_conflict: <it> answers the human step (provides.human), which
<the first> answers here already`. `GET /packages` lists the steps by their
full types under `provides.human`.

| Step | Handed | Answers |
| --- | --- | --- |
| `ask` | `{ task, show?, files?, withinHours?, copies?, workflow, runId, path, job? }`: the `human` step's config and its place in the run. Called each time the step runs: when the run reaches it and after every wake, so the same ask comes again | `{ status: "open", id }`: still waiting, and the run parks on `human:<package>:<id>` (`id`: letters, digits, `.`, `_`, `:`, `-`, at most 128). `{ status: "settled", output }`: the `human` step's output, `{ answer, by, task, pay?, answers?, attachments? }`. `{ status: "none" }`: not one of its task types, and strut's own task store is asked. A throw fails the `human` step with that message, so its `onError` runs |
| `settled` | `{ id }` | `{ settled: boolean }`: whether the ask is no longer open. Asked right after a run parks and for every waiting run when the server starts |
| `cancel` | `{ id, workflow, runId }` | anything: the run that waited on the ask was cancelled |
| `declare` | `{ app, title, tasks }`: an app whose `worker:` names the package, by its full name, its title, and its `tasks:` as written (src/tasks/app-types.ts). Called at each publish of the app, before its version is recorded | `{ created: [name], changed: [name] }`: the kinds of work it made and the ones whose app's fields it changed. A throw refuses the publish: `app.yaml: tasks: <its message>`. Which fields an app may write and what a new one starts as are the package's |

When an ask leaves `open`, the package wakes its run from any step of its
own:

```ts
// steps/submit.ts: a worker's answer settles the ask, then its run looks again
async run(cfg, ctx) {
  const ask = await settle(ctx, cfg);   // the package's own record
  ctx.services.parking.wake(ask.workflow, ask.runId);
  return { ok: true };
}
```

The run replays, its `human` step calls `ask` again and returns the output.
A wake is only "look again": one that comes before the answer parks the
run on the same ask, and one for a run that does not wait is dropped.
`ask` runs as the run's person; `settled`, `cancel` and `declare` run as the server,
with no person, and are kept nowhere. A run anyone may start, a run another
strut launched with no person's credential, and the runs either started
are never handed to the package: they ask the task store.

**A package records pay** (`src/payments/package-pay.ts`). A package
whose `strut.yaml` says

```yaml
requires:
  pay: true
```

has `ctx.services.pay` on its steps, and no other step has it: not strut's
own, not the workspace's, not another package's. The install card says "It
records what people earn here, paid from this server's wallet." with the
field **Pays people: yes**; the store page lists it under Needs; `GET
/packages` reports `pay: true`. It books into the ledger's worker pay, the
same balance strut's task store books into, so a person withdraws what a
package recorded through strut's own door (`task/withdraw`, `POST
/visitors/withdraw`, or a package's own worker step through
`ctx.services.payouts`, §22 "Withdraw"), inside the payout settings and the
solvency check. None of them needs a worker record.

| Method | Takes | Answers |
| --- | --- | --- |
| `book` | `{ to, msat, ref, label?, holdUntil? }`: the person's actor, whole msat, the package's own reference, a label for reports (lowercase letters, digits, `.`, `_`, `-`, `/`; default `pay`), held until then (epoch ms; absent or past: withdrawable at once) | `{ earning, existing }`. The same `ref` again books nothing and answers the first (`existing: true`) |
| `takeBack` | `{ ref, why }` | `{ ref, result: taken \| released \| none, earning? }`: `taken` now or already, `released` past its hold (the person's), `none` when the ref booked nothing |
| `restore` | `{ ref }` | `{ ref, result: restored \| released \| none, earning? }`: a take-back undone while still held |
| `adjust` | `{ to, msat, key, label?, ref?, capMsat?, note? }`: paid at once, no hold, no take-back | `{ adjustment, existing }`. The same `key` again writes nothing. With `capMsat` (needs `ref`): `over_cap: …` when what `to` was already given on that ref and this would pass it |
| `earnings` | `refs` | `PackageEarning[]`: the package's own rows for those refs |
| `balance` | `actor` | `{ totalMsat, heldMsat, withdrawableMsat, nextReleaseAt? }`: the person's one balance, whoever booked it |
| `balances` | `actors` | `{ [actor]: balance }`; one with nothing earned is left out |
| `earned` | `actor` | msat: everything they ever earned here (a withdrawal never lowers it) |

`PackageEarning` is `{ ref, to, msat, label, at, releases, workflow?,
runId?, path?, takenBack?, takenBackWhy?, takenBackBy? }`: the run that
booked it, and `by` on a take-back, a restore and an adjustment is the
run's person. A bad input is `bad_request: …`.

Every row is the package's own: a ref is kept as `<package>:<ref>`, a label
as `<package>:<label>`, and every call prefixes the calling package, so a
package never reaches another's rows or the task store's. Nothing on it
sends money, reads the wallet, changes the payout settings or names a
destination.

```ts
// steps/accept.ts of a package with requires.pay: true
const { earning } = await ctx.services.pay!.book({ to: answer.worker, msat: 5_000, ref: answer.id, label: "transcribe", holdUntil: Date.now() + 24 * 3600_000 });
```

**A package invites people** (`src/payments/package-invites.ts`). A
package whose `strut.yaml` says

```yaml
requires:
  invites: true
```

has `ctx.services.invites` on its steps, and no other step has it. The
install card says "It invites people here, a Peel invite with starting sats
from this server's wallet." with the field **Invites people: yes**; the
store page lists it under Needs; `GET /packages` reports `invites: true`.
An invite is the same way in as staff's (§17.2, "Worker invites"): a
Sphinx invite through Peel with starting sats, or a web link that is its
person's key. It opens an app in the public view: the package's own worker
page, or any page that calls its steps. Strut never hears what an invite is for: the package keeps
that by the invite's `code`, and learns who came in by it.

| Method | Who | Takes | Answers |
| --- | --- | --- | --- |
| `create` | an admin's call from one of the package's own pages (`ctx.app.admin`, the app under its name), never an agent's tool | `{ app, peel?, sats?, name?, note?, label?, lang? }`: `app` the app its link opens, in the public view; `peel: false` a web invite (`name` its person's name); `sats` a Sphinx invite's starting sats (the payout settings' `inviteSats` when left out) | the invite: `{ code, link, shortLink, qrSvg, sats, status, createdAt?, expiresAt?, app, note?, label?, by?, lang?, peel?, name? }`. A Sphinx invite's `link` carries a token to the page it opens (`input=invite=…`) |
| `list` | the same | | `{ invites, sats, why? }`: the package's own, newest first, each as `create` answers it (a web invite with its `qrSvg`), with `takenBy` once someone came in by it (a Sphinx invite is then `used`; a web invite `active`, `firstUsedAt`) |
| `cancel` | the same | `code` | `{ code, status }`: a Sphinx invite cancelled at the daemon while it is `ready`; a web invite `revoked` (its link and its person's sign-in by it stop) |
| `take` | a call with a person (`ctx.actor`) | `{ token? }`: what a Sphinx invite's link carried, which the page hands the step | `{ invites: [{ code, app, takenAt? }] }`: every invite of the package the caller came in by. With `token`, that Sphinx invite becomes theirs when nobody took it and the daemon still has it, and its unused starting sats come back (an account Peel already had). A web invite's person is the one its link signs in, until it is revoked |

A refusal is `forbidden: …`, `bad_request: …`, `unknown_invite: …` (not
the package's), or one of staff's (`no_worker_app`, `no_pay_credential`,
`no_invites`, `wallet_refused`, …). A token that is not strut's, or names
strut's own invite, another package's, one cancelled or one another person
took, gives nothing.

Strut's own invites (staff's, §17.2) count as the package's that answers
`human` on the box (`provides.human`), and as no other's: its `list` shows
them beside its own (with `takenBy`, also a Sphinx invite someone came in by
in strut's task store), its `cancel` cancels them, and its `take` hands them
to the person who comes in by one, as its own — except a Sphinx invite
someone else already came in by in the task store. A customer's `list` and
`cancel` never reach them.

```ts
// steps/next.ts of a package with requires.invites: true
const { invites } = await ctx.services.invites!.take({ token: cfg.invite });
for (const { code } of invites) await openWorkOf(code, ctx.actor);
```

**Secrets a package provides.** A package names the secrets its steps
MANAGE, each one they may read (else `bad_package`):

```yaml
requires:
  optional: [HOOK_TOKEN, HOOK_SECRET]   # what its steps may read
provides:
  secrets: [HOOK_TOKEN, HOOK_SECRET]    # what they may also set and delete
```

A person's own value (a token they connect or paste) is `own`'s; the
deployment's is for a value that is the server's and nobody's — a webhook's
signing secret the package makes once, a bot's token an admin pastes.

`provides` takes no key it does not know, so a strut from before a key refuses the
package instead of installing it without it. Reading stays
`ctx.services.secrets.get(NAME)` — the run's person's value, else the
deployment's, else the environment. Beside it, a step of the package finds
two scopes, each `{ get(name), set(name, value), delete(name) → boolean }`:

| Scope | Holds | On which calls |
| --- | --- | --- |
| `secrets.own` | the run's PERSON's own value — their actor secret (`/actors/:actor/secrets/:name`), never the deployment's | any run or call with a principal: a page's call for its viewer, a workflow run as its person, the job agent's tool call |
| `secrets.deployment` | the DEPLOYMENT's value (`/secrets/:name`); a read falls back to the environment as `get` does, a delete removes the store's alone | only a call from the package's OWN `admin: true` app (§14.14) whose connection holds full scope — an admin's session, the deployment key. Never a member's session, another package's app or a non-admin one, a host's or a visitor's call, a preview, a run the page launches, a workflow run or the job agent |

A scope the call does not have is absent (`if (secrets.deployment) …`).
A package's step works for the run's person alone: its `secrets` has no
`forPrincipal`, so it never reads another person's value (`get` as them)
nor reaches their `own`. A run it starts is bound to that run's person by
the runner, as any run is.
Each takes the names the package provides and no other: `secret_fenced:
<step> came from the package <package>, which provides only … — it may not
set the deployment's NAME`. A name follows `PUT /secrets/:name`'s rules
(`secret_name:`, a name no step reads included) and a value is a non-empty
string (`secret_empty:`). A step of strut's own or the workspace's has
neither scope, and a package's step finds no `secretBlanks` on its bag:
it writes a secret through its scopes or not at all. Strut never logs,
returns or records a value; a step that reads one decides what its output
says, and a step that takes one lists the field in `redact`, so a run's
events, the events sink and the app monitor hold `"[redacted]"`.

```ts
// steps/me.ts: "Connected as …", from the viewer's own token alone. A
// deployment value never stands in for a person's
async run(_cfg, ctx) {
  const token = await ctx.services.secrets.own?.get("HOOK_TOKEN");
  return token ? { connected: true, login: await loginOf(ctx, token) } : { connected: false };
}
// steps/token.ts (redact: ["token"]): a person pastes their own token, or disconnects
async run(cfg, ctx) {
  const mine = ctx.services.secrets.own;
  if (!mine) throw new Error("a person's: this run has no person");
  if (cfg.token) await mine.set("HOOK_TOKEN", cfg.token);
  else await mine.delete("HOOK_TOKEN");
  return { connected: !!cfg.token };
}
// steps/hook-secret.ts: the package's admin app makes the webhook's signing secret, once.
// The secret is the deployment's and nobody's
async run(_cfg, ctx) {
  const deployment = ctx.services.secrets.deployment;
  if (!deployment) throw new Error("an admin's, from this package's admin app");
  if (!(await deployment.get("HOOK_SECRET"))) await deployment.set("HOOK_SECRET", crypto.randomUUID());
  return { ready: true }; // never the value
}
```

**Git credentials by host** (`src/git-hosts.ts`; stadeum `plans/software.md`
§5, item 9). Which secret holds the token for a repository is the box's
map, by HOST: strut's own entry, `github.com` → `GITHUB_TOKEN`, and each
installed package's `provides.git`:

```yaml
# strut.yaml of a forge's package
requires:
  optional: [GITLAB_TOKEN]                        # a person's own, written by the connect seam
provides:
  git:
    - { host: gitlab.com, secret: GITLAB_TOKEN }  # a lowercase host, :port when not the default
```

A host is served by one secret: an install that would serve one with a
second — github.com's included — is `409 package_conflict: … a host is
served by one secret`; naming the same secret again is fine.

An entry also names the host's FORGE STEPS (`plans/package-seams.md` §4):
`repositories`, what the token reaches, `pull_request`, opening one,
`pull_request_status`, reading one, and `merge_pull_request`, merging one —
the package's own step by `<name>`, else strut's by its type, never another
package's:

```yaml
provides:
  git:
    - host: gitlab.com
      secret: GITLAB_TOKEN
      repositories: repositories   # steps/repositories.ts: { host } → { repositories: [{ url, name, private?, pushed?, description?, picked? }] }
      pull_request: open-mr        # steps/open-mr.ts: { url, head, base, title, body? } → { url, number?, created? }
      pull_request_status: mr      # steps/mr.ts: { url, logs? } → { url, repo, number, title, state, head, base, headSha, mergeable, checks, counts, … } (§14.11's git/pull-request-status)
      merge_pull_request: merge-mr # steps/merge-mr.ts: { url, sha? } → { merged: true, url, sha }
```

The install records them by their full types (`GET /packages`'s
`provides.git`) and refuses one that is neither on this strut nor in the
package (`400 bad_package: strut.yaml: provides.git: <host>'s <field> names
the step …`) and one a host's other holder names differently (`409
package_conflict: … a host has one`) — strut's own `github.com` entry names
`pull_request: github/create-pr`, `pull_request_status: github/pr-status`
and `merge_pull_request: github/merge-pr`. Strut's `git/repositories { host? }` asks
each host's `repositories` step as the run's person — with the run's own
bag behind the provider's own fence, whoever calls (a package's step that
calls it with its fenced ctx included); a repository's other fields pass
through — (`{ repositories, hosts:
[{ host, problem? }] }`: a host with no token for the person, or no such
step, says so in `problem`), and `git/pull-request { url, head, base, title,
body? }` calls the url's host's `pull_request` step, `git/pull-request-status
{ url, logs? }` its `pull_request_status` step and `git/merge-pull-request
{ url, sha? }` (a person's act: a first-party page's own call or an
accepted proposal) its `merge_pull_request` step, so a caller names no
forge — Jamie's pull request card and the failing-checks pass included. The map is
made again after every install, update, uninstall and sync, from the
packages that still hold their own items. A run's token for a repository
is that secret's value read as the run reads any secret — its person's
own, then the deployment's — for `https://<host>/…`, or `http://` to this
machine (`localhost`, `127.0.0.1`, `[::1]`). A host no secret serves, a
`file:` repository and plain http to another machine get none. Strut's git
steps (`git/checkout`, `git/push`, `git/remote-head`, `git/remote-refs`, `git/compare`), `git+` installs,
subscriptions (a person's: their own value alone), serve mode,
`STRUT_PACKAGES` and the repo door all read it, and hand git the token for
that host alone: git's credential helper answers no other host, so a
redirect elsewhere gets nothing. Git gets no other credential — none of the
machine's helpers, config, `~/.netrc`, askpass or ssh — except on a
person's own machine (`STRUT_GIT_LOCAL=1`, which the desktop launcher
sets): there a run with no token for the host uses the machine's own git
as before, and a token still wins. No caller names the secret any more: a
`tokenSecret` (gone 2026-11-20) is 400 at a route.

A step reads it as `ctx.services.secrets.git(url)`. A package's step holds
that only when its package says `requires: { git: true }` — shown on the
store page and on `GET /packages` (`git: true`) — and then for any host the
box serves; it still reads by name only what it declares. Without it the
step never sees a token, and strut's own git steps it calls with its ctx
still use the run's:

```ts
// stadeum/code: names no forge, requires no secret — the run's token is used, never seen
const { branch, head } = await ctx.registry["git/remote-head"]!.run({ repo: url, timeoutMs: 30_000 }, ctx);
// stadeum/pods (requires.git: true): hands the token to git inside a pod, for that host alone
const token = await ctx.services.secrets.git?.(url);
```

`git/remote-head` `{ repo, timeoutMs? }` → `{ branch, head }`: what `git
ls-remote --symref <repo> HEAD` says — the remote's default branch and the
full commit it points at — in one request, with no clone and nothing
written. It fails with `remote_denied:` (a credential wanted, or the token
refused), `remote_not_found:`, `remote_unreachable:` or `remote_empty:`
(no commit yet), and never prints or returns the token.

`git/remote-refs` `{ repo, patterns?, timeoutMs? }` → `{ refs: [{ name, commit }],
truncated? }`: what `git ls-remote --heads --tags <repo> [patterns…]` says —
each branch and tag by its full name (`refs/heads/stable`, `refs/tags/v1.4.0`)
and the commit it points at, an annotated tag as its commit — in one request,
with no clone. `patterns` are git's globs over the end of a ref's name; at
most 5,000 refs come back, `truncated` past that. Its errors are
`git/remote-head`'s but `remote_empty:`: an empty remote has no refs.

`git/compare` `{ repo, pairs: [{ base, head }], limit?, timeoutMs? }` →
`{ pairs: [{ base, head, baseCommit?, headCommit?, ahead?, aheadCount?,
behindCount?, truncated?, problem? }] }`: for 1 to 20 pairs of one repository,
what `head` has that `base` lacks — `git log --first-parent base..head`, newest
first, at most `limit` (1–200, default 200), each `{ commit, subject, body?,
date, merge }` (`body`: the first line of the message after the subject, where
GitHub and GitLab write a merge's pull request title; `date`: the committer
date, ISO 8601; `merge`: more than one parent) — and how many each way in all.
`base` and `head` are each the remote's branch of that name, a tag, or a
commit, in that order. One fetch of the remote's commits, without their files,
serves every pair, as the run's person with the token for the URL's host, into
a cache of the step's own (never `git/checkout`'s). A name or commit the remote
does not have is that pair's `problem`; the call fails with `git/remote-refs`'s
errors. A commit is in another when `{ base: <the other>, head: <the commit> }`
has `aheadCount` 0.

```jsonc
// InstalledPackage
{
  "package": "acme/linear", "version": "1.4.0", "digest": "sha256:…",
  "source": { "ref": "file:/srv/packages/acme-linear" }, "secrets": ["LINEAR_API_KEY", "NOTION_KEY"],  // what its steps may read: requires.secrets and requires.optional
  // "optional": ["NOTION_KEY"],      // requires.optional: read when set, never asked for (absent when none, and on a release installed before 2026-11-21)
  "missing": { "secrets": [], "binaries": ["stakgraph"], "runtimes": [] },  // what it requires that this server lacks, as an install's `missing` reads it (absent for a package that reads no secret)
                                      // secrets: the required ones (secrets less optional) the deployment has no value for: its store, then strut's environment, an empty value counting as none — read as the gate reads them too; what a host offers an admin to set
                                      // binaries: requires.binaries not an executable on the server's PATH, checked on every call; runtimes: every one of requires.runtimes (none can be configured yet)
                                      // binaries and runtimes: sorted, [] when nothing is missing; absent when the cache no longer holds the package's strut.yaml (not reported)
                                      // images: the names of `images` that do not answer on strut's network, sorted; present when it declares any
  // "images": [{ "name": "unblockable-browser", "image": "ghcr.io/…:0.3.0@sha256:…", "chromium": true, "settings": ["BROWSER_MCP_TOKEN"],
  //              "mcp": { "port": 8930, "path": "/mcp", "token": "BROWSER_MCP_TOKEN", "as": "browser" } }],
  //                                  // requires.images as its strut.yaml declares them (plans/package-images.md §1), read with `missing`: what a host that can run a container offers an admin to add
  // "provides": { "secrets": ["LINEAR_API_KEY"] },  // its strut.yaml's provides, when it has one (`git` too)
  // "git": true,                     // requires.git: its steps read the run's token for a repository's host
  // "sphinx": true,                  // requires.sphinx: its steps send as Support on its own Workers app's calls and runs
  // "calls": { "kind": "Call Canvas", "app": "stadeum/canvas/canvas" },  // its strut.yaml's calls, the app by its full name: what a group call records onto (absent when it has none, and once only forks of the package are left)
  // "commit": "8f2c…",               // a git+ ref: the commit its newest installed version was read at
  "door": "install",                  // or "distro": the distro wrote it (absent for a package of Concepts alone)
  "items": [
    { "kind": "workflow", "name": "acme/linear/sync", "installed": "v1", "active": "v2", "modified": true },
    { "kind": "step", "name": "acme/linear/_shared", "helper": true, "installed": "v1", "active": "v1", "modified": false },
    { "kind": "app", "name": "acme/linear/issues", "installed": "v1", "active": "v1", "modified": false },
    { "kind": "concept", "name": "Linear", "modified": false }  // its text against the file in the cache; absent when the cache lost it
  ]
}
```

**Uninstall** deletes every item still as the package installed it — the
versions (soft on a graph), never the runs, evidence or jobs, so history
keeps the name it ran under — and retires each untouched Concept. A fork,
an edited page, and the helpers while a forked step of the package stays
are kept and listed in `kept: [{ kind, name, reason }]`; so is a page with a
page under it that stays — one this strut added under the package's root,
an edited page — and every page above it, since retiring a page deletes
its edges. The values of the secrets it provided stay: they are the
people's and the deployment's, other steps read them by name, and a
reinstall finds them (revoking them is the package's to do before it
goes; deleting them is `DELETE /secrets/:name` and
`DELETE /actors/:actor/secrets/:name`). 404
`package_not_installed`; 409 `package_busy` while one of its workflows has
a run in flight; 409 `package_distro_owned` for a package the distro
installed.

**Schedules a package ships.** A package names workflows of its own that
strut runs on a schedule, each an automation's draft (§8: `name?`,
`trigger`, `input?`) with the `workflow` it runs, by its name inside the
package:

```yaml
schedules:
  - workflow: check                           # workflows/check.yaml
    trigger: { every: interval, minutes: 15 } # the automations' grammar
  - workflow: digest
    name: weekly                              # the workflow's name unless given; unique in the package
    trigger: { every: week, on: [mon], at: ["09:00"], tz: UTC }
    input: { since: "{{ last.output.until }}" } # fixed here: now, today and last only
  - workflow: reply
    trigger: { every: interval, minutes: 5 }
    each: GOOGLE_TOKEN                        # once for each person who holds it, as them
```

`each: <SECRET>` names a secret the package provides (`provides.secrets`).
Each fire then runs the workflow once for each person who holds that secret
as their own, as that person, each from their own `last` (§8, "A schedule
for each person"). Without it, the schedule runs once, as the workflow's
owner.

`readPackage` refuses (`bad_package: strut.yaml: schedules[i]…`) a workflow
the package does not carry (strut's, another package's, its own by its full
name), a trigger the grammar does not have or a key no shape of it has (it
is held strict, as the manifest is), a `once` (a release outlives it), two
schedules of one name, an input template that reads anything but `now`,
`today` and `last`, and an `each` the package does not provide. `schedules` takes no other key, so a strut from before
it refuses the package instead of installing it without its schedules.

Each is an ordinary automation (§8) on the workflow, `package` on it, its
id `packageAutomationId(package, name)`: strut makes the automations what
the installed packages ship at boot and after every package write — an
install, a release, an uninstall, a subscription's sync, a repo's Open,
Pull or Commit — so there is exactly one each, whatever restarts,
reinstalls or restores. A package ships its schedules while something of it
is still its own here (a workflow, step or app whose active version it
wrote; the rule `job:` grants follow): an uninstall drops them, the one
that keeps a fork included. A release follows its trigger, input and name
(an interval keeps its anchor while it stays one); one that drops a
schedule drops the automation. On or off is the admin's (`PATCH … {
enabled }`), and a release keeps it; an edit of anything else, and a
delete, is refused (§8). The store's detail lists each as a sentence on its
workflow (`PackageDetail.workflows[].schedules`, as `GET /index/packages/:publisher/:name` serves it).

**A run cap a package ships.** A package sets the most one run of a
workflow of its own may spend, in dollars, by the workflow's name inside
the package:

```yaml
maxRunCostUsd:
  reply: 1   # workflows/reply.yaml: one dollar a run
```

It is the cap `PUT /workflows/:name/run-cap` sets, and the Mothership
enforces it the same way: the run link carries it, and the gateway refuses
the call that would start past it. `readPackage` refuses (`bad_package:
strut.yaml: maxRunCostUsd.<name>: …`) a workflow the package does not carry
and a cap that is not a positive number; a bundle has none. A strut from
before the key refuses the package (the manifest is strict) instead of
running it under the box's default cap.

The install records the cap on the workflow version it writes
(`upstream.maxRunCostUsd` in `GET /workflows/:name`). A run's cap is an
admin's own when set, else the package's on the active version, else
`STRUT_RUN_MAX_COST_USD`, else $100. A release follows the package's cap,
a release that changes only `strut.yaml` included, and one that drops it
drops it. It never touches the admin's: cleared, the package's is the cap
again. An uninstall deletes the workflow and its cap with it; a fork it
keeps keeps its versions as they were, cap included. `GET /workflows`
says it as `packageMaxRunCostUsd`, and the store's detail as
`PackageDetail.workflows[].maxRunCostUsd`.

**Workflows on graph writes** (`src/packages/on.ts`, `plans/package-seams.md`
§2). A package names workflows of its own that strut runs when a node of a
graph type is created, updated or deleted:

```yaml
on:
  - created: Workspace   # one op — created, updated or deleted — and its type
    workflow: setup      # workflows/setup.yaml
  - deleted: Workspace
    workflow: drop-images
```

`readPackage` refuses (`bad_package: strut.yaml: on[i]…`) a workflow the
package does not carry, an entry with no op or two, a type that is not one
(`graph/<Type>.yaml`'s grammar), the same entry twice, and a key it does not
know, and an event that is not `job.ended` or `payout.paid`; a bundle has none. Strut reads them at boot and
after every package write, from the packages that still hold their own
items, so an uninstall drops them.

A write strut hears fires them: a run's writes through `services.graph`, a
step's through `ctx.registry`, a proposal's apply (`docs/graph.md`, the live
feeds' writes) — never raw Cypher, another process's writes, a write on a
Concept branch or one in a trial. A run's writes are matched at each send of
its reporter (a second after its last write, and at its end), one op per
node: created then updated is `created`, created then deleted nothing. Each
match is launched detached, as the person of the run that wrote (its actor,
else its principal — so on their tokens and their bill), with input `{
ref_id, type, op, by, job?, node? }` (`by` the writing run's id, or
`proposal:<id>`; `job` the writing run's job, when it has one; `node`, on
a `deleted` only, the node's values as they were before the delete: its
strings up to 1,000 characters, numbers and booleans, 16,000 characters
in all — a workflow's `input:` block declares `node: { type: json,
required: false }` to keep it);
with no person, nothing runs. Its `run.start` carries `onWrite: { package,
op, type, ref_id, by, depth }`. A run `on:` started — and a job it starts,
and a run nested in it — never fires its own package's entries, and a chain
across packages stops at three runs (a warning in the server's log). A
failure shows on the run, and nothing retries. The store's detail says each
on its workflow (`PackageDetail.workflows[].on`: `"when a Workspace is
created, as the person whose run did it"`).

An entry may name an event instead: `{ event: job.ended, workflow: link }`,
a job turn's end (a run of `job` or `builder` under a job, whatever its
status). Each match is launched detached as the job run's person (its
actor, else its principal), with input `{ event: "job.ended", job, run,
workflow, status, title?, text?, artifacts: [{ title, kind?, url?,
summary? }] }` (`text` the job's reply, cut as the wake cuts it), and its
`run.start` carries `onWrite: { package, event: "job.ended", job, by,
depth }`. The guards are the same; a job run on a Concept branch or in a
trial fires nothing, and a job's end on another strut fires nothing here.
The detail says it as `"when a job's turn ends, as the job's person"`.

Or `{ event: payout.paid, workflow: line }`: a worker's payout paid and
booked (the withdrawals' `paid` hook, which also sends strut's own payout
line). Each match is launched detached with input `{ event: "payout.paid",
key, worker, msat }` — the payout's key, the worker's actor and the amount
paid — as the workflow's OWNER (no person: a payout is the box's own act,
as a schedule's fire is), and, when the box's Workers app is the entry's
package's, for that app, as a run it launched (`origin: "app"`): its
database, and Support's `sphinx` for the package's steps that say
`requires.sphinx` (§22). Its `run.start` carries `onWrite: { package,
event: "payout.paid", payout, by: "payout:<key>", depth: 1 }`; what the
run does fires no entry of its package. The detail says it as `"when a
worker's payout is paid, as the workflow's owner"`.

A scheduled run of a package's workflow acts as the workflow's OWNER —
whoever installed the package through a person's door — and reads secrets
as any run of theirs does: `get(NAME)` their own value, else the
deployment's, else the environment; `secrets.own` theirs, and no
`secrets.deployment`. With no owner (the distro's install, a boot install,
an install with no actor), a fire launches nothing and says why (§8,
`nobody to run as:`); claiming the workflow (`POST /actor/claim`) or giving
it an owner (`PUT /workflows/:name/owner`) lets it run as them.

The archive is transport: a fetcher checks the unpacked TREE against the
digest, never the archive's bytes, so any URL that serves the right tree
is as good as the publisher's (`fetchArchive`, `src/packages/archive.ts`,
which also refuses an entry that leaves the directory or that the digest
never covers — a dotfile, an app's `dist/` or `data.db`). It reads either
form: the plain tar, which it asks for, or the `.tar.gz` an older strut
answers. A release whose catalog entry names its `tar` has the plain tar
checked against that sha256 before it is unpacked.

**Publish** (`plans/marketplace.md` §13, §12.1). A strut that publishes
has an Ed25519 key, minted once and kept in an encrypted file of its own,
`publisher.json` beside `peers.json`; its public key, in z-base-32 (Pkarr's
form, 52 characters), is the publisher's identity between struts. What it
publishes is listed in its CATALOG, a card it seals with that key:

```jsonc
// GET /packages/catalog — served without whitespace, members sorted (RFC 8785)
{
  "v": 1,
  "key": "47pjoycnsrfmxikm95jh13y88e8qnhzu5kungjpxyepgt7a8krpy",
  "seq": 1792972800000000,             // microseconds at signing; never goes back
  "packages": {
    "acme/linear": {
      "description": "Linear issues",
      "releases": [                    // newest first; earlier ones are kept
        { "version": "1.1.0", "digest": "sha256:…", "license": "MIT", "requires": { "secrets": ["LINEAR_API_KEY"] },
          "tar": { "sha256": "<64 hex>", "infohash": "<40 hex>" } },  // the plain tar and its v1 torrent (§13); none before 2026-11-11
        { "version": "1.0.0", "digest": "sha256:…" }
      ]
    }
  },
  "channels": { "stable": { "acme/linear": "sha256:…" } },  // which release each channel holds
  "sig": "<128 hex>"                   // Ed25519 over "strut-catalog\n" + the fingerprint
}
```

A reader checks it in this order, and refuses with the code that failed
(`readCard`, `src/packages/card.ts`):
1. **One byte form:** the file parsed and written back in RFC 8785 is the
   same bytes (`catalog_noncanonical`). Every number in it is an integer
   within ±(2^53 − 1); a float, or a larger integer, is `catalog_invalid`.
2. **The key it expected:** a subscription's, never taken from the file
   (`catalog_key`).
3. **The version:** `v: 1` (`catalog_version`). A member it does not know
   is ignored, and the seal still covers it.
4. **The seal:** `sig` verifies over `strut-catalog\n` followed by the
   FINGERPRINT, `sha256:<hex>` over the RFC 8785 form without `sig`
   (`catalog_seal`).
5. **The order:** `seq` against the last catalog it accepted from the key.
   A lower one is `catalog_rollback`; another one at the same `seq` is
   `catalog_conflict`.

A catalog's DIGEST is `sha256:<hex>` over its served bytes. The byte host
is this strut (`host: self`), so a release lists no `urls`: its archive is
`GET /packages/:publisher/:name/archive?digest=` beside the catalog. A
channel names a release the catalog lists, and with no channel a reader
takes the newest release not yanked. `src/packages/card.test.ts` holds a
test vector (RFC 8032's first key, a catalog, its fingerprint, seal and
digest) for another implementation to check itself against.

**The index** (`plans/marketplace.md` §7, step 7; `src/packages/index.ts`).
A strut with the index role is the phone book and the crawler behind it.
The ROWS are the trust root for names: a prefix → the publisher's PUBLIC
key and where its public catalog is served, sealed into an index card
(the catalog card one level up — `publishers` where a catalog has
`packages` — under the domain `strut-index\n`, with the same byte form,
`seq` and reader checks) by the index key, which lives beside the
publisher's keys in `publisher.json` and is minted at the first row. The
CRAWL follows each row: the publisher's public catalog is fetched from the
row's `urls` and read as that key's card (`fetchCatalog`, the per-key
`seq` rule holding), kept under `<dataDir>/packages/catalogs/index/crawl/`
— at the row, on a publisher's ping (`POST /packages/subscriptions/sync
{ key }` with the public key, which a publisher sends to every peer on
file when its public catalog changes), and on the poll
(`STRUT_DISTRO_POLL_MINUTES`). Over the crawled catalogs the index serves
search and package pages, open to anyone, derived and unsigned: a client
that finds a package there installs it by `pk:` with the hit's `key` and
`urls` and re-verifies everything against the publisher, so a wrong
answer from the index is a failed install, never wrong code. The index
holds no archive it alone has — but it MIRRORS what it lists: at the
crawl each package's newest release not yanked is fetched by digest from
the route beside the publisher's catalog into the index's cache and READ
(`src/packages/detail.ts`): the apps' manifests, each workflow's YAML
(inputs, the closure's step types and `agentTools`, a `description:`, the
`claims:` count, what it reaches), each step's source (its declared
`effect` and `secrets`, every `secrets.get("NAME")`, the lint's findings),
the Concept pages' front matter and docs, the root README. The page is
kept under `crawl/pages/<prefix>/<name>.json` by digest (an archive is
read once; one that cannot be fetched is tried again at the next crawl
and never blocks the catalog's acceptance), served on the hit's `detail`
and the package page's, and folded across packages into the Concept tree
(`/index/concepts`). The STORE FRONT (§14.3) draws these.
A publisher no one can reach (a desktop) has its row KEPT
(`plans/store-keeps-the-file.md`; `src/packages/index-kept.ts`): listed
with `keep: true`, it sends its sealed public catalog and each tar the
answer asks for to `/index/kept/:key/…`, and the row's `urls` name the
copy the index serves there (the table above). The store keeps the newest
releases and what a channel points at, within its limits, and can never
change a byte: an install checks the copy as it checks the publisher's.

**Installing by key** (`plans/marketplace.md` §5, §13 — HTTP-first,
2026-10-28; `src/packages/pk.ts`). `POST /packages/install { ref:
"pk:<key>/acme/linear", url }` resolves the package by the PUBLISHER's
key: the catalog is fetched from `url` and read as a card against the key
— its seal, and its `seq` against the last catalog accepted from that key
on this strut (`<dataDir>/packages/index/<key>.json`; an older one served
later is `catalog_rollback`, 409) — the release is the digest the ref or
`digest` pins (which the catalog must list: `package_not_published`, 404)
or else the newest not yanked, and its archive is fetched by digest from
the archive route beside the catalog (`…/packages/acme/linear/archive?digest=…&public=1`)
and then the release's own `urls`, verified against the digest. What the
release requires and the catalog lists is fetched from it too, so the
install never follows a `file:` hint that names the publisher's disk. The
install records `upstream.key` (the key an update must match) and
`upstream.source.url` (where the next read starts) on every version it
writes; `GET /packages` shows `source: { ref, url }`. The URL is only
where the catalog is today: an index row or, later, the key's Pkarr
record are other places it comes from, and neither changes a check.

**Installing from a repository** (`plans/marketplace.md` §5,
`plans/app-repos.md` §2; `src/packages/git-source.ts`). `POST
/packages/install { ref: "git+https://github.com/acme/linear@main#strut" }`
reads a package out of a git repository: any http(s) host
or `file://` (no credentials in the URL, no ssh), at a branch, a tag or a
commit (the remote's default branch with no `@`), at the repository's root
or in the folder `#<folder>` names — with no `#<folder>` and no `strut.yaml`
at the root, the one folder in the tree that holds it (none, or several, is
`package_source_invalid`). The repository is fetched into the same
bare cache `git/checkout` keeps (`<dataDir>/repos/`); the ref is the
remote's branch of that name, then a tag, then a commit; the tree at that
commit is read out, hashed, and kept by its digest like any package. A
private repository is read with the token for its host — the secret that
serves the host ("Git credentials by host" above: `GITHUB_TOKEN` for
github.com), the installing person's own first where actor secrets are
kept: it reaches git through its environment alone, for that host alone,
never a URL, an argument, an error or a record, and the repository's ACL
decides. The install records on every version it writes the ref as given
(`upstream.source.ref`, what an update re-resolves: a branch moves, a tag
does not) and the commit it resolved (`upstream.commit`); `GET /packages`
and the install report show `commit`. A `requires.packages` entry may name
a `git+` source; it is taken from the cache when it holds the pinned
digest, else read — with a token only when it is on the host of a ref the
person named, so a package never spends a token on a host of its
choosing. Refusals:

| Code | Status | |
| --- | --- | --- |
| `package_repo_not_found` | 404 | no repository at that URL |
| `package_ref_not_found` | 404 | no branch, tag or commit of that name |
| `package_source_invalid` | 400 | not a `git+` ref; `#<folder>` not in the repository at that commit; no `strut.yaml` there; no `#<folder>`, no `strut.yaml` at the root, and none or several in the tree |
| `package_repo_denied` | 502 | the host asked for credentials (a private or missing repository, no token), or refused the token |
| `package_repo_unreachable` | 502 | the fetch failed otherwise |
| `package_digest_mismatch` | 400 | a pinned `digest` the commit's tree is not (the commit named) |

**Pushes** (`plans/private-registry.md` §2): a release another strut sends
this box — a person's desktop, through its link — kept in the box's catalog.
Two channels, by these names: `main`, where a push lands once it is in, and
`stable`, what an admin released (`PUT /packages/channels/stable`, or a
`package/release` proposal). One setting decides what a member's push does:

```jsonc
// PUT /publisher — an admin's
{ "membersPush": "review" }   // "off" (the default): refused; "review": waits; "on": onto main
```

A person token is always a member's push, since it never says its role on
the box; full scope (an admin) always goes onto `main`.

```bash
# The desktop: its own build's plain tar, sent with its link's token
curl -X POST "$BOX/packages/releases?base=sha256:…" \
  -H "authorization: Bearer $PERSON_TOKEN" -H "content-type: application/x-tar" \
  --data-binary @acme-tool.tar
```

The box reads the tar into its cache by its own digest (it never installs
it) and checks, in order (any name: a box keeps a package under a name it
doesn't hold, which only never goes on the store): `main`
holds the package at `base`, or none of it when `base` is left out
(fast-forward only: else 409 `release_behind`, `current` in the answer);
each `requires.packages` pin is in this catalog or has a `git+` / `pk:`
source. Under `on` the release goes onto `main` and subscribers are pinged;
under `review` it is listed on no channel, yanked `waiting for review` so no
reader of "newest release" takes it. An admin reads its diff, then merges it
(the same `base` check; `main` moves, the yank is cleared) or declines it
(yanked `declined`). The record of pushes is the box's own file, never the
signed catalog.

**Pushing from your own strut** (`plans/private-registry.md` §2.6, §3):
the person's strut — a desktop's, with the box on file as a peer and their
own token for it — sends the push.

```jsonc
// POST /packages/push — on the person's own strut
{ "peer": "box", "package": "acme/tool" }   // version left out: counted on from the release it builds on (a first push: 1.0.0)
```

With no picks it carries every workflow, custom step and app under the
package's name, the ones made here too, and the Concept pages and types the
release it builds on carries. It takes the team's latest first, then sends
with `base` the release the subscription to that peer installed. Once the
box takes it, the subscription that follows the package (made,
`{ peer, channel: "main", package }`, when none does) notes the digest and
syncs.

A package followed from a peer's `main` is a TEAM's, and what its
subscription installs follows three rules. Nothing is merged, and no
conflict waits:

- **Same content is the team's.** An edit, or an item made here under the
  package's name, that has the release's content becomes the release's, so
  the next release updates it.
- **The team's change wins.** A release that changed an item edited here is
  made active, and the edit is SET ASIDE: still in the item's version list
  (a Concept page's is in the workspace history), and listed on
  `GET /packages` as `change: "set-aside"` until the item is edited here
  again or a push from here goes in. A push whose own sync set one aside
  stops with 409 `release_conflict` naming it. The edit comes back from the
  item's history (`PUT /workflows/:name/active`, a step's, an app's). A
  release this strut pushed sets nothing aside.
- **Members add to it.** A new workflow, step or app may be published under
  the package's name; a sync leaves it, and the next push carries it.

A LOCK (`PUT /packages/:publisher/:name/lock`) keeps one edit active
through the team's changes. A locked edit the team has since changed reads
`replaces: true`, and its push is refused (409 `release_conflict`) unless
`replace` names it: it replaces the team's change. Shared, an edit is the
team's and its lock goes. A lock does not bring a set-aside edit back.

**Working on a repository — the round trip** (`plans/app-repos.md` §3;
`src/packages/repos.ts`). A strut can work ON a git repository that is a
package, the way an editor works on a checkout: the installed items are
the ones being edited, so an export never makes a second copy of them.
Git merges; strut writes files and applies trees. Every route is a
person's act, behind the key at full scope, one at a time with the other
package writes; an agent ASKS for a commit with `package/commit`, a
proposal only an admin accepts (below).

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET    | `/packages/repos` | `{ repos: RepoView[] }`: each repo on file (`<dataDir>/packages/repos.json`) — `{ package, url, branch, path?, ref, commit, digest, openedAt, by?, forkOf?, originals?, merge?, message?, workdir, onBranch?, pushedTo?, added, forked, deleted, conflict? }`. `onBranch` says whether `commit` is on `origin/<branch>` as this strut last fetched it (Open, Pull, its own push; a read never fetches): false when a Commit pushed it to a new branch not merged yet, or a Pull's merge is here alone; absent when git cannot tell. `pushedTo`, when it is not, is a branch of the remote that holds it (a Commit's new branch). `forkOf` is the repository a GitHub fork was forked from (`owner/name`), read off GitHub when the repo was opened: where a Commit's pull request goes (below). `commit` is the commit last installed, `message` the commit message the agents who made the edits saved (`package/commit-message`, below) — what the Commit panel starts from, gone once those edits are committed (a Commit, or a Pull's commit of them, which uses it), `ref` the `git+<url>@<branch>[#<path>]` each version's `upstream.source.ref` records, `added` / `forked` / `deleted` the workflows, steps and apps added, edited or deleted here since `commit` (`{ kind, name }`; an edited Concept is in `forked`, a new page only in the diff), `conflict` the files a pull's merge left unmerged |
| GET    | `/packages/repos/forks?url=` | `{ forks: [{ name, url, path? }] }`: the GitHub forks of a repository that the caller's own token can push to (`x-strut-actor`, or the box's), newest first. `url` is the repository's address or the `git+` ref a package is installed from (an index hit's `source`), whose folder comes back as each fork's `path`. What an install offers beside the package to a person who means to change it: Open takes a fork's `url` and `path` as they are, and its Commit sends the pull request to the repository it was forked from. `[]` with no token, off github.com, or when GitHub does not answer; 400 with no `url` or one that is no repository |
| POST   | `/packages/repos` | **Open repo**: `{ url, ref?, path? }` (a `tokenSecret` is 400) → 201 `RepoView` + `install` (an `InstallResult`). The repository fetched into `git/checkout`'s bare cache; `ref` a BRANCH (default the remote's default branch), followed from then on; `path` the folder that holds `strut.yaml` (left out: the root, or the one folder in the tree that holds it, recorded as the repo's `path`); a KEPT working copy at `<dataDir>/packages/work/<publisher>/<name>/`, a worktree of the cache on a branch of its own (`repo/<publisher>/<name>`) tracking the remote's; the package at the branch's commit installed through the `repo` door — every item checked before the first write, missing secrets reported, each version stamped `source: "repo"` with `upstream: { …, source: { ref }, commit }`. 409 `package_repo_open` when the package is a repo here already; `package_conflict` when it is installed by another door (uninstall it first), when workflows, steps or apps made here are already under its name, or when a Concept page made here has the name of one of its pages — a first Open takes nothing it did not bring, as an ordinary install; 400 `package_repo_branch` for a ref that is no branch; 502 `package_repo_unreachable` |
| POST   | `/packages/repos/create` | **Create repo**: a `BuildRequest` (`package`, `version`, the picks — as `POST /packages/build`) + `{ url, branch?, path? }` (a `tokenSecret` is 400) → 201 `RepoView` + `install` + `originals`. The picks built, written as the first commit of the EMPTY remote at `url` on `branch` (default `main`), in the folder `path` when given, with the person's identity, pushed, then opened as above. `originals` are the bare workflows, steps and apps the package was built from: they stay until the person retires them (below). 409 `package_repo_not_empty` when the remote has any branch or tag, `package_conflict` when the package is installed here already — refused before anything is pushed; 400 a build's refusal. Items made here already under the package's name are picked by that name and taken as the package's in place (no copy, no rename, not in `originals`): a package started here as itself. Its open takes the Concept pages the package was built from as the package's (the same nodes) |
| POST   | `/packages/repos/adopt` | **Move to a repo**: `{ package, url, ref?, path? }` → 201 `RepoView` + `install` + `seeded`. A package installed here by a person's door, opened in place over its install with no uninstall: the repository at `url` must hold it as installed — its followed branch's tip at the installed digest, or the commit it was installed from in that branch's history (a GitHub fork of its repository) — and the working copy starts at that commit. An EMPTY repository first gets the release as installed as its first commit (`seeded: true`). What is as the commit has it is stamped with it; an item edited here stays active, the commit's version recorded beside it, so each edit is the repo's pending edit (`forked`) and the first Commit pushes it. A commit message saved for the package before the move (`package/commit-message`) goes onto the record. 409 `package_repo_unrelated` when the repository does not hold the package as installed, `package_repo_open` when it is opened already, `package_distro_owned` for a subscription's package; 404 `package_not_installed`. The agent's door is `package/move-to-repo`, a proposal an admin accepts |
| GET    | `/packages/repos/:publisher/:name` | One `RepoView`; 404 when the package is not a repo here |
| GET    | `/packages/repos/:publisher/:name/diff` | What a Commit would push: the workspace's edits written into a scratch worktree at the working copy's HEAD and staged there, the working copy and its index untouched → `RepoDiff`: `{ files: [{ path, status: added \| modified \| deleted }], stat, patch, truncated? }` (the patch cut at 200,000 characters). 409 `package_repo_merging` while a pull's merge waits |
| POST   | `/packages/repos/:publisher/:name/commit` | **Commit**: `{ message, branch?, pr? }` → 201 `CommitResult` `{ package, committed: true, commit, branch, pushed, pr?, prSkipped?, protectedBranch?, diff, stamped, install }`, or 200 `{ committed: false, … }` when nothing changed here and nothing waits to be pushed. Below. 409 `package_repo_merging` while a pull's merge waits, `push_rejected` when the remote refused the push (a straight push to a branch that moved: Pull, then Commit again); 403 `no_push_permission` |
| POST   | `/packages/repos/:publisher/:name/pull` | **Pull** → 200 `{ package, commit, local?, install }`, or 409 `{ error: "package_repo_conflict: …", package, commit, local?, conflict: [files] }` with nothing installed. Below |
| POST   | `/packages/repos/:publisher/:name/retire` | `{ items: [{ kind: workflow \| step \| app, name }] }` → `{ retired, failed }`: Create repo's bare originals deleted, on the person's word — only those Create named (any other is `failed`); a workflow with a run in flight is `failed` |
| DELETE | `/packages/repos/:publisher/:name` | Close the repo → `{ ok: true }`: the record and the working copy go (anything committed there and not pushed goes with it); the installed items stay, uninstalled with `DELETE /packages/:publisher/:name` |

- **What the workspace changed** — `added`, `forked` and `deleted` — is
  read off the version records: an item under the package's prefix that
  the commit does not hold is added; an item whose active version the
  `repo` door did not write at the commit on file is edited (a fork, an
  older version made active), and so is a Concept the installed fold calls
  edited; an item the commit holds that is gone here is deleted. A Concept
  page under the package's pages that it does not hold is added at the
  Commit (it shows in the diff, not in `added`, as finding it walks the
  tree).
- **An open repo takes new names.** The workspace refuses a new workflow,
  step or app under an INSTALLED package's prefix (`package_conflict`,
  marketplace.md §3) — but not under a package opened here as a repo: its
  author adds items from any door (the builder's tools, `POST /workflows`,
  `POST /steps`, `POST /apps`), named under the package
  (`acme/moonlander/ghost`: inside a package a bare name means its own item
  first, so a bare new name is outside it), and the next Commit writes
  them. A package installed any other way keeps the rule, and the refusal
  says how to open its repo. Closing the repo puts the rule back: an item
  added and not committed stays, a local item that runs and can be edited
  but takes no new name beside it, and is written by the first Commit
  after the repo is opened again.
- **Commit** puts the package's folder in the working copy back to HEAD
  (anything left there uncommitted goes), then writes the edited items'
  files — `packageFiles(…, { under })` (`src/packages/build.ts`): each
  workflow's and step's active version as published, a step's live claims,
  an app's active sources whole, a page back to the file the repository
  holds it in, in that file's form (its front matter byte for byte when
  only the docs changed; a page renamed here moves to a file named after it
  when the old file was named after the old name, else under its key; a
  page new to the package under its key) — and removes the deleted items'
  files; `strut.yaml`, `serve.yaml`, `graph/`, a README and anything else
  stay as the repository has them. Then `git add` in the
  package's folder, a commit with the person's identity (on GitHub, the
  token's account, as `git/push`; elsewhere the actor's name at
  `strut@strut.invalid`), and a push with the token: to a new branch
  (`branch`, default `strut/<name>-<commit>`) with a pull request into the
  followed branch when the repository is on GitHub and `pr` is not false
  (`prSkipped` says why there is none), or STRAIGHT to the followed branch
  when `branch` names it — never forced. A straight push the remote refuses
  because the branch is PROTECTED (GitHub's GH006 or GH013, a "protected
  branch" message) goes to the new branch instead, with the pull request,
  and `protectedBranch` names the branch that refused it. A FORK's pull request (`forkOf`)
  goes to the repository it was forked from, into its branch of the
  followed branch's name: the new branch is pushed to the fork, so a
  person who cannot push to a repository forks it on GitHub, opens the
  fork here and commits. When GitHub refuses the pull request there (a
  token that pushes to the fork may open nothing on the parent), the
  commit still succeeds and `prSkipped` carries GitHub's reason and where
  to open it. Pull follows the fork, not the repository it was forked
  from. Last, the commit is applied
  through the `repo` door: each item's active version is STAMPED with the
  commit in place (`stamped`; no new version), so nothing is a fork. A push
  that fails leaves the commit in the working copy; the next Commit pushes
  it.
- **Pull** commits the edits in the working copy first (`local`), as
  Commit writes them, with no push — nothing is lost, git has both sides —
  then fetches and runs `git merge` of the remote's branch. A CONFLICT
  stops there: the working copy holds git's markers, the answer names the
  files, nothing is installed, and Commit waits. Resolve the files in the
  working copy (`workdir`), `git add` them (or commit the merge), and Pull
  again: the merge is concluded and applied. Edits made in the workspace
  while a merge waits are not carried: the merged tree is what installs.
  Otherwise the merged tree is applied through the `repo` door: every item
  is made what the commit holds (a fork too — its edit is in the commit),
  a version whose content is the commit's already is stamped, what the
  commit no longer holds is retired, and a workflow, step, app or Concept
  page the author added here is taken as the package's when the commit
  holds it.
- **One name, one door.** While a package is open as a repo, no other door
  writes or removes it: a person's install of the same name, the distro's
  (a subscription, a served box) and `DELETE /packages/:publisher/:name`
  are 409 `package_repo_owned`. Close the repo, then uninstall it, to
  install that name from elsewhere. Bare items made here (`score` beside
  `acme/moon/score`) are not the package's and stay as they are; a package
  of the same name published from this strut is a catalog's and is not
  read.
- **The token** is the one for the repository's host ("Git credentials by
  host" above: `GITHUB_TOKEN` for github.com), the person's own first where
  actor secrets are kept, and reaches git only through its environment, for
  that host alone (`src/steps/lib/git/_shared.ts`);
  it is masked out of every error and never on file.
- **`package/commit`** (`src/steps/lib/package/commit.ts`): `{ package,
  message, branch?, pr? }`, run ONLY as a proposal an ADMIN accepted
  (`approver: "admin"`; a direct call is refused), its card saying where it
  pushes and what changed. With no `branch` it pushes STRAIGHT to the
  followed branch (unlike the HTTP Commit, whose default is a new branch):
  this server runs the edits already, so the branch others follow should
  hold them too. `pr: true`, or a fork, goes to a new branch with a pull
  request; a protected branch falls back to one (above). The applied card's
  `result.outcome` says where it went, and names a pull request still to
  merge. The door behind it checks the accepted record
  on disk for that very package, message, branch and `pr`. The `job`,
  `builder` and `orchestrator` seeds grant it and list it in `approve:`.
- **`package/commit-message`** (`src/steps/lib/package/commit-message.ts`):
  `{ package, message? }` → `{ package, message, changed }`. The agent
  that edits a repo's package saves the commit message for its edits on
  the record (`RepoView.message`), which the Commit panel starts from. It
  replaces the saved one (blank clears it); with no `message` it reads it.
  Nothing is pushed, so it is no proposal; the same seeds grant it.

**One publisher, two keys** (`plans/marketplace.md` §13). A card's `seq`
rule is per key, so one key cannot seal a catalog a fleet reads and
another the world reads. The key minted first is the FLEET key: it seals
the catalog above, the whole picture (every release, every channel), and
is what a subscription follows. The first **Make public** — `PUT
/packages/channels/public { package, digest, public: true }` — mints the
PUBLIC key and marks the channel; from then on a second catalog, sealed by
the public key and served at `GET /packages/catalog?public=1` with no
credential, lists the public channels and every release one holds or has
held (what was published stays published), and the archive route serves
those digests to anyone as `?public=1`. A channel goes private → public
only; a package has no visibility setting of its own, its releases are
public once a public channel holds them; a release that requires a package
no public channel holds may not go public (`catalog_private_requirement`).
The store shows what is Released: once `public` holds a package, each
release that goes onto `stable` (a Release, a roll back, a build published
there) moves `public` with it, in the same catalog. Only Make public puts a
package on the store.
The fleet card names the public key as `public`; the public card never
names the fleet key. On a swarm, mcp's `labAuth` hands a `?public=1` read
through as it does a `?t=` one, and strut judges it.

**A read token** opens two routes, as `?t=<token>`: `GET
/packages/catalog`, and `GET /packages/:publisher/:name/archive` for a
digest the catalog names (any other is a 404). It opens nothing else: no
run, no workflow, no launch. It is `strut-catalog.<claims>.<hmac>` (the
publisher key, the subscriber, the expiry), signed like a person token
under `STRUT_API_KEY` (else `STRUT_SECRET_KEY`), so rotating that secret
ends every one. A `?t=` this strut cannot vouch for is a 401 on those
routes whatever the gate's mode.

**Subscriptions** (`plans/marketplace.md` §12.1): this strut following
another's catalog by its KEY.

```jsonc
// PUT /packages/subscriptions/acme — the operator's write (hive's cron)
{
  "key": "47pjoycnsrfmxikm95jh13y88e8qnhzu5kungjpxyepgt7a8krpy",  // the publisher's GET /publisher
  "url": "https://central.example/lab",   // the base of the strut that serves the catalog
  "channel": "stable",                    // optional: none = each package's newest release not yanked
  "token": "strut-catalog.…"              // its POST /publisher/tokens; sent as ?t= to `url` alone
}
```

A SYNC runs on that `PUT`, at boot, every `STRUT_DISTRO_POLL_MINUTES`
(default 10; `0` = boot only), and on a ping:
1. It fetches the catalog, with `If-None-Match` on the one accepted.
2. It checks the catalog against the key and the last one accepted
   (`readCard`, above).
3. It fetches the archive of every release the channel holds, and of
   every package one requires that the catalog lists, into the cache by
   digest.
4. It installs the whole set as ONE install through the distro's door:
   §4's table item by item, no ask, all or nothing. Each item records
   `upstream.source.ref` `subscription:<id>`.
5. A package it installed that the channel no longer holds is uninstalled
   the same way, forks kept.

What it cannot apply leaves this strut on the release it applied last,
with `error` on the `GET`. A publisher pings every peer on file after a
publish and after a channel move.

`package` (`publisher/name`) narrows a catalog subscription to that one
package, and what it requires that the catalog lists. A channel that holds
none of it installs nothing for it and says so in `warnings` (`the channel
main holds no acme/tool`).

**Through a peer** (`plans/private-registry.md` §1): a subscription may name
a peer on file here (`PUT /peers/:id`) in place of `url` and `token`, as a
desktop follows the box it is linked to.

```jsonc
// PUT /packages/subscriptions/acme-tool — a person on their own desktop
{
  "peer": "acme",          // a peer id: its record says where the box is
  "channel": "main",       // optional, as above
  "package": "acme/tool",  // optional, as above
  "key": "47pj…"           // optional: read off the peer's GET /publisher when left out
}
```

The `PUT` reads the peer's `GET /publisher` and keeps its key on the
record. A `key` in the body must be the peer's, else 400
`subscription_invalid`. Every sync reads the peer's catalog and its
archives through the peer, with the subscription's person's own token for
that peer, else the box's (`peer-person-links.md`); the subscription keeps
no token, and the `GET` shows `peer` and no `token`. A peer whose record
changes address keeps its subscriptions. A peer no token reaches for that
person is 404 `peer_unknown` at the `PUT` and an `error` at a sync; a peer
that does not answer is 502 `subscription_unreachable`, one that answers
with an error 502 `subscription_refused`. A peer cannot ping a desktop it
does not know, so such a subscription moves on the poll and on `POST
/packages/subscriptions/:id/sync`.

```jsonc
// GET /packages/subscriptions → subscriptions[]
{
  "id": "acme", "key": "47pj…", "url": "https://central.example/lab", "channel": "stable", "token": true,
  "accepted": { "seq": 1792972800000000, "digest": "sha256:…", "at": "…" },   // the last catalog accepted
  "applied": { "seq": 1792972800000000, "digest": "sha256:…", "at": "…",
               "packages": [{ "package": "acme/linear", "version": "1.1.0", "digest": "sha256:…" }] },
  "checkedAt": "…", "error": "…",          // the last read, and what stopped it
  "warnings": [],
  "packages": [{ "package": "acme/linear", "version": "1.1.0", "digest": "sha256:…", "diverged": ["acme/linear/report"] }]
}
```

A subscription may follow a **git branch** instead (`plans/followed-repos.md`
§1): the package in a repository's folder, released by moving the branch.

```jsonc
// PUT /packages/subscriptions/pods — a host's first boot
{
  "ref": "git+https://github.com/stakwork/pods@stable#package"  // git+<repo>[@<branch>][#<folder>]; no @: the default branch
  // read with the token for its host (GITHUB_TOKEN for github.com); a public repo needs none
}
```

The branch is the channel. A SYNC of one (on the `PUT`, at boot, every
`STRUT_DISTRO_POLL_MINUTES`, and on `POST /packages/subscriptions/:id/sync`;
never on the publisher's ping) fetches the branch into git/checkout's bare
cache, as serve mode reads its ref, and reads the package at its commit into
the package cache — skipped while the commit is the one applied. A package
whose digest is the one applied installs nothing (`current`; the commit is
recorded). Any other goes in as ONE install through the distro's door, as
above, each version's `upstream` recording `subscription:<id>` and the
commit. An older commit goes in the same way, so a branch moved back is a
rollback. A package it installed under another name is uninstalled. A
failure — the remote does not answer, the token is refused, the install is
refused — keeps what is installed, with `error` on the `GET`. A tag or a
commit has nothing to follow: a full sha is refused at the `PUT`, and a tag
(or a short sha) at the first sync, `package_ref_not_found: … a
subscription follows a branch, not a tag or a commit`.

```jsonc
// GET /packages/subscriptions → subscriptions[]
{
  "id": "pods", "ref": "git+https://github.com/stakwork/pods@stable#package", "tokenSecret": "GITHUB_TOKEN",   // the secret that serves github.com
  "applied": { "ref": "git+…", "commit": "9531ac85…", "digest": "sha256:…", "at": "…",   // no seq: a branch has no catalog
               "packages": [{ "package": "stadeum/pods", "version": "0.1.0", "digest": "sha256:…" }] },
  "checkedAt": "…", "error": "…", "warnings": [],
  "packages": [{ "package": "stadeum/pods", "version": "0.1.0", "digest": "sha256:…", "diverged": [] }]
}
```

**The secrets gate** (`plans/followed-repos.md` §2), on every subscription,
`pk:` and `git+`: before a sync installs a package, it checks every secret
the package's `requires.secrets` names, as an install's `missing` does (the
deployment's secrets, which fall back to strut's environment). While one is
unset the package WAITS: nothing of it is installed (no step, workflow, app
or Concept page), one the subscription installed earlier is uninstalled
through the distro's door (what was edited here is kept), the `GET` shows
`waiting: { secrets: [...] }`, and the sync's status is `waiting`. In a
channel of several packages the gate is per package: one that requires a
waiting package of the channel waits too, and the rest go in (`result`). It
runs even when nothing moved, so the next sync after a secret is set installs
the package with no new release, and the next after one is removed takes it
out. `applied.packages` lists what went in, not what waits. A person's
install (`POST /packages/install`) is not gated: it installs and lists what
is missing. A person's subscription is gated on what its runs will read:
their own value, then the deployment's, then the environment.

**Whose a subscription is** (stadeum `plans/software.md` §5, item 15). The
`PUT`'s actor — the person a session or a person token names, or the
`x-strut-actor` beside the deployment key — is recorded as its `actor`; the
body never names one (400). Every release such a subscription applies goes
in as that person's own install would: they own each workflow it adds, so
its package's schedules run as them (`runsAs`, "Automations" above), and a
workflow already here keeps its owner, an admin's choice included. Its git
branch is read with that person's OWN value of the secret that serves its
host (`PUT /actors/:actor/secrets/:name`, the name the `GET` shows as
`tokenSecret`) and nothing else: a deployment value of the same name is never sent, and a private
repository with none fails with `package_repo_denied: … — this subscription
is <actor>'s, and is read with their own <NAME> alone (never the
deployment's), which they have not set: …`. To hand a subscription to
another person, they `PUT` it again (the same body): the next read is
theirs, and so is what later releases add; the workflows already here move
only when an admin gives them an owner. A subscription nobody made (the
deployment key with no actor, a first boot, the operator's distro) has no
`actor`: what it installs has no owner, so its schedules launch nothing
until an admin gives their workflows one, and its branch is read with the
deployment's value, as before.

```jsonc
// PUT /packages/subscriptions/code — by stadeum-ui, for the admin who set up GitHub
// Authorization: Bearer <STRUT_API_KEY>
// x-strut-actor: <the admin's actor>
{ "ref": "git+https://github.com/stakwork/stadeum-github@stable#package" }
// GET /packages/subscriptions → subscriptions[]
{ "id": "code", "ref": "git+…", "tokenSecret": "GITHUB_TOKEN", "actor": "evan", "applied": { "…": "…" }, "packages": [ "…" ] }
```

```jsonc
// POST /packages/subscriptions/pods/sync, with PODS_URL and PODS_TOKEN unset
{ "id": "pods", "status": "waiting", "from": "9531ac85…", "to": "9531ac85…", "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] } }
// GET /packages/subscriptions → subscriptions[]
{
  "id": "pods", "ref": "git+https://github.com/stakwork/pods@stable#package", "tokenSecret": "GITHUB_TOKEN",
  "applied": { "ref": "git+…", "commit": "9531ac85…", "digest": "sha256:…", "at": "…", "packages": [] },   // read, nothing went in
  "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] },
  "checkedAt": "…", "warnings": [],
  "packages": []   // what is left here: an item edited here before it went out
}
```

**Bundles** (stadeum `plans/software.md` §3.3, §5 item 5). A bundle is a
package whose `strut.yaml` lists other packages by the branch each is
followed at, with no digest, and holds nothing else:

```yaml
# strut.yaml of stakwork/strut-software
package: stadeum/software
version: 0.1.0
description: GitHub, the box's repositories, and a pod for every coding job
bundle:
  - git+https://github.com/stakwork/strut-github@stable
  - git+https://github.com/stakwork/strut-pods@stable
  - git+https://github.com/stakwork/strut-code@stable
```

Each entry is a `git+<repo>[@<branch>][#<folder>]` ref that names a branch,
one repository folder once. A bundle has no folders (`workflows/`,
`steps/`, …) and no `requires`, `job`, `provides` or `schedules`: `400
bad_package` naming each, as for an entry that is not `git+`, a full commit
sha, a folder listed twice or an empty list. An older strut refuses the
`bundle` key. Nothing installs a bundle: `POST /packages/install` (and the
boot list, serve mode, a `requires.packages` pin) answers `400
package_is_bundle: … subscribe to its repository`.

A subscription to the bundle's repository follows each package it lists as
a PART: a subscription to that ref alone in all but its record. It is read
on its own branch, with its own secrets gate and its own error, installed
as `subscription:<part id>`, and it belongs to the bundle's person: they
own what it installs, its schedules run as them, and its repository is read
with their own token for its host. Every sync of the bundle syncs every
part, so a part moves when its own branch does, with no release of the
bundle, and one that waits or fails holds back no other. The bundle's
`checkedAt` moves once every part is read. A release of the
bundle that adds a ref starts a part; one that drops a ref stops its part
as `DELETE ?uninstall=1` stops a subscription (what it installed goes,
forks kept). A part's id is `<id>/<repo name>-<8 hex>`, the same for that
repository folder at any branch, so a release that moves a part to another
branch updates it in place. A listed package that is itself a bundle fails
its part: `package_is_bundle: … a bundle lists packages, not bundles`.

```jsonc
// PUT /packages/subscriptions/software — the admin who clicked Software
// x-strut-actor: <the admin's actor>
{ "ref": "git+https://github.com/stakwork/strut-software@stable" }

// POST /packages/subscriptions/software/sync, with PODS_URL unset and strut-code's read refused
{
  "id": "software", "status": "error", "from": "4be1…", "to": "4be1…",     // the most pressing; the bundle's own commits, no `error`: it was read
  "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] },                    // its parts', together
  "parts": [
    { "id": "software/strut-github-1c9e04aa", "status": "current", "from": "77a0…", "to": "77a0…" },
    { "id": "software/strut-pods-5d21b0f3", "status": "waiting", "from": "9531…", "to": "9531…", "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] } },
    { "id": "software/strut-code-e0b7d2c1", "status": "error", "from": "02f4…", "error": "package_repo_denied: …" }
  ]
}

// GET /packages/subscriptions → subscriptions[]: the bundle, never its parts beside it
{
  "id": "software", "ref": "git+https://github.com/stakwork/strut-software@stable", "tokenSecret": "GITHUB_TOKEN", "actor": "evan",
  "applied": { "ref": "git+…", "commit": "4be1…", "digest": "sha256:…", "at": "…", "packages": [],   // nothing of the bundle is installed
               "bundle": { "package": "stadeum/software", "version": "0.1.0", "refs": ["git+…strut-github@stable", "git+…strut-pods@stable", "git+…strut-code@stable"] } },
  "checkedAt": "…", "warnings": [],
  "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] },   // its parts' waits and holds, together
  "packages": [                                          // every part's packages, together
    { "package": "stadeum/github", "version": "0.1.0", "digest": "sha256:…", "diverged": [] },
    { "package": "stadeum/code", "version": "0.3.0", "digest": "sha256:…", "diverged": [] }
  ],
  "parts": [   // in the bundle's order, each as a subscription to its ref alone reports
    { "id": "software/strut-github-1c9e04aa", "ref": "git+https://github.com/stakwork/strut-github@stable", "tokenSecret": "GITHUB_TOKEN", "actor": "evan",
      "applied": { "ref": "git+…", "commit": "77a0…", "digest": "sha256:…", "at": "…", "packages": [{ "package": "stadeum/github", "version": "0.1.0", "digest": "sha256:…" }] },
      "checkedAt": "…", "warnings": [], "packages": [{ "package": "stadeum/github", "version": "0.1.0", "digest": "sha256:…", "diverged": [] }] },
    { "id": "software/strut-pods-5d21b0f3", "ref": "git+https://github.com/stakwork/strut-pods@stable", "tokenSecret": "GITHUB_TOKEN", "actor": "evan",
      "applied": { "ref": "git+…", "commit": "9531…", "digest": "sha256:…", "at": "…", "packages": [] },
      "waiting": { "secrets": ["PODS_TOKEN", "PODS_URL"] }, "checkedAt": "…", "packages": [] },
    { "id": "software/strut-code-e0b7d2c1", "ref": "git+https://github.com/stakwork/strut-code@stable", "tokenSecret": "GITHUB_TOKEN", "actor": "evan",
      "applied": { "…": "…" }, "checkedAt": "…", "error": "package_repo_denied: …",   // its own last error; what it installed stays
      "packages": [{ "package": "stadeum/code", "version": "0.3.0", "digest": "sha256:…", "diverged": [] }] }
  ]
}
```

Stopping it is `DELETE /packages/subscriptions/software[?uninstall=1]`,
the rule of every subscription: the parts stop with it; with
`uninstall=1` everything any part installed goes (forks kept), and
without it stays as it is, followed by nothing, until a subscription takes
it (the same `PUT` again gets the same parts back). A package installed
under `subscription:software/…` names its part; the part is in the
bundle's `parts` by that id.

**One package, one subscription.** A package another subscription here
holds — its `source.ref` on `GET /packages` is `subscription:<x>`, `x` a
subscription on file or a part of one — is left to it: a subscription that
also lists it (a bundle's part, a channel, a branch) installs and removes
nothing of it, and says `held: [{ package, by: "subscription:<x>" }]` and
status `held` until that one lets go (it is deleted, or its release drops
the package); its next sync then takes it. A package nobody follows — a
person's install, the boot list, one a subscription since deleted left
here — a subscription takes, as it always has: from that sync on it is the
distro's, recorded as that subscription's, and updated by it.

## 17. The public view — what anyone may read (`plans/public-surface.md`)

A person chooses what this strut server shows anyone, live and read-only —
its PUBLIC VIEW (not a copy: nothing is copied or versioned, and the
Packages tab's **Make public** is the package catalog's, §16):
Concept roots (each root and every page under it by `PARENT_OF`),
workflows (with or without their runs), steps, node types, and apps — and
what anyone may RUN, free or priced in dollars (`runnable`,
`plans/paid-runs.md` §2; a workflow launches through §17.4, a step is
called through §17.7, a priced one paid from a credit token, §17.5).
Everything else stays behind the key. The record is one file,
`<dataDir>/public.json` (`src/public-surface.ts`); nothing public until
someone puts it there. The UI's door is the topbar's **Publish** dialog, its
**Public view** tab (beside **Packages**).

### 17.1 The record — `/public-view` (a person, behind the key)

| Route | |
| --- | --- |
| `GET /public-view` | `{ surface, missing }` — the record as kept, and what it names that this server does not hold |
| `PUT /public-view` | replace the record (body below); `{ surface, missing, held? }`. Every index this server asked to list it (`/publisher/listings`) is pinged after a save, so its store reads the view again within a minute (`plans/public-view-listing.md` §6) |
| `GET /public-view/needs?app=<name>[&version=<v>]` \| `?workflow=<name>` | what adding it brings along, for the dialog to pre-check (`src/public-view.ts`): an app at `version`, else at the version live now — the lines `app/make-public`'s card lists. A worker's step (`task/*`) is no line: a signed-in worker calls it whatever is ticked. `app.noAccount: true` when the version declares no account widget (`account: { style: none }`), which the card says ("Account button: Hidden…") |
| `GET /public-view/runnable?workflow=<name>` \| `?step=<type>` | what the "anyone can run it" box shows: what it can do, what its runs here cost, and what the save will ask (below) |

```json
{
  "concepts": ["Law"],
  "workflows": [{ "name": "openlaw-run", "runs": true }, { "name": "harvey-lab-run" }],
  "steps": ["openlaw/list-tasks"],
  "types": [],
  "apps": [{ "name": "openlaw-benchmarks", "reads": ["openlaw/runs"], "domains": ["openlaw.ai"] }],
  "runnable": [
    { "kind": "workflow", "name": "cve/scan", "dailyCapUsd": 5 },
    { "kind": "workflow", "name": "voxel/character", "base": 0.1, "markup": 1.2, "capUsd": 5, "results": "run" },
    { "kind": "step", "name": "cve/lookup", "base": 0.01 }
  ]
}
```

Every list is optional; the body REPLACES the record. `visitors: {
signIn, visitorKey?, limits? }` (optional) is who may SIGN IN to the public
apps (§13.2): the methods (`key`, `ticket`, `lnurl`, `nostr`, `sphinx`), `domain` for
a child key per domain, and `{ writesPerDay?, launchesPerDay? }` over
strut's defaults. Absent, the methods are `[sphinx]` once an app is public;
`signIn: []` is no sign-in (kept as written, since absent is the default),
and a record that says exactly the default is kept as absent. `runs: true` makes a
workflow's runs public whole: their input, outputs, agents' transcripts
and files. An app's `reads` are the granted steps its page may call beyond
runs and the graph (§17.3). A peer's request is a `403`, a malformed body
a `400`. What the record names that this server does not hold is reported,
never refused. On a served box (§21) the record is the package's
`serve.yaml`'s, written at every deploy, and `PUT` is a `409 { error:
"serve_owned: …" }` naming the file. An app ADDED by this save that follows latest is HELD at the
version it shows (`held: [{ app, version, release } | { app, error }]`, as
pinning holds, §14.5): a later publish is a draft until a person moves the
release.

```json
{ "surface": { … }, "missing": { "workflows": [], "steps": [], "concepts": [], "apps": [] }, "held": [{ "app": "openlaw-benchmarks", "version": "v7", "release": "r3" }] }
```

**An agent's ask** (`app/make-public`, ruled 2026-11-13): the builder job
or the assistant may ASK to add an app; only an ADMIN's yes adds it (§12,
`approver: "admin"`). The card is for an admin who is not technical:
`Put "<title>" online`, actions "Put it online" / "Don't", and a line:
whether it is online already and how much else it shows (a count by kind).
In place (`danger`, §12): a yes that would fail, runs a stranger reads
whole or an outside service the page calls with this server's credentials
(**Anyone with the link reads**), and no sign-in. Under Details: **Who can
use it** (how they sign in, with which key), the app and the version live
when it was asked (pinned on the record), the hold (and a live version
that moves), and every line `GET /public-view/needs` pre-checks with what
it exposes. Asked again for an app whose card still waits in
the same thread (the build asked, then the assistant), the new card
replaces it (`replaces`, §12), so the person sees one. The yes
writes through `PUT`'s own save (`savePublicView`, the same checks, a served
box's `409 serve_owned:`): the record as it was plus the pre-checked lines
— nothing taken out, `visitors` as it was (absent: `[sphinx]` with the root
key) — and the app HELD at that version, even when it is in the view
already or a later version is live; a hold that fails (`hold_failed:`)
writes nothing. The step answers `{ app, version, added: { workflows,
steps, reads, concepts }, signIn }`.

**`runnable`** (`plans/paid-runs.md` §2): what anyone may START, a workflow
or a step, independent of `workflows` and `steps` — an item may be run by
anyone without its definition or its runs being shown. One pricing rule,
`charge = base + markup × what the run cost`, in dollars:

| Field | |
| --- | --- |
| `kind`, `name` | `workflow` and its name, or `step` and its type |
| `base` | dollars a run or call; 0 when absent |
| `markup` | times what the run cost; 0 when absent (1 charges exactly the cost) |
| `capUsd` | the most one run may spend, above 0; required with a markup. Left out on an item with a daily cap, a run may spend what is left of the day |
| `dailyCapUsd` | the spend the owner carries per UTC day, above 0 |
| `results` | a workflow's: what its launcher reads, `output` (the default) or the whole `run` |
| `attachments` | a workflow's: `true` lets a launch carry files — `attachments: [{ name, mediaType?, data }]` (base64 or a data URL), the chat's caps (10 files, 5 MB an image), within the 15 MB of files a stranger's launch carries, inline or sent in parts (`PUBLIC_RUN_FILES_MAX_BYTES`) — saved under the run's artifacts as `attachments/<name>` and put on each agent step's prompt. Off when absent: a stranger's files are kept only where the owner said so |
| `budget` | a workflow's: the field of its `input:` block that is the LAUNCHER's budget, a number in dollars. That launch's cap is the number sent, above 0 and at most `capUsd` (required with it), so the reserve set aside and the invoice follow the launch: `base + markup × budget` (`plans/visitor-tasks.md` §3). Nothing new is sent: the field rides in `input` |

Base and markup both 0 is free. The RESERVE a run needs is derived, never
set: `base + markup × capUsd`, or with a `budget` `base + markup ×` the
budget its launch names. Changing the list publishes no version.
`missing` reports a runnable workflow or step that is not here, like any
other. The save checks every item, and refuses with a `400` naming each one
it refuses (`{ error, problems: [...] }`, `error` the problems joined by
`; `), writing nothing:

- it exists and is not sealed, and a workflow's closure reaches nothing
  sealed (a subflow's grader, a `meta/*` grant);
- a step is not `agent`, `llm`, `exec`, `acp/prompt`, `graph/walk` (a
  stranger runs one inside a workflow: the workflow is the unit of spend),
  `meta/*`, nor one of the runner's containers, `subflow`, `loop`,
  `foreach`, `if` (a stranger's config would choose what they run), nor one
  whose config names a secret — a `secretsEnv`, `tokenSecret`,
  `storageStateSecret` or `secrets` field (`git/*`, `browser/open`,
  `http/verify`): a stranger would choose which secret it reads;
- a step is not `human` (a tool's call answers at once), and a workflow
  whose closure reaches `human` is priced, with a `capUsd`: its people are
  paid out of what the run sets aside (below, "A run that asks a person"),
  and a free public run cannot wait (`park_refused:`);
- a `budget` names a field of the workflow's `input:` block that is a
  `number`, on an item with a `capUsd`;
- a workflow declares an `input:` block (§2);
- a `markup` has a `capUsd`;
- a priced item has a wallet (§18, or the host's own `services.lightning`);
- a workflow whose closure calls a model (`agent`, `llm`, `acp/prompt`,
  `graph/walk`, or a closure strut cannot read in full) has someone to pay for a stranger's
  run — its owner, or the host's `createStrut({ publicRuns: { principal } })`
  — and, when it is free, a `dailyCapUsd`;
- every number is finite and not negative.

`GET /public-view/runnable` answers, for the dialog's third box:

```json
{
  "kind": "workflow", "name": "cve/summarize",
  "can": { "spends": true, "acts": false, "code": false },
  "costs": { "days": 30, "runs": 5, "measured": 5, "average": 0.264, "highest": 0.58 },
  "input": true, "owner": "tom-1", "wallet": false, "gateway": false
}
```

`can` is the store's chips over the live closure (`spends`: a model call;
`acts`: a step with `effect: "write"`; `code`: `exec`, a custom step, or an
agent that has `bash`); a closure strut cannot read in full is all three.
`costs` is what its runs on this server cost over the last 30 days, in
dollars, from run summaries (`RunSummary.totals`): `runs` counts every run
in the window, `average` and `highest` are over the newest 200 finished
(`measured`). A step's are its KEPT runs (`step:<type>`: a `run_step` with
claims or `keep`, an app's writes); a step called inside a workflow counts
as the workflow's, so most steps show none. `input` (a workflow's) says
whether it declares an `input:` block; `owner` is the workflow's, `principal`
the host's; `wallet` whether one is set; `gateway` whether model calls go
through the Mothership's gateway, which stops a run at its cap. `404` for
an item not here.

`needs` answers with every line pre-checked or not, each with what it
shows anyone (`note`):

```json
{
  "app": { "name": "bench", "version": "v3", "title": "Bench" },
  "workflows": [{ "name": "openlaw-run", "runs": true, "checked": true, "note": "…" }],
  "steps": [{ "name": "openlaw/_shared-user", "checked": true, "note": "…" }],
  "reads": [{ "name": "sheets/get-values", "checked": false, "note": "calls Google Sheets with this server's credentials: …" }],
  "concepts": [{ "name": "Law", "pages": 27, "from": ["openlaw-run"], "checked": true, "note": "…" }],
  "perRun": ["job: a Concept named per run ({{ input.kind }})"]
}
```

An app brings the workflows it grants (with their runs: the page reads
them), the custom steps those workflows and their subflows run, its granted
reads (pre-checked when the step declares `effect: "read"`), and the
Concept roots its workflows read with `context/concept { name }` — a
literal, or `{{ params.X }}` off the flow's params; a name from the input is
`perRun`. A workflow alone brings its steps and roots, its runs unchecked.

### 17.2 The reads — `GET /public/*` (anyone)

Served from the record alone, whatever the gate's mode: a host's gate in
front of an unkeyed strut (mcp's `/lab`) passes the prefix by path — the
package exports `PUBLIC_PATH` for the reads and `PUBLIC_POST` for the POSTs
anyone may make (`/public/mcp`, a launch and its cancel, a tool's call,
`/public/credit` and its `claim`), the very patterns strut's own gate
opens. Each
answer carries `access-control-allow-origin: *` (a preflight is answered
too) and no cookie; each visitor address may make 1200 requests a minute
(`429` past it). The visitor address is the socket's peer; only when that
peer is a TRUSTED proxy is `x-forwarded-for` read, from the right, and the
first hop that is not a trusted proxy is the visitor (every hop trusted:
the leftmost). Trusted by default: loopback, link-local and private
addresses; `STRUT_TRUSTED_PROXIES` (comma-separated IPs and CIDRs, or
`none`; `createStrut({ trustedProxies })`) replaces the set
(`src/visitor-address.ts`). Paths
and shapes mirror the private routes, minus what a visitor never reads:
who launched, owns or changed a thing, schedules, the job and conversation
a run belonged to, callback and MCP origins. Anything not on the record is
a `404`, as if it were not there.

| Route | Answer |
| --- | --- |
| `GET /public` | `{ host: { remote: 1 }, workflows: [{ name, activeVersion, versions, description?, category?, runs }], steps: [{ type, source, description?, effect? }], concepts: [{ name, description?, pages }], types, apps: [{ name }], runnable: [{ kind, name, description?, base, markup, capUsd, reserve, results, attachments?, input, recent: { days, runs, average, charged, daily }, total: { runs, charged } }], sales? }` — the roots, with how many pages each holds; what anyone may run (below): `recent` the last 30 days from the ledger's rollups (`daily` the runs per UTC day, oldest first), `total` every run all time and what they were charged, in dollars; `sales`, once anything here is priced, what this server was paid for credit in sats: `{ sats, recent: { days, sats, daily } }` (credit is bought per server, so sats are the server's number and dollars an item's) |
| `GET /llms.txt` | the same as ONE markdown page for an agent that fetches URLs (§17.8); not under `/public`, open the same way |
| `GET /public/workflows[?q=]` | the public workflows, as above |
| `GET /public/workflows/:name` | `{ name, active, category?, runs, versions: { vN: { createdAt, description?, hash, source? } } }` |
| `GET /public/workflows/:name/versions` | `{ active, versions: [{ version, createdAt, description?, source? }] }` newest first |
| `GET /public/workflows/:name/flow[?version=]` | `{ name, steps, input?, params?, sealed?, peer? }` (§2) |
| `GET /public/workflows/:name/:version` | the version's YAML (`text/yaml`) |
| `GET /public/workflows/:name/runs[?limit=&before=]` | with `runs: true`: a page of summaries (§5.1) |
| `GET /public/workflows/:name/runs/:runId` | the summary, or the partial one of a run in flight (§5.2); with a run token, the launcher's view (§17.4) |
| `GET /public/workflows/:name/runs/:runId/events` | the events (§5.3); an agent session is a `transcript` link under `/public` |
| `GET /public/workflows/:name/runs/:runId/transcripts/<step path>` | that session's messages (never `?full=1`: a thread's earlier turns may be another run's) |
| `GET /public/workflows/:name/runs/:runId/files[/<path>]` | the run's own files (its artifacts directory; a job's directory is not public), served sandboxed like `/artifacts/:runId` (§5), no script |
| `GET /public/steps` | `[{ type, source, description?, effect? }]` |
| `GET /public/steps/:type/schema` | `{ type, description?, effect?, secrets?, fields, output }` — `secrets` are names |
| `GET /public/steps/:type/source` | `{ type, source, origin, helpers: [{ name, source }] }` — the `_`-prefixed files its relative imports reach |
| `GET /public/steps/:type/versions`, `/version/:version` | as `/steps/:type/…` (§8) |
| `GET /public/concepts[?q=]` | `{ concepts: [{ ref_id, name, description?, parent?, root }] }` — every page of every public tree, roots first; `q` words must each hit the name or description |
| `GET /public/concepts/:name` | `{ ref_id, name, properties, parent?, root, children: [{ name, description? }] }` — `properties.docs` is the page |
| `GET /public/graph/nodes/:ref_id` | as `/graph/nodes/:ref_id` (§9), for a VISIBLE node |
| `GET /public/apps` | `[{ name, version, title, description?, icon?, permissions?, resourceDomains?, wallet?, account?, link, peelLink }]` — each at the version the public view serves; `link` the visitor's page (`<base>/?app=<name>&solo=1&public=1`, base `STRUT_PUBLIC_URL`, else the request's origin with `x-forwarded-host` / `-proto` / `-prefix`), `peelLink` the same opened in Peel (`peel://open?url=<link, percent-encoded>`); `account` where the visitor's host draws its account widget by default (`app.yaml`'s `account: { corner, style }`, defaults filled; `style: "none"`: the host draws no widget over this app, which draws its own sign-out and wallet); `permissions` what its frame is granted beyond every app's (as `dist/build.json` says); `resourceDomains` the hosts its pictures may come from (`app.yaml`'s `csp.resourceDomains`, as `dist/build.json` says), from which a visitor's host loads a picture for the page when asked; `wallet` the wallet connection the version requests (its `dist/build.json`'s, `app.yaml`'s `wallet:`), which a visitor's host offers the person's wallet on (specs/WALLET.md §1.1). Nothing else of the build |
| `GET /public/apps/:name` | one of them (an old name answers for the new one; `strut/tasks` out of the view, for the box's worker page, §14.16) |
| `GET /public/apps/:name/document` | the page: that version's `dist/index.html` with a VISITOR's identity in `<meta name="strut-app-token">` and `<meta name="strut-public-view" content="1">` beside it; its policy's `img-src` takes this server's file links (`<base>/public/files/`), named in `<meta name="strut-files">` |
| `GET /public/files/<runId>/<path>?u=&t=[&size=small]` | one run file by a FILE LINK a step handed out (`ctx.services.fileLinks`, docs/public.md "src/file-links.ts"): the file, sandboxed as `/artifacts` serves it, `cache-control: private, max-age=<until it runs out>`; `size=small`, a picture's JPEG at most 360 px on its longest side. A link opens its one file for 48 to 96 hours; refused, run out or forged: `404`. Its reads count against the run's own budget (2400 a minute), not the visitor's |
| `GET /public/domain?domain=<host>` | `{ app }` when a public app lists the host in its `domains` (§17.1; a name in any case), else `404 { error }`. What a proxy in front asks before it fetches a certificate for a name it was never configured with: Caddy's on-demand TLS calls its `ask` URL with `?domain=<name>` and goes on only on a 2xx (a Stadeum box's Caddy does). A listed host's `/` is that app alone (`plans/public-surface.md` §9) |
| `GET /public/brand[?app=]` | `{ styles }`: the brand's look (§14.12), what strut's host hands a visitor's page; `styles: null` when `app` is in `unbranded` (stripping any `@...` suffix). Never exposes `brand.name` (that rides in each document) or `unbranded` |
| `GET /public/join` | a worker invite's page (`text/html`, §22 "Inviting a worker"): static, whatever the record holds, but for the server's name ("‹name› invites you", HTML-escaped; "You're invited" with none, §14.12) and the worker's language: English or Spanish ("‹name› te invita", "Tienes una invitación"), from `?lang=` on the link, else the `join_lang` cookie, else the first tag of `Accept-Language`, else English (`Vary: Accept-Language, Cookie`). The page is an invitation card (the employer's initial, "Invite", the heading, a ticket meta row) with a two-button switcher, "English · Español", top right: a click sets `join_lang` (`Path=/public/join`, a year) and reloads with `?lang=`, the `#` invite kept. Its script reads the invite after `#` — which no browser sends — and on Android links the one "Open in Peel" button to `intent://?<invite>#Intent;scheme=sphinx.chat;package=com.sphinx.peel;S.browser_fallback_url=<the newest APK on stakwork/peel-android's releases, percent-encoded>;end`, and a tap on it also copies `sphinx.chat://?<invite>` to the clipboard, where a Peel installed after it finds the invite; on an iPhone/iPad it shows "Get Peel" (TestFlight) and "Open in Peel" (`peel://join?<invite>`), both copying the same clipboard text; anywhere else it says to open the link on a phone and draws a QR code of its own URL. A CSP allows its own inline script by hash, `/public/join/qrcode.js` and GitHub's release lookup alone |
| `GET /public/join/qrcode.js` | qrcode-generator's browser build, for that page |

`host` says what another strut UI may do with this view: `remote` (a
version, 1 today) — its public apps may be hosted by any strut UI, its `POST
/public/mcp` answering such a page across origins (§17.9). A strut from
before it says nothing, and cannot be hosted that way.

`runnable` lists every item of the record's `runnable` that is here and
not sealed, whether or not its definition is public (its YAML is never
shown there): prices in dollars, `capUsd` null when the item sets none,
`reserve` the credit a run needs to start (`base + markup × capUsd`; the
most, on an item with `budget`, the input field a launch names its own
budget in),
`results` `output` unless the item says `run`, `attachments: true` on a
workflow whose launch takes files, `input` the workflow's
`input:` block or the step's input JSON Schema (draft 2020-12, the input
view: a field with a default is not `required`; what §17.7's `config` is
built from), `recent` the ledger's
last 30 days for it (`{ days, runs, average, charged, daily }`: public runs,
the average and the total charge in dollars, and the runs on each UTC day,
oldest first, today last), and `total` every run of it here, all time, and
what they were charged (`{ runs, charged }`: the ledger's rollups, which
nothing deletes). `sales`, present once anything here is priced, is what
this server was paid for credit, in sats: `{ sats, recent: { days, sats,
daily } }` — credit is bought per server, not per item.

The run routes (`…/runs/:runId`, `/events`, `/transcripts/…`, `/files…`)
also answer a launcher's RUN TOKEN for a public run of theirs whose
workflow's runs are not public (§17.4).

A node is visible when it is a Concept under a public root, a node a run
of a workflow with public runs NAMED (its steps' `step.end.nodes`; another
strut's refs never), or a node of a public type. An edge is visible when
both ends are. The trees are walked live, at most every 30 s.

### 17.3 A public app — `POST /public/mcp` (anyone)

strut's UI hosts a visitor's page at `?app=<name>&solo=1&public=1`: the
document from §17.2, framed as for any app (§14.3), its tools/call relayed to
`POST /public/mcp` with no credential. Another strut server's public app is
hosted the same way by ANY strut UI, `?app=<name>&public=1&from=<base>`
(§17.9). For a page the door serves
`step_run` (app-only, as on `/mcp`, §14.1); beside it, a model sees an
agent's five tools (§17.8). Its `app` argument must be the VISITOR's
identity the public document carries — `app:<name>@<vN>.<token>`, the
token signed over `public-app:<name>@<vN>` (`publicAppIdentity`, auth.ts),
which opens this door for that app and nothing else: never `/mcp`, never a
file route's `?t=`; the private identity opens nothing here. Each call is
checked against the app's grants as always, then against the public view
(`visitorRefusal`, src/public-surface.ts), every refusal a sentence a page
can show:

| Call | |
| --- | --- |
| an app not in the public view, or another version than the one it serves | refused |
| `run/list`, `get`, `events`, `transcript`, `files`, `provenance` | a workflow in the public view WITH its runs; `run/workflow` one in it at all; `run/transcript { full }` refused; a job run's files refused |
| the same on a workflow anyone may RUN (§17.4) whose runs are not public | the runs THIS VISIT launched (§17.6), as far as the item's `results` lets its launcher: `output` — `run/get` (the summary's run, status, input, output, totals, error message, declared artifacts), `run/list`, and `run/files` of the files its output declares; `run` — all of them. `run/workflow` is its name, description and `input:` block alone |
| `run/launch` | a workflow anyone may run (`runnable`) that the app grants: through the public launcher (§17.6) |
| `graph/graph-get`, `graph-get-batched`, `graph-search`, `graph-neighbors`, `graph-edges` | through a reader that sees only visible nodes (§17.2) |
| `run/launch` of anything else, `run/cancel`, `job/*`, `app/*` (state and error reports included), any other `graph/*` | refused: a visitor starts only what a person made runnable, and keeps nothing |
| anything else granted | only when the app's `reads` name it |

The step runs with NO actor and a bag of reads alone: `http`, `secrets`
(the deployment's, for a read a person ticked), the graph's filtered reader
(no writers, no raw query), and the runs capability held to the public view
(records without actor, principal, job, `startedBy`, callback or MCP
origin; a deliverable's link rewritten under `/public`). Nothing else is on
it, so a step that reaches for a write, a shell or a file fails naming it,
and nothing is kept as a run. The visitor's address counts against §17.2's
budget, and the app's usage (§14.6) counts the call under `visitor <address>`.
In the page, the kit's `useHost().public` is true (it reads the meta), so it
disables what would only fail (it never hides it), and `useHost().runnable`
lists the granted workflows a visitor may start, under the names the app
grants them by, and `useHost().results` what a visitor reads of the runs it
launched of each (`output` or `run`, the item's `results`) — the document's
second meta, `<meta name="strut-public-runnable"
content='[{"name":"fortune","results":"output"}]'>`, written as it is served
(absent when there are none). A page shows a visitor's own run of an
`output` item with `useRun` and the declared files: `useRunEvents`,
`useWorkProducts` and a run timeline are refused there. strut/views' `LaunchForm`
renders a runnable workflow's form enabled (with a line saying a priced run
asks for payment first), anything else with every control off and a line
saying runs are started by the people who keep the server; Cancel is off
for a visitor either way.

### 17.4 A public run — `POST /public/workflows/:name/run` (anyone)

What anyone may START (`plans/paid-runs.md` §3, §6, §7; `src/public-runs.ts`):
a workflow in the record's `runnable` (§17.1). A free launch carries no
credential — an API key or a member's session sent is ignored; a PRICED one carries a
CREDIT TOKEN, `Authorization: L402 <macaroon>:<preimage>` (§17.5) — and
answers with a RUN TOKEN, the launcher's receipt for that one run. Open by
name in the gate, like `POST /public/mcp`, whatever its mode; CORS as §17.2
(a preflight allows `authorization`; `WWW-Authenticate` and `Retry-After`
are exposed to a browser's script).

| Route | |
| --- | --- |
| `POST /public/workflows/:name/run` | `{ input?, key?, attachments? }` (`attachments` only where the item says `attachments: true`; the body is 256 KB, and up to 15 MB of files more with them) → `202 { runId, token, credit? }` (`existing: true` when `key` named a run of this caller's: one in flight, or — with a credit token — any run that token and key launched); priced with no token, or one short: `402` (§17.5) |
| `GET /public/workflows/:name/runs/:runId` | with the run token (`?t=` or `Authorization: Bearer`): the launcher's view; `?wait=<s>` holds while the run is in flight, at most 55 s |
| `POST /public/workflows/:name/runs/:runId/cancel` | with the run token: cancels that run and the runs it started; `202 { ok, runId, state }`, `409` when it already ended |

**A run that asks a person** (`plans/visitor-tasks.md`). A PRICED workflow
whose steps include `human` makes its tasks out of what its launch set
aside, and waits for its workers: the launcher pays the people it asks.

- The run reads `status: "waiting"` while a task is open: never `charged`,
  never `charge_pending`. `?wait=` holds across it. A waiting run holds no
  slot of the server's public runs in flight; its hold stays open; the
  same credit token and `key` return it.
- Before a task is made, its type's pay (in dollars at the rate then) is
  counted against the run's cap: the item's `capUsd`, or the launch's
  `budget`. One that does not fit fails its step `refused:` and makes
  nothing, so a run never owes its workers more than it set aside.
- Such a run asks ONE worker a task (`copies` above 1 is `refused:`), and
  never a type that pays on a later OK (`payOn: "ok"`). Several answers are
  several tasks: a `foreach` over a count.
- Its end charges `base + markup ×` what it cost, where the cost counts
  every answer that was paid, whether or not the run had woken to it. A run
  that fails or is cancelled closes the tasks it still had open first.
- The launcher's cancel works while it waits: the open tasks are cancelled,
  the answers already paid are charged.
- A FREE public run, a run a public run started, and a peer's launch with
  no person's credential still ask nobody.

A launch is checked in this order, each step answering before the next
costs anything:

1. **The address's budget**, 60 launches a minute (beside §17.2's 1200
   requests), `429` past it.
2. **The item**: a workflow not in `runnable` (or sealed since) is `404`.
3. **The drain** (§8.1): `503` with `Retry-After`.
4. **The body**, at most 256 KB (`413`): a JSON object with `input` and
   `key` alone — `params`, `job`, `callback`, `attachments`, `settings` or
   anything else is a `400` naming it — and `input` validated against the
   workflow's `input:` block (`400`). `key` is 1 to 200 characters. A
   workflow disabled, or one whose active version no longer declares an
   `input:` block, is `409`.
5. **The caps**, `429` with `Retry-After`: the server's limit on public runs
   in flight (`STRUT_PUBLIC_RUNS_MAX`, 10 by default; `Retry-After: 30`),
   then the item's `dailyCapUsd`: once today's cost of its public runs (UTC,
   from the ledger) reaches it, a `429` with `Retry-After` until midnight
   UTC. Runs in flight are not counted against it, so as many start at once
   as the server's limit lets, and the day may end over the cap by what
   those still running spend. The check and counting the new run are one
   step, so launches at once never pass the server's limit together. A `key` this caller sent
   for a run still in flight returns that run, before any cap: the caller
   is the credit token on a paid launch, else the signed-in visitor (below),
   else the address.
6. **The price** (§17.5): a free item goes on. A priced one reads the
   credit token BEFORE the caps — what it may be used for is known without
   the wallet: a token that does not verify is `401 invalid_token`, one a
   holder limited to other items `403 token_not_for_this`, one whose holder
   capped a run below this item's reserve `403 token_over_max_charge`.
   After the caps: no token, a token past its end, one replaced by a newer
   (`reason: "replaced"`), or one whose free credit is under the item's
   RESERVE (base + markup × `capUsd`) is a `402` challenge — for the
   SHORTFALL, carrying the token's credit to the new one, when the token
   presented was not narrowed; for the whole reserve otherwise. A token's
   first use asks the wallet (`503` when it cannot); a good token has the
   reserve set aside under the run's id. The same token and `key` as an
   earlier launch return that run and set nothing more aside. The `202`
   carries `credit: { held_usd, remaining_usd, remaining_sats, expires }`.
7. **The run**, detached.

The run is the workflow AS PUBLISHED — the active version, no `params`, no
settings — with `origin: "public"` on `run.start` and its summary, and no
job (a `job/dir` step gets the run's own directory). Its principal is
the host's `createStrut({ publicRuns: { principal } })`, else the
workflow's owner.

**Who it is for.** A caller who SIGNED IN here (§13.2: a key they hold,
signed over this server's challenge) sends their session as
`x-strut-visitor: <token>` — beside a credit token in `Authorization`, or
alone — or as `Authorization: Bearer <token>` on a free launch. The run's
`actor` is then theirs (`p256:…`, `secp:…`): on `run.start` and the
summary, `ctx.actor` for its steps, and the author of what it writes to
the graph (the history names them, §5.6). It is never the run's principal:
the visitor gets no secrets here and bills nobody new, and an admin's
proposal never counts a public run as an admin's. An anonymous launch has
no actor. An `x-strut-visitor` token that does not hold here — expired, or
another server's — is `401 { error, code: "visitor_session" }` before
anything else, never run as nobody: the caller signs in again. Public
reads never show an actor (§17.2). A visitor's app page's `run/launch`
(§17.3) through this door is for its signed-in visitor the same way. Every agent session it opens is `public/<runId>/<id>` —
a paid run's `public/<token id>/<id>` — whatever id its input names; a paid
run's `run.start` names its token as `credit` (never shown to a visitor).
It is verified like any other run. Its CAP is
the smallest of the item's `capUsd`, the workflow's own (`maxRunCostUsd`,
else `STRUT_RUN_MAX_COST_USD`, else $100) and what is left of the daily cap
(step 5):
recorded on `run.start` as `maxCostUsd`, and carried by the Mothership's
run link, so the gateway stops the run there (without a gateway nothing
stops it mid-flight; the daily cap bounds the day). When it ends — success,
error, cancelled, or finished by a durable resume after a restart — the
ledger records it: a free run is charged nothing and its cost counts in the
day; a paid run is charged its token by the rule — base + markup × cost, at
the price of its launch; a run that FAILED its cost, no markup and no base;
whatever the outcome, never more than its RESERVE (what a run spent past it
— an overshoot with no gateway, or one call per agent with one — is the
seller's, never the buyer's other credit), and the rest of its reserve is
free again. What is not yet charged is kept in
`<dataDir>/payments/public-runs.json` and charged at the next boot (a run
cut off that nothing resumed, at what its log spent, as an error), and so
is a hold the ledger keeps for a run that file lost (at the item's price
now); the ledger records a run once.

**The run token** is an HMAC over `public-run:<workflow>/<runId>` under the
API key (else `STRUT_SECRET_KEY`, else a key the process makes, which a
restart forgets). It opens that run's `/public` reads and its cancel, and
nothing else: no private route takes it, nor another run's. A wrong token
reads as a run that is not there (`404`).

**The launcher's view** (`GET …/runs/:runId` with the token):

```json
{
  "runId": "1800000000000", "workflow": "cve/scan", "status": "success",
  "startedAt": "…", "finishedAt": "…", "durationMs": 4200, "origin": "public",
  "input": { "package": "lodash" }, "output": { "artifacts": [ … ] },
  "totals": { "modelCalls": 3, "usage": { … }, "cost": 0.042 },
  "artifacts": [{ "id": "report", "title": "Report", "url": "/public/workflows/cve%2Fscan/runs/1800000000000/files/report.md" }],
  "charged": 0
}
```

`charged` (dollars) appears once the run ended and was charged, as the
ledger recorded it: `0` for a free run, whose cost (`totals.cost`) the
seller carried. A run that ended and whose charge the ledger has not
recorded yet (it refused it for now; it is tried again) answers
`charge_pending: true` beside its ended status, at most 2 s after it
ended, whatever `wait` asked — never as a run still going. `artifacts` are the
declared ones, a file here at its `/public` link (add `?t=<token>`). What
else the launcher reads is the item's `results`: with `output` (the
default) the view above, without step counts or an error's stack, and the
declared files alone (`…/files` lists them; any other file, the events and
the transcripts are `404`); with `run`, the summary, events, transcripts and
every file as §17.2 serves a public run's. A workflow whose runs are public
(§17.1) shows them whole to anyone, token or not.

### 17.5 Credit — the L402 token a priced run spends (anyone)

A priced item is paid from a CREDIT TOKEN (`plans/paid-runs.md` §4, §5;
`src/l402.ts`, `src/public-credit.ts`): a bearer L402 credential bought over
Lightning, holding credit in dollars, charged by each run it pays for.
Nothing identifies its holder.

| Route | |
| --- | --- |
| `GET /public/credit` | with `Authorization: L402 <macaroon>:<preimage>` (or `LSAT`): the token's balance, below. A token never used is used here (the wallet asked once) |
| `POST /public/credit` | `{ usd }` (0.01 to 1000) or `{ sats }`: a `402` challenge for that much credit — more than one run's reserve. A token presented that was not narrowed carries its free credit to the new one. `404` on a server that prices nothing |
| `POST /public/credit/claim` | `{ macaroon }`, or `Authorization: L402 <macaroon>`: `{ state: "pending" }`, `{ state: "expired" }`, or `{ state: "settled", preimage, credential: "<macaroon>:<preimage>", msat }` — for a payer whose wallet never hands over the preimage (a phone paying a QR). 120 a minute an address |

The two POSTs are open by name in the gate, like a launch. On a server that
never priced anything (no `L402_ROOT`), `GET /public/credit` and `claim`
are `404`.

**The challenge** (`402`; a launch's, or `POST /public/credit`'s):

```
HTTP/1.1 402 Payment Required
WWW-Authenticate: L402 macaroon="<base64>", invoice="<bolt11>"

{ "error": "payment_required", "usd": 7.5, "sats": 7500,
  "rate": { "usdPerBtc": 100000, "at": "…", "source": "mempool.space" },
  "invoice": "lnbc…", "macaroon": "<base64>",
  "description": "acme/voxel/character: credit for one run",
  "expires": "…", "remaining_usd": 0, "reason": "short", "carries": true }
```

`usd` is what is missing, turned into `sats` at the rate now (rounded up;
§18's rate, `503 rate_unavailable` with none fresh enough). The invoice
lasts ten minutes. The macaroon LOCKS the quote: what was paid buys `usd`
of credit whatever the rate is when it is first used. `reason` (`short`,
`expired`, `replaced`) says why a presented token did not do; `carries`,
that the new token inherits its free credit at its first use (and anything
its runs in flight free later). Nothing is stored for a challenge; minting
invoices has its own allowance, 20 a minute an address (`429
too_many_invoices`). With no wallet, or one that cannot be reached, the
answer is `503 wallet_unavailable`, never `402`.

**Paying:** pay the invoice with any Lightning wallet, then retry with
`Authorization: L402 <macaroon>:<preimage hex>`. The first time strut sees
a token it asks the wallet whether its invoice settled (`503
payment_pending` while it has not) and credits it in proportion to what
settled. A token lasts a year (`expires`); past it, a launch is a `402`
(`reason: "expired"`) and what was left is the seller's.

**The macaroon** is libmacaroons v2 binary, base64 — any macaroon library
reads it and appends a caveat. Its identifier is L402's (version 0, the
payment hash, a token id). Strut writes five first-party caveats:
`services=strut:0`, `strut_sats`, `strut_credit` (micro-dollars),
`strut_valid_until` (unix seconds), `strut_carry` (a token id, or `none`).
A HOLDER may append, before handing a token to someone else:

| Caveat | Means |
| --- | --- |
| `strut_capabilities=workflow:<name>,step:<type>,…` | only these items (`403 token_not_for_this`) |
| `strut_max_charge=<micro-dollars>` | no run or call whose reserve is above it (`403 token_over_max_charge`) |
| `strut_valid_until=<unix>` | an earlier end for this copy |
| `services=…` | must still name `strut:0` |

Every caveat must hold, so a repeat only narrows. Any other caveat — one
strut does not know, a third-party caveat, or strut's own written again —
refuses the token (`401 invalid_token`). A narrowed token is never carried
from: its top-up starts a balance of its own.

**The balance** (`GET /public/credit`):

```json
{
  "token": "<64 hex>", "paid_usd": 10, "spent_usd": 2.5, "held_usd": 4.5,
  "remaining_usd": 3, "remaining_sats": 3000, "rate": 100000, "bought_sats": 10000,
  "created": "…", "expires": "…", "expired": false, "replaced": false,
  "entries": [{ "seq": 7, "at": "…", "kind": "charge", "usd": 2.5, "subject": "workflow:two", "runId": "…", "cost_usd": 2, "outcome": "success" }, …]
}
```

`paid_usd` is its payment and what it inherited; `spent_usd` its charges
and what it handed on or lost to its end; `remaining_*` is 0 once it is
replaced or past its end. `entries` are the newest 50: `payment`, `hold`,
`charge`, `carry` (− out, + in), `expiry`.

`runs` are the runs and tool calls those entries name, newest first —
the way back to a run whose answer was lost after it ended, which its `key`
no longer finds (a key matches only a run in flight):

```json
"runs": [
  { "kind": "workflow", "name": "voxel/character", "runId": "1800000000000", "at": "…",
    "held_usd": 7.6, "charged_usd": 2.25, "outcome": "success", "status": "success",
    "token": "<the run token>", "url": "/public/workflows/voxel%2Fcharacter/runs/1800000000000" },
  { "kind": "step", "name": "cve/lookup", "runId": "1800000000123", "at": "…",
    "held_usd": 0.02, "charged_usd": 0.02, "outcome": "success", "status": "success" }
]
```

A run's `status` is its own (`charge_pending: true` when it ended and is
not charged yet), its `token` the run token that reads it (§17.4); a call's
is how its charge ended, or `running, or answered and not yet charged`.

### 17.6 A visitor's launch from a public app — what a host does (`plans/paid-runs.md` §10)

A public app's page launches a workflow it grants that a person made
runnable with `step_run` of `run/launch` on `POST /public/mcp`. The call
goes through the SAME launcher as `POST /public/workflows/:name/run` (§17.4):
the address's launch budget, the drain, the body — `config.input` and
`config.key` alone; `params`, `job`, `title`, `attachments` or
`conversation` are refused by name — the caps, the price, then the launch,
`origin: "public"`. A priced one is paid by the HOST (strut's UI, Peel),
never the frame: a model-written page must not hold a bearer token that is
money. The page sees a launch that took a moment longer.

The page names a workflow as its app's package does: in an app named
`<publisher>/<package>/<app>`, a bare `fortune` is `<publisher>/<package>/fortune`
when that workflow exists (package first, as the run steps resolve it), and
that is the name the public view's `runnable` and `workflows` are checked
against.

**The visit.** The host mints a secret per tab — 22 to 128 characters of
base64url, at random (strut's UI: 24 random bytes) — and sends it on EVERY
`/public/mcp` request as `x-strut-visit`. A run launched under it records a
hash of it (`run.start.visitor`, and on the summary; never shown to a
visitor), and the reads in §17.3's table open the runs that visit launched.
**A launch with no visit, or one that is not 22 to 128 characters of
base64url, is refused** — `visit_required: …x-strut-visit…` — before
anything is admitted, held, invoiced or charged: its run could never be
read back. Reads without one see a runnable workflow's runs as none
(`run/list` is `[]`, `run/get` "not found"). The frame never sees it.

**The answers** of `run/launch`, as the tool's result (`structuredContent`,
and its JSON as the text):

| | Result |
| --- | --- |
| launched | `{ runId, existing?, credit? }` — `existing` when the visit (free) or the credit token (priced) launched one under the same `key` still in flight; `credit` on a priced launch: `{ held_usd, remaining_usd, remaining_sats, expires }`. Never the run token: the visit is what reads it back |
| priced, and no credit covers it | `{ payment_required: { macaroon, invoice, usd, sats, rate, description, expires, remaining_usd?, reason?, carries? } }` — §17.5's challenge, as a RESULT: nothing launched, nothing set aside. `reason` is `short` (the presented credit has `remaining_usd` left), `expired` or `replaced`; `carries: true` when the new macaroon inherits the presented token's credit (§4.5), so once paid it REPLACES that credential |
| refused | an error (`isError`) with the route's sentence, its code first when it has one — `visit_required: …`, `invalid_token: …`, `token_not_for_this: …`, `too many launches …`, the in-flight limit's, the daily cap's — and `(try again in N s)` when the route would send `Retry-After` |

**What a host does** (strut's UI: `web/src/visitor-pay.ts`, relayed in
`web/src/app-host.ts`, the sheet in `components/PaymentSheet.tsx`; a native
host the same):

1. **Keep a purse per tab AND per server**, where a reload in the tab finds
   it and no frame can read it (strut's UI: the host page's
   `sessionStorage`, under `strut.visitor:<base>` for its own server and
   `strut.store.purse:<seller base>` for another, §17.9): the visit; the
   credential it sends; credentials paid for and not yet sent ("spares");
   every invoice shown and not yet settled. A reload then keeps the visit's
   runs readable and its credit spendable. Two servers never share a visit
   or a credential: each is sent to its own server alone.
2. Relay the page's `tools/call` to `/public/mcp` as it is, with
   `x-strut-visit` (and, once it holds one, the credential below) on the
   request.
3. Watch the result of a `step_run` whose `arguments.type` is `run/launch`.
   When it is `{ payment_required }`, do not hand it to the page. First
   send the call again with a spare, if the purse has one. Else **check the
   challenge** before anything is shown or paid (strut's UI:
   `web/src/challenge.ts`): the invoice is BOLT11, asks for an amount and
   has not ended; the macaroon is an L402 one naming the SAME payment hash;
   its `strut_sats` is the challenge's `sats`, which is the invoice's
   amount; its `strut_credit` is the challenge's `usd`. A challenge that
   fails is junk: answer the page's call with an error saying so, and pay
   nothing. The seller writes `usd` and `strut_credit` both, so they agree
   with each other, not with the world: **the price is the `sats`** the
   invoice asks. Show them as the price, dollars only at a rate the host
   trusts (strut's UI: its own strut's `GET /rate`, below), and the
   seller's `usd` only as the credit it says the payment buys — flagged
   when it is worth under nine tenths of what is paid. Then pay it with the
   host's own wallet — in a native host's web view, strut's UI asks the
   native wallet first, one tap on its own sheet (specs/WALLET.md §1.2) — or
   show it: the price, what it is for (`description`), the server it is
   bought on when it is not this one, and the `invoice` as a QR code with a
   Copy button. Once a wallet SENT the payment, never show the invoice
   again: a seller holding the first payment knows its preimage and could
   settle a second one. A wallet that sent nothing — a decline, a refusal,
   a payment that failed, no answer before the invoice ends — leaves the
   QR code, and a way to ask the wallet again. A call pays at most once: a
   seller that asks again after a payment gets nothing more, and the page
   is told the payment is kept as credit.
4. **Keep the page's request alive while the visitor pays.** The page's
   `tools/call` times out after 60 s unless progress resets it (ext-apps'
   `callServerTool` asks for that, with a `progressToken` in `_meta`): send
   `notifications/progress` for that token every 15 s or so until you
   answer. (The kit's `run/launch` also asks for 15 minutes, for a host
   that sends none.)
5. **Claim every invoice you showed until it settles or ends — whether or
   not its sheet is still open** — its end as the invoice itself says
   (decoded), never the challenge's `expires`. With no preimage of its own (a phone paid
   the QR), ask `POST /public/credit/claim { macaroon }` every few seconds
   (§17.5; 120 a minute an address) until it answers `settled` with
   `credential` — `<macaroon>:<preimage>` — or `expired`, and once more a
   little after its `expires`. A visitor who pays from a phone and THEN
   presses Cancel has paid: what settles goes into the purse — as the
   credential when there is none, or when the invoice `carries` from the
   credential that was sent (it replaces it), else as a spare.
6. Once paid while the page waits, send the page's ORIGINAL call again with
   `Authorization: L402 <macaroon>:<preimage>` on the `/public/mcp`
   request. Never in the call's arguments: they are the page's. Hand the
   page that result. If that retry is refused (the server's runs in flight
   filled while the visitor paid, the drain, the day's cap), tell the page
   the payment is KEPT as credit and to run it again (strut's UI appends
   `— your payment is kept as credit on this server: run it again in a
   moment, and it is spent then` to the error).
7. Send the same header on later requests: launches spend the credit until
   it runs short. The door's own refusal of the credential — an error that
   BEGINS `invalid_token:` (a 401: nothing ran) — with a credential
   attached: drop it and send the call again without. Never on an error that
   merely mentions the words (a step's own failure, which ran and was
   charged): keep the credential and send nothing again.
8. When the visitor cancels, answer the page's call with a plain error
   (strut's UI: `payment_cancelled: the run of <workflow> was not paid for,
   so it did not start`) — and keep claiming that invoice (step 5).
9. One payment at a time: a second priced launch that meets a 402 while the
   visitor is paying for the first waits for it, then is sent again with
   what the first bought before anyone is asked again.

A host that does none of this still works for a free workflow — as long as
it sends `x-strut-visit`; a priced launch's `payment_required` then reaches
the page, whose kit `useLaunch` turns it into an error (`payment_required:
a run of <workflow> costs $X, and this page's host does not pay for runs`)
— never a launch.

`POST /public/mcp`'s preflight allows `authorization` and `x-strut-visit`
(and MCP's own `mcp-protocol-version`, `mcp-method`, `mcp-name`), and its
answer carries `access-control-allow-origin: *` like every `/public` answer,
so a host on another origin may send both and read what comes back — what
§17.9 is.

### 17.7 A public tool — `POST /public/steps/:type/run` (anyone)

A STEP in the record's `runnable` (§17.1) is called once and answers at
once (`plans/paid-runs.md` §3, §6; `src/public-tools.ts`): what the tool
returns is what its publisher sells. Free, or charged by the rule against a
credit token (§17.5). Open by name in the gate, like a launch; CORS as
§17.2.

| Route | |
| --- | --- |
| `POST /public/steps/:type/run` | `{ config }` → `200 { output, credit? }`; priced with no token, or one short: `402` (§17.5) |

A call is checked in this order, each step answering before the next costs
anything:

1. **The address's budget**: 120 calls a minute, its own (beside §17.4's 60
   launches and §17.2's 1200 requests); a priced call's `402` round trip
   counts. `429` past it.
2. **The drain** (§8.1): `503` with `Retry-After`.
3. **The body**, at most 256 KB (`413`): a JSON object with `config` alone
   (`400` naming anything else).
4. **The item**: a step not in `runnable` is `404`, and so is one the save
   would refuse NOW (§17.1) — sealed since, gone, one that spends or runs a
   shell or other steps, or one whose config names a secret: the registry
   changes after a save.
5. **The config**: an object (absent is `{}`), parsed by the step's own
   input schema (`400` naming the field: `config.cost: …`). One that names
   a secret (`secretsEnv`, `tokenSecret`, `storageStateSecret`, `secrets`)
   is a `400`. A value may hold anything, `{{` included: the config is the
   run's INPUT and the step reads each key as `{{ input["k"] }}`, a sole
   expression the runner returns as it is — nothing a stranger sends is
   evaluated.
6. **The price's token** (a priced step), as a launch's: `401
   invalid_token`, `403 token_not_for_this` (a holder's
   `strut_capabilities` without `step:<type>`), `403 token_over_max_charge`.
7. **The caps**, `429` with `Retry-After`: the address's share of the calls
   in flight (5), the server's limit (20), then the item's `dailyCapUsd`
   when it sets one, by a launch's rule (§17.4): a spent day is a `429`
   until midnight UTC, and calls in flight are not counted. A call's cap is
   the item's `capUsd` or what is left of the day, the smaller. A free step
   needs no daily cap at the save: a runnable step cannot be one that
   spends.
8. **The price**: as a launch's — no token, one past its end or replaced,
   or one short of the RESERVE (`base + markup × capUsd`) is a `402`, for
   the shortfall and carrying when the token was not narrowed; a token's
   first use asks the wallet (`503` when it cannot); a good token has the
   reserve set aside under the call's id. There is no `key`: a call answers
   at once.
9. **The call**: the step run once, for at most 60 s — past it the call is
   stopped and answers `504 timeout` — never kept as a run, nothing in the
   run store, not verified, projected or sent to an events sink; the
   ledger's entry is its record. No actor; the host's
   `createStrut({ publicRuns: { principal } })` as its principal; its cap
   (step 7's, or what is left of the day for the day's last call) carried
   to the Mothership as a run's is.
10. **The charge**, by the rule: base + markup × what the call reported it
    cost (`withUsage`); a call that reports none, its base. A call that
    THREW, ran out of time, or whose result is over 5 MB as JSON is charged
    its cost — no markup, no base — and answers `500` with `code`
    `step_failed` (its error, cut at 2000 characters) or `result_too_big`,
    or the `504`. A lib step that answers a failure as text for a model
    (`graph/*`'s "node not found", `sheets/*`'s API errors) fails the call
    here (`step_failed`). Never more than the reserve, nor what the token
    holds. A free call is charged nothing, and its cost counts in the day.
    A charge the ledger refuses is tried again (every 30 s, for an hour);
    the answer stands meanwhile.

```json
{ "output": { "cves": [ … ] },
  "credit": { "charged_usd": 0.6, "remaining_usd": 4.4, "remaining_sats": 4400, "expires": "…" } }
```

`credit` is a priced call's: what this call was charged and what the token
holds after it; a `500` or `504` carries it too. The token's balance
(§17.5) lists the call as a `hold` and a `charge` on `step:<type>`.

**What the step runs against** is an allowlist (decision 15): the visitor's
(§17.3) — `http`, `secrets` (the keys its publisher's step reads by name in
its own code; a step whose config names one is never callable), the runs
held to the public view — with two differences:

- **The graph is the whole graph's, read-only**, not the public view's (on
  a host that set `graphReaders`, the `jobs` list), so a tool answers from
  a graph that is not public. Its reader, dialect and schema reads pass, and
  a raw query READS: on the engine's own read-only path (a READ transaction
  on Neo4j, a `READ ONLY` connection on a Ladybug file) after the write
  keyword check, and only for a list that reads every namespace, as any
  view's — so `graph/find` works. Its writers, a transaction and every
  write through the schema refuse; the engine's handles are not on it.
- **`http` reaches no private address**: `http(s)` only, never loopback,
  private, link-local (the cloud's metadata service), multicast or
  reserved, nor a name that resolves to one, redirects checked hop by hop
  — and, as fetch does, a hop to another origin carries no
  `Authorization`, `Cookie` or `Proxy-Authorization` — each request at
  most 30 s. A tool that fronts a service on the server's own network is a
  workflow. Known limit: the name is resolved for the check and again for
  the fetch, so a host that answers the two differently (DNS rebinding) can
  pass; pinning the checked address would close it.

There is no shell, no artifacts, no jobs, no sessions, no peers, no MCP,
no browser and no wallet: a step reaching for one fails. Not a sandbox: a
step whose publisher made it callable may still reach past `ctx.services`
— its own connection from a secret its code names.

**A restart between a call's hold and its charge** leaves the hold open,
and the call never answered: the next boot frees it, a charge of nothing
that the day counts as a failed call.

### 17.8 An agent as a buyer — `POST /public/mcp`'s tools, `GET /llms.txt` (`plans/paid-runs.md` §10)

An agent with no account on this server runs what anyone may run here
over MCP: `POST /public/mcp` (stateless, as §11) serves five tools beside a
public app page's `step_run` (§17.3, still app-only, its semantics
unchanged). Every one goes through the SAME doors as the HTTP routes
(`PublicDoors`, `src/public-routes.ts`): a launch through §17.4's launcher —
the address's 60 launches a minute, the drain, the body, the caps, the
price, the key — a call through §17.7's — the address's 120 calls a minute
and the rest — and the credit reads through §17.5's.

| Tool | Arguments | Answers |
| --- | --- | --- |
| `list_public` | `query?` | `{ server, runnable: [{ …§17.2's runnable item, call_with: run_workflow \| call_tool }] }` |
| `run_workflow` | `workflow`, `input?`, `key?`, `payment?`, `wait?` (s, 25 by default, 45 at most) | `{ workflow, run_id, token, key?, existing?, credit?, run: <the launcher's view, §17.4, with its \`url\`>, next? }` — waits `wait` s for the run; still running then, `next` says to call `get_run`. A PRICED launch with no `key` goes under one made from the workflow and the input as its `input:` block parsed it, keys sorted; a FREE one has a key only when the agent passes one |
| `call_tool` | `type`, `config?`, `payment?` | `{ output, credit? }` (§17.7), the output whole; `{ status: "still_running", next }` when the call has not answered in 45 s |
| `get_run` | `workflow`, `run_id`, `token`, `wait?` | `{ workflow, run_id, token, run, next? }` — by the run token alone |
| `get_credit` | `payment?` | the balance with its `runs` (§17.5; each run's `url` absolute, with its token); with the macaroon alone, its CLAIM: `{ state: pending \| expired \| settled, credential?, credit? }` |

- **Paying.** A priced launch or call with no credit, or too little,
  answers a RESULT, not an error: `{ payment_required: { macaroon, invoice,
  usd, sats, rate, description, expires, remaining_usd?, reason?, carries?
  }, next, key? }` — nothing launched, nothing set aside. Pay the BOLT11
  invoice with any wallet and call again with `payment:
  "<macaroon>:<preimage hex>"` (and, for a launch, the same `key`). The
  connection's own `Authorization: L402 <macaroon>:<preimage>` header pays
  too, when a call names no `payment`. `payment: "<macaroon>"` with no
  preimage (a person paid the QR code) is claimed first: `{
  payment_pending, next }` until the invoice settles, then the call goes on
  and its answer carries the whole `credential` to send from then on. The
  credential is credit here for a year and works on ANY connection: the
  door keeps nothing between requests.
- **A retry is the same run while it is in flight.** A PRICED launch
  carries a `key` — the agent's, else one made from the workflow and the
  input as its `input:` block parsed it, keys sorted, scoped by the credit
  token — so the same launch sent again while its run is in flight (after
  paying, after a lost answer) returns that run (`existing: true`) and sets
  nothing more aside. A FREE launch carries one only when the agent passes
  it: its scope is the caller's address, which unrelated users of one
  hosted agent share. A key matches only a run still in flight (§17.4).
- **The way back to a lost answer is `get_credit`.** Once a run ended its
  key no longer finds it, so the same call starts — and pays for — another.
  `get_credit` lists the runs and calls the credential paid for, each run
  with its run token; every tool's description says to read it before
  calling again after a timeout or a dropped answer. The first progress
  note of a launch carries its `run_id` and `token` too.
- **No call outlives a client's patience.** Every tool answers within 45 s
  — under the MCP SDK's 60 s default request timeout, which progress resets
  only when the client asks — with what it has: a launch still starting
  (`status: "starting"`), a run still going (its handle and `next`), a call
  still going (`still_running`: it goes on, may be charged, and its output
  is not kept). Progress goes to a client that passed a `progressToken`,
  from the start of a launch, then every 5 s. A run reads as going by its
  own status: one that ended with its charge pending says so.
- **Nothing paid for is cut.** A call's output comes back whole (the door's
  5 MB cap); a run's output over 100,000 characters as JSON is left out of
  the answer (`output_omitted: { chars, read_at }`), read in full at the
  run's `url`. `call_tool` has no key: a priced call that failed, timed out
  or returned too much is charged its cost, even when the client gave up
  waiting, so its error — or `get_credit` — is read before it is sent again.
- **Links** in a run's answer are absolute (`STRUT_PUBLIC_URL`, else the
  request's origin), the run's own `url` and each file carrying the run
  token as `?t=`.
- Refusals are `isError` results: `{ error, status, code?, retry_after_s?
  }`, the route's sentence with its code first.

**`GET /llms.txt`** (llmstxt.org), open to anyone, `text/markdown`: on a
strut whose public view has anything, an H1 naming the server, a
blockquote saying what it is, the `claude mcp add` line for
`/public/mcp`, then `## Run` (each runnable workflow as `- [name](<base>/public/workflows/<name>/run): description — price; needs $R of credit to start; N in the last 30 days, $A charged on average; input: \`field\` (type, optional)`), `## Tools` (each runnable step,
its `config:`), `## Paying` (the 402, the retry, `/public/credit`, its
claim, a launch's and a call's shapes), `## Read` (`/public`, each public
workflow's definition, each public app's page, each Concept root) and
`## Optional`. The `/public/mcp` lines are left out when the MCP doors
are off (`enableMcp`). Built at most every 30 s per base URL, and counted
against the address's `/public` budget (§17.2, `429` past it). `404` when
nothing is public. On an index strut the index's page answers (§16), with
the run lists appended when this server also sells.

### 17.9 Another strut server's public app, hosted by YOUR strut UI (`web/src/remote-app.ts`)

A public app's page is two layers: the HOST page — strut's UI, which holds
the visitor's purse and talks to any native wallet — and the app in a
sandboxed frame. Opened as `https://<seller>/?app=<name>&solo=1&public=1`,
the host is the SELLER's copy of strut's UI. In a native host's web view
(Peel), that copy would run beside the native wallet bridge, and a modified
copy could ask it to pay anything. So a person's own strut UI hosts the
stranger's app instead. Only the sandboxed frame is the stranger's.

**The link**, opened in any strut UI — Peel's local strut, or the person's
own:

```
<your strut>/?app=<name>&public=1&from=<seller base>[&input=<the app's query>][&theme=light|dark]
```

- `from` is the seller's base URL (`remoteBase`): an origin, or an origin
  and a path for a strut mounted under one (`https://swarm.example:3355/lab`).
  Read like a seller's (src/remote.ts `sellerOf`): the origin and path, no
  trailing `/` nor `/public`, no query, no credentials.
- It must be `https`, or `http` to this machine (`localhost`, `*.localhost`,
  `127.x`, `[::1]`): a development pair. A LAN box gets a certificate.
- The seller must say it can be hosted so: `host.remote` on its `GET /public`
  (§17.2). One from before that (whose `/public/mcp` answers no page on
  another origin) is a page saying "<host> runs an older strut, whose public
  apps cannot be hosted from another strut yet" — never a bare "Failed to
  fetch".
- `solo=1` is implied (the store writes it): the app shows alone, whoever
  opens it, the key or a session or neither. A served box shows its own app
  whatever the link says.
- A `from` the UI does not open is a page that says why. It never falls
  back to an app of the same name on this strut.
- Never a credential in it.

**The host:**
- reads `GET <from>/public/apps/<name>` and its `document` (§17.2) in the
  browser, with no credential of anyone's;
- relays the page's `tools/call` to `POST <from>/public/mcp` with the
  visitor's headers alone, `x-strut-visit` and, once paid,
  `Authorization: L402 …`;
- keeps the purse for that seller apart from every other (§17.6 step 1).
  The store's Run form keeps it for that seller in the same page.

All of it goes straight from the browser to the seller: nothing passes
through the hosting strut's server, which needs no change and no route.

**The frame is a STRANGER's.** It runs on the hosting strut's origin, so a
browser grant to that origin (the microphone a person allowed for
dictation) would reach it through the frame's `allow`. So:
- it gets scripts, a form's submit event, pointer lock, the clipboard, the
  gamepad and the wake lock (`strangerFrameAttributes`): never
  `allow-same-origin`, no microphone, none of the camera, location or motion
  its version declares, no download (a file saved from this origin), no
  fullscreen (a page that could cover the host's own sheets);
- its `ui/initialize` reports the clipboard alone;
- the build's own CSP (src/apps/build.ts `cspFor()`) is written AHEAD of the
  document the seller sent (`strangerDocument`). A document that dropped or
  loosened its own is held to it all the same: no script, fetch, form or
  image to a host of its choosing. Not covered: a frame navigating itself
  away. A native host can refuse that, a browser cannot;
- its page is offered the person's wallet (`strut/wallet/*`, specs/WALLET.md
  §1.1) when its version requests one, as any visitor's page is: the request
  from the seller's `GET /public/apps/:name`, checked first, and the app's
  identity naming the seller, which a native host keys the connection by and
  its sheet names (plans/app-payments.md §11 R8);
- its `ui/open-link` is read against the SELLER's UI. `?app=<other>` is an
  app there, never one of this strut's: it opens in a new tab HOSTED HERE
  too, `?app=<other>&public=1&from=<seller>`, never by the seller's own UI.
  A link to itself (the kit's `appLink`) is its input, in place. Any other
  link opens on the seller as a plain page. Every page's `ui/open-link`
  opens `http(s)` and `mailto` alone (never a `javascript:` URL, which a new
  window runs on the host's origin).

**Paying** is §17.6, with the seller as the server:
- the challenge is checked, and the sheet's price is the invoice's sats,
  in dollars at the HOSTING strut's rate alone: `GET /rate` (any
  credential, a member's session included) → `{ usdPerBtc, perBtc, at, source }`
  (`perBtc`: units of every currency the source answered per bitcoin, by
  ISO 4217 code, `USD` among them — mempool's USD, EUR, GBP, CAD, CHF, AUD, JPY),
  read a minute at a time from src/payments/rate.ts, `503` with none to be
  had. A visitor with no credential on the hosting strut sees sats alone;
- in Peel, the native wallet is asked first (specs/WALLET.md §1.2, naming
  the seller, the app and the workflow);
- else the QR sheet, which names the seller (`on <host>`);
- every invoice shown is claimed at `<from>/public/credit/claim` until it
  settles or ends, whether or not the sheet is still open, and again after
  a reload.

**Signing in** is §13.2, with the seller as the server: the visitor signs
the seller's challenge and is the seller's visitor.
- The host reads `GET <from>/visitors`, `GET <from>/visitors/challenge` and
  posts `POST <from>/visitors/session` from the browser, with no credential
  of anyone's (the routes answer CORS `*`). A seller from before that
  offers no sign-in here.
- In Peel, a seller that offers `sphinx` signs the person in as their Sphinx
  account: the native host is asked with `sign_in` (specs/WALLET.md §1.2),
  naming the seller, the app and the seller's challenge; the native host
  checks the challenge's `host` is the seller's.
- The session's token is kept by this page under the seller
  (`strut.visitorSession:<seller base>` in this site's localStorage), apart
  from this server's and every other seller's, and rides on that seller's
  `/public/mcp` calls as `x-strut-visitor`.
- A remote page's channels are not carried yet.

On the iPhone there is no strut UI of the person's own: Peel opens the
served box directly, its own strut UI the main frame, and answers that
origin alone (plans/app-payments.md §5.3, R7). Signing in there is the same
`sign_in`, the seller this page's own origin.

**The store** (`?store=1`): a live app's page has **Open in your strut**
beside **Open full page** when the seller's `GET /public` says `host.remote`.
It is this link into the visitor's own strut ("Your strut", kept in
localStorage, as the Install link keeps it), asked for once when none is
set.

## 18. The wallet — what the server receives with (`plans/paid-runs.md` §9)

The wallet a server sells with: the Sphinx daemon (the treasury) or an NWC
connection. Its credentials live in `payments.json`, an encrypted file of
their own beside `peers.json`, which no step reads (decision 20); its
RECEIVE side is `ctx.services.lightning` (`src/payments/lightning.ts`) while
one is set. Set from the environment at boot (`LIGHTNING_DAEMON_URL`,
`LIGHTNING_DAEMON_TOKEN`, `LIGHTNING_DAEMON_PAY_TOKEN`,
`LIGHTNING_DAEMON_MESSAGE_TOKEN`, or `LIGHTNING_NWC_URL`,
`LIGHTNING_NWC_PAY_URL`; the environment sets it again at every boot) or
here. What strut expects of each wallet is
`specs/LIGHTNING.md`.

FULL SCOPE only: the deployment key or an admin's session. A member's
session, a peer and a person token are refused (`403`), reads included.
Both routes answer `501` when the host brought its own `services.lightning`.

| Route | |
| --- | --- |
| `GET /earnings/wallet[?check=1]` | which wallet is set and what it can do, never a credential; `check=1` also reads its balance |
| `PUT /earnings/wallet` | set it, change it, or remove it; answers as `GET` does, with `check`. `409 wallet_from_env:` when the environment names the wallet |

```json
{ "provider": "sphinx", "receive": true, "pay": true, "url": "http://treasury.sphinx:8095",
  "from": "api", "setAt": "2026-11-10T18:50:08.000Z",
  "check": { "ok": true, "msat": 1250000 } }
```

`provider` is `sphinx`, `nwc` or `null` (none: `receive` and `pay` false).
`receive`: a receive credential is on file, so the server can sell. `pay`:
a pay credential is on file, so Withdraw can pay (§19). `messages: true`,
on a Sphinx daemon only: its message token is on file, so Support can
send (§22, "Support"). `url` is the
daemon's (no credential in it); for NWC, `relays` lists the relays' hosts
instead, since the connection URL is the credential. `from` is `env` or
`api`. `env: true` (with a `note` saying so) when the environment names
the wallet: the deployment owns it and writes it again at every boot, so
`PUT` answers `409` and the Earnings tab shows it with no Change or Remove.
`check` is `{ ok: true, msat }` or `{ ok: false,
error }`, the wallet's balance read within 5 s; a failed check never
refuses the save.

`PUT` bodies:

```json
{ "provider": "sphinx", "url": "http://treasury.sphinx:8095", "token": "<receive token>", "payToken": "<pay token>", "messageToken": "<message token>" }
{ "provider": "nwc", "url": "nostr+walletconnect://…", "payUrl": "nostr+walletconnect://…" }
{ "provider": null }
```

For the provider already on file, a field left out keeps what is on file
(a pay credential added without typing the receive one again) and `null`
removes a pay credential (`payToken`, `payUrl`) or the message token
(`messageToken`); another provider needs every field. `400` for a body that
is not one of these, a daemon URL that is not http(s) or carries a
credential, an NWC URL that does not parse, a pay credential equal to the
receive one, or a message token equal to the receive or the pay token;
what is on file stays. The message token is kept as the pay token is:
never on the services bag, read only by the `sphinx` capability, which
sends as Support (`plans/people-and-hosts.md` §4).

`PUT /secrets/LIGHTNING_…` is refused (`400`): a wallet credential never
goes in the deployment's secrets, and the secrets capability answers
nothing for any `LIGHTNING_*` name, wherever it is held — nor for
`STRUT_SECRET_KEY`, which decrypts `payments.json`.

## 19. Earnings, Add sats and Withdraw — what the server made, and sats in and out (`plans/paid-runs.md` §8)

The same, as an app a host frames for an admin: `strut/earnings` (§14.14).

What anyone's runs and calls were charged here, what they cost, and the
wallet the sats land in (`src/payments/earnings.ts`,
`earnings-routes.ts`, `withdrawals.ts`, `deposits.ts`). Earned, cost and margin are
DOLLARS (decision 27); the wallet holds sats, in msat. Every number is read
from the ledger's rollups (`daily`, and the payment and withdrawal entries
through their partial indexes), never by scanning entries. A server that
never sold anything answers zeros and makes no ledger file.

What WORKERS are owed for accepted answers (`plans/human-steps.md` §8.1)
is here too: a debt in SATS, beside the credit owed as service, which is in
dollars. It is read from the ledger's `payees` and `pay_daily` tables, never
from `daily`: worker pay is not what this server earned, and an item's
margin stays its own. A server that never paid a worker answers zeros and
makes no ledger file for them either. What was PAID to workers — their own
withdrawals, keysent to their Sphinx addresses (`plans/human-steps.md`
§8.2, §22 "Withdraw") — is here beside it, apart from the admin's own
Withdraw.

FULL SCOPE only, reads included: the deployment key or an admin's session.
A member's session, a peer and a person token are refused (`403`).

| Route | |
| --- | --- |
| `GET /earnings?from=&to=&by=&prefix=&package=&wallet=1` | earned, cost, margin, calls, failed — by `item` (default), `day`, `package` or `total` — plus outstanding, received, deposited, withdrawn, purchases and the sends still out |
| `GET /earnings/entries?kind=&runId=&token=&before=&limit=` | the ledger's entries, newest first |
| `POST /earnings/withdraw` | pay a BOLT11 invoice out of the wallet |
| `POST /earnings/withdrawals/:paymentHash/read` | read a send still out, now |
| `POST /earnings/withdrawals/:paymentHash/resolve` | record one as paid, or drop it, by hand |
| `POST /earnings/deposit` | an invoice INTO the wallet, for an admin to pay from their own (Add sats) |
| `POST /earnings/deposits/:paymentHash/read` | read a deposit invoice now; recorded in the books once it settled |

### `GET /earnings`

`from` / `to` are inclusive UTC days (`YYYY-MM-DD`); neither is all time.
`package` (`publisher/name`) keeps one package's items, this server's
number: for a package PUBLISHED here, whose items carry their bare local
names, the subjects its newest release holds (each by its name inside the
package, and prefixed too); otherwise the subjects under its prefix (an
installed package). The answer says which: `package: { name, via:
"release" | "prefix", version? }`. `prefix` keeps the subjects under a
prefix whatever the package. `wallet=1` also reads the wallet's balance
(5 s at most).

```json
{
  "by": "item", "from": "2026-11-04",
  "totals": { "calls": 41, "failed": 3, "earned": 10.425, "cost": 4.73, "margin": 5.695 },
  "rows": [
    { "key": "workflow:acme/voxel/rig", "calls": 18, "failed": 1, "earned": 8.29, "cost": 2.1, "margin": 6.19,
      "price": { "base": 0.25, "markup": 2, "capUsd": 1, "dailyCapUsd": 20 } }
  ],
  "outstanding": { "tokens": 14, "usd": 151.825, "held": 0 },
  "workers": { "owedMsat": 19000000, "heldMsat": 9000000, "withdrawableMsat": 10000000, "payees": 2,
    "accepted": { "answers": 4, "msat": 39000000, "days": [
      { "day": "2026-11-09", "answers": 3, "msat": 35000000, "takenBackAnswers": 1, "takenBackMsat": 20000000 },
      { "day": "2026-11-10", "answers": 1, "msat": 4000000, "takenBackAnswers": 0, "takenBackMsat": 0 }] },
    "takenBack": { "answers": 1, "msat": 20000000 },
    "outMsat": 2000000,
    "paidOut": { "count": 3, "msat": 12000000, "feeMsat": 0, "days": [{ "day": "2026-11-10", "count": 3, "msat": 12000000, "feeMsat": 0 }] } },
  "received": { "count": 14, "msat": 166858000, "usd": 162.25, "days": [{ "day": "2026-11-09", "count": 1, "msat": 10284000, "usd": 10 }] },
  "withdrawn": { "count": 1, "msat": 60000000, "feeMsat": 72000, "days": [{ "day": "2026-11-06", "count": 1, "msat": 60000000, "feeMsat": 72000 }] },
  "purchases": { "count": 0, "msat": 0, "feeMsat": 0 },
  "deposited": { "count": 1, "msat": 50000000, "days": [{ "day": "2026-11-11", "count": 1, "msat": 50000000 }] },
  "pending": [{ "paymentHash": "<hex>", "msat": 20000000, "maxFeeMsat": 100000, "purpose": "withdrawal", "payer": "sphinx:http://treasury:3000",
    "at": 1794355009628, "expiresAt": 1794358609, "answered": true, "stale": false, "reading": false, "otherWallet": false }],
  "wallet": { "provider": "sphinx", "receive": true, "pay": true, "url": "http://treasury.sphinx:8095",
    "balance": { "msat": 304532000, "sats": 304532, "usd": 296.13 }, "rate": 97240,
    "expectedMsat": 36726000, "pendingMsat": 20000000, "differenceMsat": 267806000,
    "owedToWorkersMsat": 19000000, "coverMsat": 285532000 }
}
```

- A row's `key` is a subject (`workflow:<name>`, `step:<type>`, or
  `expired` — credit that reached its year unused, earned by the seller), a
  day, a package prefix, or `total`. By item, every item runnable now has a
  row, with nothing yet when it has not run, and its `price` from the
  Public view record.
- `outstanding` is now, not ranged: credit paid for and not yet charged,
  still owed as service; `held` is set aside for runs in flight.
- `workers`: what workers are owed for accepted answers, in msat. Only in
  the unscoped view (left out under a `prefix` or `package`: it is the
  wallet's, not a package's). `owedMsat` is now, not ranged: every worker's
  earnings less what was taken back and withdrawn; `heldMsat` the part
  still in its task type's hold, `withdrawableMsat` the rest; `payees` the
  workers with a balance. The earning is held by the task store's clock.
  `accepted` is ranged: the answers accepted in the range and the sats they
  earned, by UTC day (every task type summed), each day with what of its
  answers was taken back since (`takenBackAnswers`, `takenBackMsat`: a
  take-back counts on its answer's day, so a past day can still move within
  the hold); `takenBack` is the range's total of those. A day's net is
  `msat − takenBackMsat`. `outMsat` is now: the workers' payouts on their
  way (`plans/human-steps.md` §8.2), their amounts — no longer owed, not yet
  paid. `paidOut` is ranged: the payouts paid, from the `withdrawal`
  entries with subject `worker`, amounts and the fees the wallet was
  charged, by UTC day. `withdrawn` stays the admin's own. The books check
  needs nothing more: `expectedMsat` counts every send and every pending
  one, a payout's included, and a payout leaves `coverMsat` as it was (the
  worker pays the fee).
- `received`, `deposited`, `withdrawn` and `purchases` are ranged; under a
  `prefix` or `package` they are empty (they are the wallet's, not a
  package's). `deposited` is sats an admin added by hand (Add sats, below):
  never credit, never earnings.
  `withdrawn` is a person's withdrawals; `purchases` is credit this strut
  bought from other struts (item 9, `remote/buy-credit`), the same payer's
  other sends.
- `pending`: sends still out. `answered: true`, the wallet answered
  `pending` (read again every minute until it settles or fails);
  `answered: false`, its pay call never answered. `payer` is the wallet it
  went through, and it is read only through that one (`otherWallet` when
  another is set now). `stale`: past its invoice's expiry and an hour — the
  Sphinx mixer keeps the debit of a payment its LSP never answered and
  never refunds it, so the daemon answers `pending` forever — and no longer
  polled: a person reads it once more, or records it as paid or drops it.
  A worker's payout (`purpose: "worker"`) is stale a day after it was sent,
  and is then cancelled, not left: `cancelAt` is when the wallet took the
  ask, and it is read every minute until the wallet says how it ended
  (plans/human-steps.md §8.2, ruling 11). With no `cancelAt` the wallet
  could not cancel it, and a person decides as above.
  `reading`: a read is in flight. `lastError`: what the last read said.
- `wallet`: `GET /earnings/wallet`'s fields (`pay` true when there is a
  payer), the balance at the rate of the moment (or `error`), and the
  books' check: `expectedMsat` is everything received and deposited, less
  every send and its fee and less what is still out (`pendingMsat`), all
  time (with `wallet=1`, deposit invoices that settled since they were last
  read are recorded first);
  `differenceMsat` is balance − expected (more: money that came some other
  way, or a paid invoice whose credit was never used; less: money that left
  some other way). `owedToWorkersMsat` is `workers.owedMsat`, also under a
  `prefix` or `package`, and `coverMsat`, when the balance was read, is
  balance − owed to workers: below 0, the wallet is short of what workers
  are owed. No sats move for what is owed, so `expectedMsat` does not count
  it. The credit owed as service is not added in: it is owed as runs, not as
  sats.

`400` for a day that is not `YYYY-MM-DD`, `from` after `to`, a `by` not in
the list, a `prefix` or `package` that is not `publisher/name`, or both.

### `GET /earnings/entries`

Newest first, `limit` (50, at most 500) before the seq `before`. `kind`
(`payment`, `hold`, `charge`, `carry`, `expiry`, `withdrawal`) keeps one
kind; `runId` one run's (its hold and charge: the run overview's
"Charged"); `token` one credit token's, with its balance as `token`
(404 for a token not in the ledger). Dollars as in `/earnings`.

```json
{ "entries": [
  { "seq": 88, "at": 1794354873686, "kind": "withdrawal", "msat": 50000000, "ref": "<payment hash>", "feeMsat": 60000, "actor": "evan-1", "usd": 48.62 },
  { "seq": 31, "at": 1794354832100, "kind": "charge", "token": "<id>", "usd": 0.25, "subject": "workflow:acme/voxel/rig", "runId": "1794354831528", "cost": 0, "outcome": "success" }
] }
```

### `POST /earnings/withdraw`

```json
{ "invoice": "lnbc500000n1…", "msat": 50000000, "maxFeeMsat": 250000 }
```

Pays the invoice through the PAYER (`src/payments/payer.ts`): the
wallet's pay credential — the daemon's pay token (`POST /pay`,
`specs/LIGHTNING.md`) or an NWC connection that may pay (`pay_invoice`).
`msat` is the amount the person CONFIRMED: an invoice for any other
amount, or one that names none, is refused, so what was shown is what is
paid. `maxFeeMsat` defaults to the Sphinx LSP's own routing-fee limit,
0.5% of the amount or 5 sats when that is more (`src/payments/fee.ts`);
an NWC wallet takes no cap, so its own limit applies. Answers `200`:

```json
{ "state": "settled", "paymentHash": "<hex>", "msat": 50000000, "feeMsat": 60000, "maxFeeMsat": 250000,
  "entry": { "seq": 88, "kind": "withdrawal", "msat": 50000000, "feeMsat": 60000, "actor": "evan-1", "usd": 48.62 } }
```

- `settled`: recorded as ONE `withdrawal` entry — who asked (`actor`), the
  amount, the fee the wallet was CHARGED, the payment hash, and the dollars
  at the moment. The Sphinx mixer takes its routing fee only from what is
  left after the amount, and none when too little is, so the payer reads
  the balance before it pays and books the fee taken; `routingFeeMsat` says
  what the route reported when that differs. The same invoice again pays
  nothing and answers `existing: true`.
- `pending`: sent, no answer yet. Kept on file
  (`<dataDir>/payments/withdrawals.json`) with the wallet it went through,
  read again every minute, by asking again with the same invoice and by
  `…/read`, and recorded once when it settles. ONE pay or read of a payment
  is in flight at a time and a second caller joins it; a caller is answered
  within 25 s, `reading: true` when the wallet has not answered yet (the
  read goes on and records), so no request waits on the daemon's 60 s.
  With the daemon, reading it POSTs the invoice again (the daemon has no
  read for a payment, and pays a FAILED one again); one whose pay call
  never answered is read in the background only once its invoice expires,
  since the daemon would pay one it never saw.
- `failed`: `error` is the wallet's words; nothing is recorded, and the
  same invoice may be paid again. An NWC `pay_invoice` that answered at all
  is never `failed` unless the wallet said so: with no preimage that
  proves it, it is `pending`.

Refusals answer `{ error, code, walletCode? }`:

| Status | `code` | |
| --- | --- | --- |
| `400` | `not_an_invoice`, `no_amount`, `amount_mismatch`, `expired`, `bad_fee`, `bad_request` | before anything is sent |
| `400` | `wallet_refused` | the wallet refused it before sending, as it came; `walletCode` is the wallet's own: `max_fee_too_low`, `own_invoice`, `expired`, `bad_request`, NWC's `INSUFFICIENT_BALANCE` |
| `409` | `no_pay_credential` | the wallet has no pay credential (Withdraw is disabled, saying so) |
| `409` | `other_wallet` | the invoice is out through another wallet than the one set now: set it back, or resolve it |
| `409` | `short_of_workers` | paid, the amount and its whole fee cap would leave the wallet holding less than what workers are owed (ruling 7, below) |
| `409` | `balance_unknown` | workers are owed and the wallet's balance cannot be read now |
| `502` | `wallet_unauthorized`, `wallet_bad_answer` | the wallet refused strut's pay credential (a rotated pay token), or answered something strut cannot read: kept as pending, since it may have gone — never dropped |
| `503` | `wallet_unavailable` | no answer: it may have gone, so it is kept as pending (`answered: false`) |

**Short of what workers are owed.** Some of the wallet's sats are workers'
(`plans/human-steps.md` §8.1, ruling 7: 5a warned, 5b refuses, §8.2). The
route refuses `409 short_of_workers` when the amount and its whole fee cap
out would leave the wallet holding less than what workers are owed, held
and withdrawable — the balance read at that moment — and `409
balance_unknown` when workers are owed and the balance cannot be read. The
check covers every send that is not a worker's: this route and an accepted
`remote/buy-credit` (§20; ruled). A retry of a send already out only reads
it and checks nothing; with nothing owed the balance is not asked. The two
Withdraw dialogs warn first. They read the invoice with
`readWithdrawInvoice` (`src/payments/withdraw-reading.ts`; the
`earnings/read-invoice` step, §14.14) given the balance and
`wallet.owedToWorkersMsat`, which answers `shortOfWorkers: { afterMsat,
owedMsat, shortMsat }` when the amount and its whole fee cap out would
leave less than what workers are owed (`afterMsat` the least it leaves,
never below 0).

No step, builder tool or app page reaches the payer: it is never on the
services bag. The second door that calls it is an accepted
`remote/buy-credit` proposal (§20), through the same service with
`purpose: "purchase"`: its sends are pending, read and recorded the same
way, and land in `purchases`. The third is a worker's own `task/withdraw`
(§22, "Withdraw"): a keysend to the worker's Sphinx address, purpose
`worker`, pending, read and recorded the same way — its key is its
`paymentHash` in `pending` and the routes below — landing in
`workers.paidOut`. `POST /earnings/withdraw` never pays one
(`400 worker_send` for `purpose: "worker"`).

### `POST /earnings/withdrawals/:paymentHash/read` and `…/resolve`

`…/read` (no body) reads a send still out NOW, through the wallet it went
out through, and answers as `POST /earnings/withdraw` does (`existing:
true` once it is in the books). `404 not_pending` when nothing with that
hash is out; `409 other_wallet`; `409 no_pay_credential`.

`…/resolve { "action": "paid" | "drop", "feeMsat"? }` settles one by hand,
for a send the wallet will not say more about — a stale one, or one that
went through a wallet no longer set. `paid` records it as one `withdrawal`
entry (its purpose and who asked kept; `feeMsat` the fee, when known, else
0) and answers `{ action, entry }`; `drop` forgets it and records nothing.
`409 reading` while a read of it is in flight; `404 not_pending`. Both act
on a worker's payout too, by its key, through the same hooks as `POST
/tasks/payouts/:key/read` and `…/resolve` (§22): `paid` settles the payout,
the worker charged the amount and the fee up to its cap; `drop` fails it and
gives its reserve back to the worker.

### `POST /earnings/deposit` and `…/deposits/:paymentHash/read` — Add sats

Sats INTO this server's wallet, paid by an admin from their own: what the
server buys credit at other struts with (§20) before it has sold anything.
The invoice is made by the wallet's receive side, for an hour, and kept on
file (`<dataDir>/payments/deposits.json`) until it settles or expires; it
is read every minute, and when `GET /earnings?wallet=1` is read, so one
paid after the page closed, or across a restart, still lands in the books.
Once settled it is one row in the ledger's `deposits` table, by payment
hash, with what SETTLED and who asked: never credit on a token, never
earnings, not a ledger entry; only the books' check counts it.

```json
{ "sats": 50000 }
```
`sats` alone, a whole number from 1 to 10,000,000 (`400 bad_amount`).
Answers:
```json
{ "state": "pending", "paymentHash": "<hex>", "msat": 50000000, "expires": "2026-11-11T19:40:00.000Z", "invoice": "lnbc500u1…" }
```
`409 no_wallet` with no wallet set; `503 wallet_unavailable` when the
wallet cannot be reached, `502 wallet_refused` when it refused.

`…/deposits/:paymentHash/read` (no body) reads it now and answers the
same shape: `pending` (with the invoice; `error` when the wallet could
not be asked just now), `settled` (with `deposit: { at, msat,
paymentHash, actor? }`, `at` ISO 8601, and no invoice), or `expired`
(forgotten, nothing recorded). A deposit already in the books answers
`settled` without asking the wallet. `404 not_found` for one never asked
for here, one that expired, or one the wallet no longer knows (another
wallet was set since: forgotten). An invoice the wallet cannot be asked
about stays `pending`, and is forgotten a day past its expiry.

### `earnings/read` — the same read as a step

`effect: "read"`, over `ctx.services.earnings` (reads only):
`{ days?, from?, to?, by?, package?, wallet? }` → `GET /earnings`'s answer.
`days: 7` is the last seven days counting today. Under `ctx.app`, only a
first-party page's call or run, for a viewer who is an admin here.

## 20. A strut that buys — credit held at other struts (`plans/paid-runs.md` §10)

What THIS strut does at another strut's public door (§17.4, §17.5, §17.7):
the CVE case, an hourly automation that runs a workflow another strut
sells. No peer record; any strut server's URL. `src/remote.ts`, the
`remote/*` steps.

**The seller** is a base URL, https only (the credit held there is a bearer
credential): `https://cve.example`, or a strut under a path,
`https://swarm.example:3355/lab`. A trailing `/` or `/public` is dropped,
the host lower-cased. Every request to it goes through a guarded http: no
loopback, private, link-local or reserved address, nor a name resolving to
one; redirects followed by hand, and a redirect to another origin carries
no `Authorization`. **`STRUT_REMOTE_LOCAL=1`** (`createStrut({ remote: {
local: true } })`) is for a dev box or a LAN — two struts on one machine, a
home box on `192.168.x`: an `http:` seller is allowed, and loopback and
private addresses pass; a link-local one (the cloud's metadata at
`169.254.169.254`) never does. Off by default: the credit is a bearer
credential.

**The credit** held at a seller is ONE L402 token (§17.5), kept in
`entitlements.json` beside `payments.json`, encrypted, under names no step
reads. A step presents it (`Authorization: L402 <macaroon>:<preimage>`)
and never sees it.

### The steps

| Step | | |
| --- | --- | --- |
| `remote/list { url }` | read | `{ seller, runnable, credit }`: the seller's `GET /public` `runnable` list (§17.2), and what is held there — `{ held, remaining_usd?, remaining_sats?, held_usd?, expires?, expired?, replaced?, error?, buying? }`, read with `GET /public/credit` |
| `remote/run-workflow { url, workflow, input?, key?, signIn? }` | spends | `POST <seller>/public/workflows/:name/run` (with `signIn: true`, as the run's person: below), then the launcher's view (`?wait=25`) until the run is charged: `{ seller, workflow, runId, status, output?, error?, charged_usd?, credit?, durationMs, existing? }` — `status` `success`, `error`, `cancelled`, or `stale` when the seller reports the run cut off and nothing resumes it for ~5 minutes |
| `remote/call { url, type, config? }` | spends | `POST <seller>/public/steps/:type/run { config }`: `{ seller, type, output, credit? }` |
| `remote/buy-credit { url, usd }` | buys | a PROPOSAL an admin accepts (below) |

- **Spending needs no ask** (decision 16): an agent or an automation with
  the step spends what is held. With no credit, or too little, the step
  fails and pays nothing: `payment_required: <seller> asks $2.50 (2500
  sats) for a run of cve/scan: this strut server holds no credit there. …
  an admin buys credit there with remote/buy-credit { url, usd: 2.5 }`
  (the 402's price; `short`, `expired` and `replaced` said as such). A
  token the seller refuses is `token_refused:`; a 404 `not_found:`; a 429
  or 5xx `remote_unavailable:` with `try again in N s`; other 4xx
  `remote_refused:` with the seller's words. A `replaced` token, when the
  token held changed since it was read (a purchase settled meanwhile), is
  sent once more with the new one.
- **What the seller charged is the step's cost.** Its output is marked with
  it (`withUsage`: no model call, the dollars charged), so the calling run's
  `totals.cost`, a public run's markup and its daily cap count it.
- **Never spent by a stranger or another strut** (decision 16's "no ask"
  is for this strut's own agents): in a run whose tree is a stranger's
  public run, a run another strut launched on the peer key without a
  person's credential, or a run started from either (a job, by
  `startedBy`), `remote/run-workflow` and `remote/call` fail with
  `spend_refused:` and reach nothing. A run a PERSON's credential launched
  (`peer:person`) is this strut's own person and spends.
- **Signing in as the run's person** (`signIn: true`; `remote.launch(…,
  { signIn: true })` from a custom step): the seller's run is for the
  person this run is for — its principal, never a name a step passes — as
  if they had signed in to a public app there (§13.2, §17.4). This strut
  keeps a P-256 key for each person (made at their first sign-in, in
  `entitlements.json` as `ENTITLEMENT_KEY_<sha256>`, never read by a step;
  one per person and seller where the seller's challenge asks a key per
  domain), signs the seller's challenge with it (method `key`), sends the
  person's name here with it (for showing there), and sends the session as
  `x-strut-visitor` on the launch. The KEY is the identity: the seller
  names them `p256:<key>` at every sign-in, across sessions and restarts.
  The session is held in memory (a restart signs in again), renewed 5
  minutes before it ends, and signed again once when the seller answers
  `401 visitor_session`. A run that is for nobody (no actor, and its
  workflow no owner) fails `sign_in_needs_person:`; a seller that offers no
  `key` sign-in `sign_in_refused:`, naming what it offers. Without
  `signIn` a launch is anonymous, as before.
- **A launch is never two runs.** It carries a `key` — by default the
  step's own (its run and path), the same on every retry — and the seller
  returns the run that key started while it is in flight (§17.4). A launch
  the seller turns away for a moment — a 429 at its in-flight limit, a
  drain's 503, any 5xx, no answer (a lost 202) — is tried again under that
  key, up to 5 times, honouring `Retry-After` (one over 2 minutes, a day's
  cap spent until midnight, is not waited for). The handle is journaled at
  `<path>#launch` (no run token in it), so a resume of the calling run waits
  on the run it launched, ended or not. The run token is kept by this
  strut (in the seller's record) while the step waits, at most 7 days,
  never in a run log. Cancelling the calling run cancels the remote one.
- **A remote run is waited out.** It is the seller's and charged whether
  or not it is read, so a seller that does not answer (restarting, a
  proxy's 502, a 429) is read again after a wait that doubles to 30 s, for
  as long as the calling run waits; only the seller not knowing the run or
  its token (404, 401, 403: `run_unknown:`) ends the wait, and the run's
  cancel stops it.
- **A tool call is never sent twice**: the seller's door takes no key. A
  call that FAILED there — `step_failed`, `result_too_big`, `timeout`,
  which the seller charged its cost — is `failed_charged:`, never "try
  again"; one whose answer was lost is `may_have_run:` (it may have run and
  been charged: read the credit left with `remote/list`).
- They are spending steps: never a page's call (`step_run`), never a public
  tool, never an AI-published app's grant, and a closure that reaches them
  `spends`. The job and builder seeds grant all four; the orchestrator
  `remote/list` and `remote/buy-credit` (a turn never waits on a run).

### Buying — `remote/buy-credit { url, usd }`

Runs ONLY as a proposal (§12) an ADMIN accepted (`approver: "admin"`, as
`package/install`): a direct call is refused, and the door behind it opens
only for the accepted record on disk of that step, for that seller and
that amount (an edit on the card included). Its card reads the seller's
`/public`: who, what it sells and at what price, what recent runs were
charged, what is held there now, and whether this server's wallet can pay
(`no_pay_credential:` on accept when it cannot: nothing is paid).

On accept:

1. **One purchase per seller at a time.** Another still being paid answers
   `purchase_in_flight:`; accept again once it settles or its invoice ends.
   One the seller never answers for (it rotated its L402 root, stopped
   selling, moved) ends an hour past its invoice when the payer says the
   payment failed or never left; one the payer says SETTLED is kept (the
   seller has the sats): an admin drops it with `DELETE /remote/purchases`.
2. `POST <seller>/public/credit { usd }`, presenting the token held, so the
   new one inherits what is left (§17.5, `carries`).
3. **The challenge is checked before anything is paid** (`bad_challenge:`,
   `quote_too_high:`): the invoice and the macaroon name one payment hash;
   the macaroon is a strut credit token, un-narrowed, its `strut_sats` the
   invoice's amount and its `strut_credit` at least the dollars accepted;
   neither expired; and the sats are within 10% of what this server's own
   rate (§18) makes of those dollars, when it has a reading.
4. The purchase is kept ON FILE, then paid through the payer (§19,
   `POST /earnings/withdraw`'s service, `purpose: "purchase"`): one
   payment per payment hash, booked once as a `withdrawal` entry with
   subject `purchase` (`GET /earnings`' `purchases`).
5. **The token is stored only when its preimage hashes to its payment
   hash** — the payer's, or the seller's `POST /public/credit/claim`
   answer — and replaces the one held.

The proposal's result: `{ seller, usd, sats, paymentHash, state: "stored",
credit }`, or `state: "paying"` when the payment has not settled yet (or
settled and the seller has not seen it). A purchase still out is CLAIMED
every minute (and at boot) until the seller answers `settled` (stored) or
`expired` (the invoice ended unpaid: dropped). The keeper never pays.
Accepting the same proposal again (after a `failed` apply) reuses the
purchase's invoice: a purchase is never paid twice. One sent whose invoice
expired while the seller does not answer is kept, never dropped:
`remote_unavailable: … the purchase is kept and claimed every minute` —
until the payer says it never left (above). A withdraw error on a purchase
already handed to the payer never drops it.

### `GET /remote/credit`

Full scope only (the deployment key, an admin's session), like §19.
`{ sellers: [{ seller, credit?, purchase?, runs }] }`: per seller, the
token held (`tokenId`, `paymentHash`, `boughtAt`, `usd`, `sats`,
`expires`, `carried?`, `proposal`), the purchase still being paid
(`proposal`, `usd`, `sats`, `msat`, `paymentHash`, `at`, `sent?`,
`lastError?`), and how many remote runs it waits on — never a macaroon, a
preimage or an invoice. `?balance=1` adds each seller's `balance`, read
from it (`remote/list`'s `credit`).

### `DELETE /remote/purchases?seller=<url>`

Full scope only. Drops the purchase still being paid at that seller —
for one the seller will never answer for — so the next `remote/buy-credit`
there can go: `{ seller, dropped? }` (`dropped` as `GET /remote/credit`
shows a purchase; none when there was nothing). `409
purchase_in_flight` while one is being paid at that moment; `400` for a
URL that is not a seller's. Nothing is paid or refunded: whether its
payment went is the payer's (§19, `…/withdrawals/:paymentHash/read`).

## 21. Serve mode — one package's app at a domain (`plans/app-repos.md` §4)

A strut started with `STRUT_SERVE=<ref>` (`createStrut({ serve: { ref, url? }
})`) is the box one package's app is served from (`src/packages/serve.ts`;
`deploy/app/` runs one). The ref is one the install takes: a bare
`publisher/name` through the followed indexes, `pk:<key>/<publisher>/<name>`
with `STRUT_SERVE_URL` (the publisher's `…/packages/catalog?public=1`),
`git+https://host/org/repo@<branch|tag|commit>[#<folder>]` (§16,
"Installing from a repository"; a private one read with the token for its
host, "Git credentials by host"; `STRUT_SERVE_TOKEN_SECRET` is no longer
read), or `file:/path`.
At boot, in the background, the box DEPLOYS the ref:

1. the ref into the package cache;
2. the package's `serve.yaml` read and checked (below) — a bad one stops
   the deploy here, nothing written;
3. the package installed through the distro's door (§16: no ask, an item
   the package wrote fast-forwarded);
4. `serve.yaml` checked as `PUT /public-view` checks a `runnable` list
   (§17.1), the app HELD at the version just installed (§14.5), and the
   public view record written whole from it.

A deploy that cannot resolve, install or apply leaves the previous one
serving, and `GET /serve` says why. The ref is then FOLLOWED:

- **A `git+` ref follows its branch** (`plans/app-repos.md` §4.3): fetched
  every `STRUT_SERVE_POLL_MINUTES` (5; `0` = at boot and on a ping only)
  and on `POST /serve/sync`. A commit still serving is answered from the
  cache; a commit that moved whose package's digest did not deploys
  nothing (`serving.commit` follows it: the same tree serves); a moved
  digest deploys, each version it writes recording the commit
  (`upstream.commit`). A rollback is a revert on the branch.
- **Any other ref** is followed as a subscription is (§16): read again at
  `STRUT_DISTRO_POLL_MINUTES` and on the publisher's ping (`POST
  /packages/subscriptions/sync { key }` naming a `pk:` ref's key, or a
  name's once resolved), and deployed when its digest moved.
`strut/jamie` and `strut/knowledge` are not seeded on a served box.

**`serve.yaml`**, a top-level file of the package (in the digest; a strut
build writes it from `BuildRequest.serve`, §16):

```yaml
app: game                       # apps/game: what / shows (required)
title: Moon Lander              # <title>, og:title (default: the app's title)
description: Land softly.       # og:description (default: the app's)
image: apps/game/public/og.png  # og:image: an image file in the package (.png, .jpg, .gif, .webp, .svg)
reads: [score-board]            # the app's public reads (§17.3): step types
runnable:                       # §17.1's runnable items
  - { kind: workflow, name: ghost, base: 0.002, markup: 1.3, capUsd: 0.05, dailyCapUsd: 5 }
concepts: [Moon Lander]         # Concept roots in the public view
signIn: [key, lnurl, nostr]     # how a visitor signs in (§13.2): key, ticket, lnurl, nostr, sphinx; default [sphinx], [] for none
visitorKey: domain              # a child key per domain (§13.2); default root
limits: { writesPerDay: 500 }   # per-visitor daily limits over strut's (writesPerDay, launchesPerDay)
```

Names are the package's own, resolved package-first (`ghost` is
`acme/moonlander/ghost` when the package holds it, else the name as
written) and written whole into the record; `app` must be one of the
package's apps. Any other field is refused, so a newer strut's file fails
the deploy whole. The record it writes:
`{ apps: [{ name: <app>, reads }], runnable, concepts, visitors? }` —
`visitors: { signIn, visitorKey?, limits? }` unless the file says only strut's default (no `signIn`, or `[sphinx]`, with nothing else) —
every other list empty.

**`/` is the app.** Every page the UI serves on a served box — `GET /`,
`/index.html` — carries `<meta name="strut-serve" content="<app>">` (empty
before the first deploy: the page says nothing is served yet), the title,
the app's manifest icon as an SVG favicon, and `og:title`, `og:description`,
`og:url`, `og:image` (absolute against `STRUT_PUBLIC_URL`, else the
request's origin). The UI reads the meta and draws the app alone as a
visitor's page (§17.3; `web/src/page.ts`) whatever the query, `?input=`
and `?theme=` as for any app alone. `/?shell=1` with the key (a session,
`?key=`, the key kept in the browser) is strut's own UI; a visitor never
sees it. Every other route keeps its credential; `/public/*` is open as on
any strut with a public view.

| Route | |
| --- | --- |
| `GET /serve` | the deploy state (below). FULL SCOPE: a peer or a person token is `403`; `404` when nothing is served |
| `GET /serve/image` | the `image` `serve.yaml` names, from the serving package, under `CSP: sandbox`. Open to anyone; `404` without one |
| `POST /serve/sync` | a push webhook (GitHub, GitLab, Forgejo: point it here, no secret): fetch the served ref now → `202 { status: "syncing", at }`. At most one fetch a minute: a ping inside the minute is `202 { status: "queued", at }`, one fetch at `at` whatever the pings meanwhile. The body is not read. **Open to anyone on a served box** (all it can do is make strut read the ref it already follows); elsewhere behind the key, and `404` |
| `PUT /public-view` | `409 { error: "serve_owned: … serve.yaml writes the public view at every deploy …" }` |

```jsonc
// GET /serve (ServeStatus)
{
  "ref": "pk:fesbp7why3…/acme/moonlander",
  "url": "https://publisher.example.com/packages/catalog?public=1",
  "serving": {                          // absent before the first deploy
    "package": "acme/moonlander", "version": "1.2.0", "digest": "sha256:…",
    "ref": "pk:…",                      // what it was deployed from
    // "commit": "8f2c…",              // a git+ ref: the commit serving (deployed, or a later one with the same digest)
    "app": "acme/moonlander/game", "appVersion": "v3",   // the version visitors open
    "at": "2026-11-10T18:00:00.000Z",   // the last deploy
    "page": { "app": "acme/moonlander/game", "title": "Moon Lander", "description": "…", "image": true, "icon": "<svg…>" },
    "image": "apps/game/public/og.png"
  },
  "fetchedAt": "2026-11-10T18:10:00.000Z",   // the last time the ref was read
  "error": "serve_invalid: serve.yaml: app: \"nope\" is not an app of acme/moonlander (it holds game — apps/<name>/)",
  "errorAt": "2026-11-10T18:10:00.000Z",
  "errorDigest": "sha256:…",           // the digest that deploy was of, when it read the ref
  // "errorCommit": "8f2c…",           // and its commit, for a git+ ref
  "deploying": false
  // "pingAt": "2026-11-10T18:11:00.000Z" // a POST /serve/sync waiting for its minute
}
```

The state is kept in `<dataDir>/serve.json`, so a restart whose ref no
longer resolves still serves what it served. `error` is cleared by the next
deploy that serves, or a read that finds the ref back at what is serving.

## 22. Tasks — people as a step of a workflow (`plans/human-steps.md` §5, §6)

A workflow asks a PERSON with a `human` step (specs/SPEC.md §4.1.9): it
makes a TASK of a task type in the task store (`src/tasks/`) and the run
waits, out of memory, until a WORKER answers it. A worker answers in a
WORKER APP — an ordinary app — through the `task/*` steps on the app door,
and the staff run the task types and the workers through the `/tasks`
routes below; the builder asks an admin for a type with `task/set-type`
("Asking for a task type" below). A task type may PAY: an accepted answer earns its worker
sats, held a while before they can be withdrawn (`plans/human-steps.md`
§8.1; "Pay" below), and the worker WITHDRAWS what passed its hold to their
own Sphinx address (§8.2; "Withdraw" below). A task type may also mix TESTS among its tasks — tasks whose answer
staff know — to qualify and score its workers (`plans/human-steps.md` §7;
"Tests, grading and standing" below) — and let a `human` step ask several
workers, settling when enough agree ("Copies" below). Staff mark each
answer `ok` or `rejected` after the fact ("Review" below). A task type is
OPEN by default: any signed-in worker who is not suspended or banned takes
its tasks with no grant from staff, and staff may make one invite-only
("Open task types" below).

### The worker's steps — through an app's `step_run`

The worker is ALWAYS the page's viewer (the connection's actor): no step
takes an actor, and a page cannot name another worker. Each step runs only
as an app page's own call (`step_run` on `POST /mcp` or `POST
/public/mcp`), never as a workflow's step or an agent's tool, and is never
kept as a run (`worker: true` on the step's definition). The app must name
the step in `grants.steps`. The worker's calls of the task store reach that
call alone: no other step, workflow, agent tool or proposal finds them on
`ctx.services.tasks`, which carries the `human` step's `ensure` and
`task/reply`'s `reply`, `task/group-status`'s `groupStatus`, `task/adjust`'s `runAdjust` and `task/leases`' `runLeases` alone, each held to the run that calls it
(`plans/human-steps.md` §9.2); the staff's calls are the routes below.

| Step | Config | Answers |
| --- | --- | --- |
| `task/next` | `{ type?, wait?, invite?, task?, from? }` | `{ lease, type, show, files, expires, answer, payMsat, payOn?, attachments? }` or `{ none: true }`: `payOn: "ok"` when the answer earns `payMsat` only once a verdict says ok. `task`: the one task the worker picked ("Picking a task" below). A kept type's task adds `kept: true`, `saved: { answer?, files }`, `payPer?` and `from?`; `from` starts one from a handed-in task that was sent back ("Kept tasks" below) |
| `task/save` | `{ lease, answer?, add?, remove?, done? }` | `{ ok: true, answer?, files: [{ name, mediaType, size, path, mark? }] }`: a kept task saved as the worker goes, answered as it now stands ("Kept tasks" below) |
| `task/list` | `{ type? }` | `{ tasks: [{ task, type, show, payMsat }], more? }`: the open tasks the worker may pick from, of the app's types saved `pick` ("Picking a task" below) |
| `task/submit` | `{ lease, answer?, attachments? }` | `{ ok: true }`. `answer` may be left out only on a kept task, whose saved answer is then the one handed in |
| `task/skip` | `{ lease, reason?, all? }` | `{ ok: true }` |
| `task/file` | `{ lease, path }` | `{ path, mediaType, bytes, text }` or `{ …, base64 }` (`truncated: true` past 10 MB), as `run/files` answers |
| `task/me` | `{ all?, invite? }` | `{ actor, status, types: [{ name, title?, app, payMsat, qualifying, standing, waiting }], holding?: { type, expires, lease }, balance: { heldMsat, withdrawableMsat, totalMsat, nextReleaseAt? }, pendingMsat?, payout: { on, why?, minMsat, dayLeftMsat, maxMsat, out? }, rate?: { perBtc, at, source }, xp?: { sats, level, fromSats, toSats? } }`: `xp`, their XP and level (plans/worker-progress.md, src/payments/levels.ts) — everything they ever earned here in whole sats, accepted less taken back, which withdrawing never lowers; Level 1 at 1k sats, 2 at 2.5k, 3 at 5k, then from 10k at Level 4 round steps (12k, 15k, 20k, 25k, 30k, 40k, 50k, 60k, 80k) and ten times as much every ten levels (1 BTC at Level 44), the last level, 118, at 21M BTC; `toSats` absent at the top; absent with no ledger; `rate`, the exchange rate this server trusts (`GET /rate`'s, src/payments/rate.ts), units of each currency per bitcoin by ISO 4217 code (`perBtc.USD`, `perBtc.EUR`, …), for a page to show fiat beside sats — sats are what is paid; absent when no rate can be read (waited on at most 1.5 s; the kit's `fiatOfMsat(msat, rate, "EUR")`); `pendingMsat`, what their answers on types that pay on ok will earn once OK'd (not in `balance`; absent when nothing waits) |
| `task/history` | `{ all?, group?, groups?, kept?, lease? }` | `{ items: [{ lease, type, ask?, taken, closed?, status, earned?: { msat, releases, takenBack? }, pending?: { msat }, reply?: { show?, files?, at }, group?, review?: { verdict, why?, marks?, at, byRun? }, kept?: { count, first?, answer?, from?, files? } }], groups?: [{ group, type, tasks, answers, ok, rejected, unreviewed, first, last, status, statusAt?, why? }] }`: with `group`, every answer of theirs in it (at most 1000) instead of the newest 50; `groups: true` adds their own groups, their answers alone counted, each with the status staff set (never who set it); `review.byRun` when the task's own run gave the verdict (`task/reply`'s `verdict`), its reply then the message to the worker ("A run's reply", §22) |
| `task/group-submit` | `{ type, group, status?, why? }` | their own `TaskGroup` (no `workers`, no `statusBy`): the group moved to `submitted` (the default) or back to `open`; `404 unknown_group` unless they answered in it, `409 group_done` for a done group ("A group" in "A run's reply", §22) |
| `task/withdraw` | `{ msat }` | `{ state, key, msat, feeMsat, maxFeeMsat, error? }` ("Withdraw" below) |

- **`task/next`** leases the oldest open task of a type the worker holds a
  live grant for that THIS app draws (the type's `app` is the calling
  app's name), or of `type` alone — refused `wrong_app` for a type another
  app draws. An OPEN type of this app the worker never held (asked by name,
  or any with no `type`) is entered first: the ask records their grant
  ("Open task types" below). The worker's own live lease comes back as it is (a page that
  reloads gets its task again); a live lease of a type not asked for is
  `lease_held`. `expires` is epoch ms; `answer` is the type's answer
  schema; `files` the paths the `human` step named. `wait` (seconds, 0 to
  25) holds the call until a task appears — woken when one is made or
  skipped, a grant changes, or the sweep frees one — then `{ none: true }`.
  `payMsat` is what an answer earns (msat, 1,000 to a sat; 0 unpaid): the
  type's pay when the lease was TAKEN, locked — a change of pay reaches the
  next lease, never one in hand. A type with tests may hand out a TEST in
  place of a task, and only tests while the worker qualifies: the same
  fields from the same code, answered, skipped and timed out the same way,
  its files the test's own copies under the same paths. `attachments`,
  present when the type takes files with an answer, is its rule `{ max,
  min, types }` ("Files from a worker" below).
- **`task/submit`**: once per lease, before it expires, checked against
  the type's answer schema (`bad_answer`). It settles the task, and the
  waiting run goes on with `{ answer, by, task }` — for a task asked of
  several workers, once every answer is in and the type's rule decides
  ("Copies" below). `attachments` are the files the type takes with an
  answer, `[{ name, mediaType?, data }]` as `POST …/run` takes them (`data`
  base64 or a data URL, or `upload` for one sent in parts; at most 10, 5
  MB an image, 200 MB another file and together), then held to the type's rule: a type with none refuses any;
  too few, too many or a type it does not take is `bad_answer`, and the task
  stays the worker's. They are saved in the task's run before it settles
  ("Files from a worker" below). An answer under a paid
  lease is then owed to its worker: booked in the ledger (`pay`, one row
  per lease). A booking that fails never fails the answer: the store's
  sweep books it within a minute, once.
- **`task/skip`**: the task reopens for another worker, never this one.
  `all: true` takes the lease of a type any app the caller can open here
  draws, as `task/me { all }` lists (else `wrong_app`), still only the
  caller's own (`no_lease`): the worker dashboard's Let go of the task in
  hand, `task/me`'s `holding.lease`, whichever app draws it.
- **`task/history`**: the worker's own tasks of the types this app draws,
  newest first, at most 50 — their dashboard's list. `ask` is what the task
  asked as they saw it (`show.ask`, else `show.title`, else a string `show`;
  at most 200 characters); `taken` and `closed` epoch ms; `status` how it
  ended (`open`: in hand; `submitted`: answered; `skipped`; `expired`: ran
  out or closed); `earned` on a paid answer: what it earned, when its hold
  ends (`releases`), and `takenBack: true` once it was taken back. Never the
  run, other workers' answers, whether it was a test, or why anything was
  skipped, closed or taken back. `reply` on an answer of theirs the
  workflow replied to ("A run's reply" below): never on a skipped or
  run-out lease. `all: true` reads the tasks of every app
  the caller can open here, as `task/me { all }` does. A host's own task
  store without `history` answers `{ items: [] }`.
- **`task/file`**: only a path on the task's `files` (`not_listed`
  whatever else the run holds), only through the caller's own live lease;
  read where the run's files are (the job's directory on a job run, else
  the run's artifacts). Through a lease the caller ANSWERED, on a task its
  run replied to, only a path the reply's `files` lists (`not_listed`
  otherwise, the task's own files included), whatever the worker's status
  now; with no reply such a lease is `lease_closed`, as before.
- **`task/me`**: the first call of an actor the store has not seen writes
  them as a `new` worker. `types` are those they hold that this app draws,
  then this app's open types they may enter (none for a suspended or banned
  worker; only reading, so nothing is recorded), each with what an answer earns now (`payMsat`) and whether they are
  `qualifying` for it: every task they get of it is a test until they
  qualify, so tasks arrive at once (a flag, never a score); whether it is
  `standing` (work of it whenever they ask: their ask makes the task); and
  how many of its tasks are `waiting` that they could take (open, not past
  due, never held by them, wanting another answer — whatever they hold now;
  0 for a standing type, whose tasks exist only once asked for).
  `holding` is the task in their hand, of one of those types: `task/next`
  hands it back before any other and refuses another type (`lease_held`)
  until it is answered or skipped. With `all: true` the types (and
  `holding`) are those of EVERY app the caller can open here, each naming
  its `app`: on the public door, the public view's apps; on a member's door,
  every app. strut/tasks's dashboard lists them so; `task/next` still hands
  out only the calling app's (`wrong_app`), so a type of another app is
  worked by opening that app. `balance` is what they
  are owed here, in msat: `totalMsat` (earned, less taken back), of which
  `heldMsat` is still in its hold and `withdrawableMsat` past it;
  `nextReleaseAt` (epoch ms) when the next held earning releases. Zeros
  with nothing earned; a payout on its way is already out of it. A worker's
  status touches no earning: a suspended or banned worker still reads
  theirs. `payout` says whether they may withdraw now ("Withdraw" below).
- A `submit`, `skip` or `file` by a lease of a type another app draws is
  `wrong_app`.

Refusals are step errors whose message begins with a code: `not_active`
(the worker is `suspended` or `banned`, or `new` with nothing they may
enter here: only `task/me` answers), `not_granted` (a type they do not
hold: invite-only, revoked, or a paid open type that asks newcomers to
qualify and is short of ready tests — the message says which), `wrong_app`, `lease_held`, `no_lease` (not the caller's),
`lease_closed`, `lease_expired`, `task_closed`, `bad_answer`,
`not_listed`, `no_file`, `unknown_type`, `bad_request`, `too_many`, and
`task/withdraw`'s own ("Withdraw" below).

**Who may call them.** A member's page (`POST /mcp`, a member's session or
a person token) as that person. A SIGNED-IN visitor's page (`POST
/public/mcp`, §17.3; the app in the public view, its sign-in on): the
visitor is the worker. An anonymous visitor is refused ("sign in first").

**Budgets.** The task store's own: 120 worker calls a minute per worker
(`TASK_CALLS_PER_MINUTE`, `too_many`); a held `task/next { wait }` counts
once. A `/public/*` request carrying the visitor session of an ACTIVE
worker counts against that worker, 240 a minute
(`TASK_REQUESTS_PER_MINUTE`), not against the address's 1,200; anyone
else's — a `new` worker's included — against the address. The worker
steps are not a signed-in visitor's daily writes, and the app monitor's
`volume` rule counts them per viewer (`AppWarning.perViewer`).

### The staff's routes — `/tasks`

FULL SCOPE only, reads included: the deployment key or an admin's session.
A member's session, a peer and a person token are refused (`403`). A name
with a `/` (`acme/pet-match`) is one encoded segment (`acme%2Fpet-match`).
A refusal answers `{ error, code }`: `400` (`bad_request`, `bad_schema`,
`bad_answer`, `bad_grader`), `404` (`unknown_type`, `unknown_worker`,
`unknown_task`, `unknown_test`, `not_listed`, `no_file`, `no_answer`),
`409` (`in_use`, `released`, `final`); `501 not_available` for the
take-back, the review, the test routes, the queue and a task's file on a
server whose task store is its host's (which answers none of them).

| Route | |
| --- | --- |
| `GET /tasks/types` | `{ types: TaskType[] }` |
| `PUT /tasks/types/:name` | `{ title?, app, answer, leaseSeconds?, withinHours?, enabled?, open?, starter?, retake?, pick?, paySats?, holdHours?, payOn?, limits?, tests?, copies?, attachments?, standing?, round?, check?, keep?, payPer? }` → `{ type: TaskType }`: the whole type — what is left out is the default (no title, 600 s, 72 h, enabled, open, unpaid, no hold, paid as answered, no tests, no copies, no files, not standing, no round, no check), but `starter`, `retake`, `pick`, `keep` and `payPer`, which keep what the type had (a page that does not know them never clears them; `false` turns one off, `payPer: "answer"` the last). `retake: true` lets a worker be handed a task of the type again ("Taking a task again" below). `keep: true` makes a standing type's task one a worker keeps open and saves to, and `payPer: "file"` pays for each file of its answer ("Kept tasks" below). `pick: true` lets its workers read its open tasks and take the one they choose ("Picking a task" below); `400 bad_request` on a type with `tests`. `payOn` is `"answer"` (the default, never stored), `"ok"` or `null`: `"ok"` pays an answer only once a verdict says ok ("Pay" below; `400 bad_request` otherwise). `check` is `{ step, config? }` or `null`: a sealed step run on each answer before it is accepted ("A check before an answer is accepted" below) — `400 bad_request` for `"equal"` or another shape, `400 bad_grader` naming why when the step is not here or not sealed. `title` is what workers call it, in their language and any words (plans/i18n.md), at most 80 characters, trimmed; empty or `null` is none, and workers read the name (`400 bad_request` past 80 or not a string). `standing` is `{ workflow }` or `null` ("Standing task types" below): `400 bad_request` naming why when the workflow cannot be one. `round` is `{ workflow }` or `null`: a ROUND type, whose tasks that workflow's runs make, one for each item — `400 bad_request` when the workflow is not here or has no `human` step of this type (at any depth: a `foreach`'s body counts; a task named by a template is read with the input defaults and params), and when the type is standing too. `attachments` is the files an answer carries, `{ max, min, types }` over the defaults `{ max: 1, min: 0, types: ["image/*", "application/pdf"] }` (`max` 1 to 10, `min` 0 to `max`, `types` media types, `image/*` a family; `400` otherwise), or `null` for none ("Files from a worker" below). Whether a PAID open type qualifies newcomers on tests is the admin's: nothing is refused for want of them ("Open task types"). A NEW invite-only type is granted to the admin saving it (the request's actor, no qualifying), so they can try it at once |
| `GET /tasks/workflows?type=` | The type editor's "When there is work" picker: `{ type, workflows: [{ name, standing }] }`, the workflows (not sealed) with a `human` step of that type at any depth — each can be its round workflow — and `standing` true for those whose FIRST step is that step (its standing workflow), by name. `400` without `type` |
| `GET /tasks/types/:name/round` | A round type's round (src/tasks/round.ts): `{ type, workflow, input?, items: [{ label, value }], last?: { runId, at, tasks } }` — the items are the workflow's first `json` input whose default is a list (`input`, its name), each labelled by its text and number fields joined ("Bean There – 412 Main St"); none when it has no such list. `last`: the newest round — the run of the type's newest task, when it was made, and how many tasks that run made. `400` for a type with no `round` |
| `POST /tasks/types/:name/round { input? }` | Send a round: the type's round workflow launched as the caller (as `POST /workflows/:name/run` launches), with `input` — the items to send under the input's name — or with none, its defaults sending every item → `{ runId, workflow }`. `400` for an input that is not an object or does not fit the workflow, while draining, or with the workflow off |
| `DELETE /tasks/types/:name` | `{ name, revoked }`: `409 in_use` while a task of the type is open; its live grants are revoked and its tests retired; its tasks on file keep its name |
| `GET /tasks/workers?status=` | `{ workers: WorkerRecord[] }`, newest first, each with its `balance` (as `task/me` answers it) and its `standing` in each type with tests it holds |
| `GET /tasks/numbers?type=&days=` | `{ types: TypeNumbers[] }`: each type's (one with `type`) `spentSats` (what its answers earned, in all), `workingSats` (the pay on its leases being worked) and `limits`, and over the last `days` (7 by default, 1–90) `answered` and per worker `{ worker, answered, workMinutes, perHour?, earnedSats }`, most answered first. Computed on read |
| `GET /tasks/stats?type=` | `TaskStats`, the QUEUE (`plans/human-steps.md` §9.4): computed on read, never stored; every type, or one (`404 unknown_type`) |
| `GET /tasks/workers/:actor` | `{ worker: WorkerRecord, holding?, week, recent }`: the same for one worker, with their live lease (`{ lease, task, type, expires }`), what they did of the leases taken in the last 7 days by type (`{ [type]: { answered, skipped, lost } }`, `lost` a lease that ran out) and their newest 50 leases (`[{ lease: Lease, task: { id, type, workflow, runId, status, test? } }]`, an answer's lease with its `review`); `404 unknown_worker` |
| `PUT /tasks/workers/:actor` | `{ status?, note? }` → `{ worker }`: `suspended` or `banned` expires their live lease at once |
| `PUT /tasks/workers/:actor/grants/:type` (`:actor` `@me`: the signed-in admin themself) | an empty body, or `{ qualify: false }` → `{ worker, notice? }`: a `new` worker becomes `active`. The only way back into a type whose grant was revoked, open or not. A grant of a type with tests records its K (`qualify`): the type's, or 0 with `qualify: false` or fewer ready tests than K (`notice` says so). A grant already live stays as it is; one made again after a revoke starts anew |
| `DELETE /tasks/workers/:actor/grants/:type?why=` | `{ worker }`: expires their live lease of that type; the status stays |
| `GET /tasks?type=&status=&workflow=&runId=&group=&by=&review=&test=&before=&limit=` | `{ tasks: TaskView[] }`, newest first, 100 a page (`before` a task's `seq`, `limit` at most 1,000); `group` the tasks of one group (`task/reply`'s `group`; a task carries its `group`); `by` the tasks an actor ANSWERED (a submitted lease of theirs: any copy of a copies task, not only its `by`); `review=none` the real tasks with an answer no verdict was given on (the REVIEW QUEUE), `review=ok` or `review=rejected` those with an answer marked so — with `by`, that actor's answer; `test=true` the test instances alone, `test=false` the real tasks; `status=disputed` the tasks whose copies did not agree |
| `GET /tasks/:id` | `{ task: TaskView, run }`: `run` is the task's run as it stands now, `{ status, waitingOn? }` (`running` while it runs here, `stale` when it started and never finished, else its summary's status), or `null` for a test instance or a run not on file |
| `GET /tasks/:id/files/<path>` | one of the task's `files`, as `task/file` answers it, read by staff with no lease (§9.4): a path on the task's list, one its run's reply lists (`task.reply.files`), or one its answers carried (a lease's `attachments`, read from the run's artifacts), only; `404 not_listed` for any other whether or not it exists, `404 no_file` when it is gone. A test instance's are its test's |
| `POST /tasks/:id/take-back` | `{ worker?, why }` → `{ task, earnings: TakeBackOutcome[] }`: what the task's answers earned (or `worker`'s alone) taken back while it is HELD; `409 released` (with `earnings`) when every earning asked for is past its hold — then it is the worker's |
| `PUT /tasks/:id/review` | `{ worker?, verdict, why?, marks? }` → `{ task, worker, lease, review: LeaseReview, earning? }`: a person's VERDICT on one answer ("Review" below), `ok` or `rejected` (which says `why`). `marks`, a rejection's alone: `[{ path, do: "replace" \| "remove" \| "add", why? }]`, one a file of the answer by its `path` (retake it, take it off, add a page after it), kept in the answer's order on `review.marks`; `400` with `ok`, for a path the answer does not hold, or a file marked twice. `worker` only when the task has several answers (`400` otherwise: say whose); `404 no_answer` when it has none (or none by `worker`); `400` for a test instance's. `409 final` to change one once the answer's hold has ended, or once its worker started a fix of it (a kept task: review the fix) |
| `GET /tasks/groups?type=&group=&status=&limit=` | `{ groups: TaskGroup[] }`: the groups the runs named with `task/reply`'s `group`, one row a type and group, the one with the newest task first, 100 a page (`limit` at most 1,000): `{ group, type, tasks, answers, ok, rejected, unreviewed, workers, first, last, status, statusAt?, statusBy?, why? }` — its real tasks, their answers and verdicts, who answered, when its first task was made and its newest answered, and the status staff set (`open` until set; when, by whom and why from the newest change). `group` one group's rows; `status=open\|done` only those, filtered before the page. `501 not_available` on a host's own store |
| `POST /tasks/adjustments` | `{ worker, type, sats, kind?, why?, key? }` → `{ adjustment }`: an adjustment (positive sats; `kind` its reason, `bonus` by default) to a worker, counted under `type`, paid at once with no hold and never changed: in the balance, the type's spend and budget, and `numbers`' `adjustmentSats`. The same `key` pays once. On a type with an `owner` it is charged to the owner's account from what is free, in the same ledger transaction, or refused (`409 insufficient_funds`) |
| `GET /tasks/owners` | `{ owners: OwnerView[] }`: every OWNER's account (`plans/task-owners.md`) — `{ owner, paidMsat, spentMsat, heldMsat, freeMsat, created, createdBy?, types }`, `heldMsat` what its open tasks set aside, `types` the task types it owns |
| `PUT /tasks/owners/:owner` | → `{ owner: OwnerView }`: opens the owner's account, empty (an owner is 1–64 lowercase letters, digits, `.`, `_`, `-`); one already open answers as it stands. A type's `owner` must name an open account |
| `GET /tasks/owners/:owner?before=&limit=` | `{ owner: OwnerView, entries: AccountEntry[] }`: its entries newest first, 50 a page (`before` an entry's `seq`): `deposit`, `adjustment`, `hold` (a task's pay set aside), `release`, `charge` (an answer's pay, or an adjustment's; `shortMsat` what the account could not cover, the house's), `refund` (a charge given back by a take-back). `404 unknown_owner` |
| `POST /tasks/owners/:owner/credit` | `{ kind, sats, key?, why? }` → `{ owner, entry, existing }`: money by hand — `deposit` (sats above 0) for money that came some other way than Lightning, or `adjustment` (sats + or −, with `why`) for a correction; a − never takes more than is free (`409 insufficient_funds`). The same `key` writes once. Nothing moves in the wallet |
| `POST /tasks/owners/:owner/deposits` | `{ sats }` → a deposit invoice (`POST /earnings/deposit`'s answer, with `owner`): once it settles, the wallet's `deposits` row and the owner's `deposit` entry are written in one transaction. Read with `GET /tasks/owners/:owner/deposits/:paymentHash` (`404 unknown_owner` for another owner's) |
| `POST /tasks/groups/review` | `{ group, type?, verdict, why?, adjustment?, adjustmentWhy?, key? }` → `{ reviewed, more, adjustments? }`: the verdict ("Review" below) on every answer in the group (of `type`, when given) that has none yet, one review each, oldest first; a verdict given stays. A rejection says `why`. At most 1,000 tasks a call: `more` when there may be others. With `ok`, `adjustment` (`{ percent }` 1–1000 of the pay of the answers this call marks, or `{ sats }` once per worker) pays each worker an adjustment (kind `bonus`) at once, `adjustmentWhy` its note for staff; a group of several types needs `type`. |
| `POST /tasks/groups/status` | `{ type, group, status, why? }` → `TaskGroup`: the group's status, `open`, `submitted` or `done`, with `why` if given; every change is kept with who set it and when, and the newest is the status. A mark: no task, reply or review is refused for a done group (a worker's or a run's change of its status is, `group_done`). A move into `submitted` launches the type's `onGroupSubmit`, as a worker's or a run's does. `400 bad_request` for another status, `404 unknown_group` for a group with no task of `type` |

```jsonc
// TaskType
{
  "name": "pet-match",
  "app": "workers",                 // the app that draws it
  "answer": { "type": "object", "properties": { "same": { "type": "boolean" } }, "required": ["same"] },
  "leaseSeconds": 600, "withinHours": 72, "enabled": true,
  "open": true,                     // any signed-in worker takes it, no grant; false: invite-only. True for a type saved before it existed
  "paySats": 21,                    // what an answer earns, sats to the msat; absent: unpaid
  "holdHours": 0,                   // how long an earning waits before it can be withdrawn; 0 (the default): at once
  // "payOn": "ok"                  — an answer earns only once a verdict says ok (staff's, or the run's task/reply); absent: as answered
  "limits": { "budgetSats": 60000, "perWorkerDay": 540, "adjustSats": 500 }, // budgetSats and perWorkerDay checked whenever a task is handed out: the most it pays in all, the most tasks one worker takes a UTC day; adjustSats: the most a run pays one worker of one task in adjustments (task/adjust); absent: none (limit_reached when one is hit)
  "tests": {                        // absent: no tests (see "Tests, grading and standing")
    "rate": 0.05, "newRate": 0.25, "newTasks": 50, "qualify": 10,
    "window": 20, "minGraded": 10, "threshold": 0.8, "grade": "equal", "gradeCapUsd": 0.05
  },
  "copies": {                       // absent: a step asks one worker (see "Copies")
    "max": 3, "agree": 2, "compare": "equal", "onDisagree": "more"
  },
  // "standing": { "workflow": "…" }  — absent, as here: a human step makes its tasks (see "Standing task types")
  // "round": { "workflow": "…" }     — a ROUND type: that workflow's runs make its tasks, one for each item (Send a round)
  // "onGroupSubmit": { "workflow": "…" } — launched detached, input { type, group, status: "submitted", by, at }, whenever a group of this type moves into submitted
  "owner": "acme", // who pays for its tasks (plans/task-owners.md): each task's pay × the most answers it may ask is set aside from this owner's account when it is made (refused `insufficient_funds` when the account is short; with `limits.budgetSats`, the budget is checked in the same step), charged as answers are booked, released when not needed; absent: the house's wallet
  "changedAt": 1762948800000, "changedBy": "admin-1"
}
// The answer schema is a subset strut checks itself (src/tasks/answer-schema.ts,
// the same file as the kit's kit/src/folds/answer-schema.ts, which the Workers app runs):
// type (one name), properties + required (no other key), items, minItems,
// maxItems, enum, minimum, maximum, minLength, maxLength, title, description.

// WorkerRecord
{
  "actor": "p256:02ab…", "status": "active",  // new | active | suspended | banned
  "firstSeen": 1762948800000, "changedAt": 1762948900000, "changedBy": "admin-1", "note": "…",
  "grants": [{ "type": "pet-match", "by": "admin-1", "at": 1762948900000, "qualify": 10
               /*, "revokedAt", "revokedBy", "why" */ }],   // revokedBy "standing" when standing revoked it;
                                                         // by "open" when the worker's first ask of an open type recorded it
  "balance": { "totalMsat": 21000, "heldMsat": 21000, "withdrawableMsat": 0, "nextReleaseAt": 1763208000000 },
  "standing": {                     // per live grant of a type with tests
    "pet-match": { "qualifying": false, "qualify": 10, "window": 20, "graded": 14, "passed": 13,
                   "rejected": 1,   // of graded: answers rejected in review, each a fail ("Review")
                   "errors": 1, "pending": 0, "minGraded": 10, "threshold": 0.8 }
  },
  "week": 12,                       // answers in the last 7 days
  "holding": "pet-match"            // the type of the lease they hold now; absent with none
}

// TaskView: the task with its leases
{
  "id": "9f2c…", "seq": 41, "type": "pet-match",
  "workflow": "pets", "runId": "1762948800000", "path": "pets/each#3/review",
  "show": { "guess": "same dog" }, "files": ["found.jpg", "lost/a.jpg"],
  "root": "run",                     // run | job (with "job") | test (a test instance)
  // a test instance only: "test": "<test id>", "servedTo": "p256:…",
  //   "grade": "pass" | "fail" | "error" (absent while pending), "gradedAt"; its workflow and path are ""

  "status": "settled",               // open | settled | expired | cancelled | disputed
  "created": 1762948800000, "due": 1763208000000, "settledAt": 1762949000000,
  "answer": { "same": true }, "by": "p256:02ab…",   // with copies: the agreed answer, its first worker
  "copies": 1,                       // the answers it wants
  // a copies task's leases also carry "answer" and, once decided, "agrees"
  "leases": [{ "id": "…", "task": "9f2c…", "worker": "p256:02ab…", "type": "pet-match",
               "taken": 1762948950000, "expires": 1762949550000,
               "status": "submitted", "closed": 1762949000000 /*, "reason" */,
               "payMsat": 21000,                 // the type's pay when it was taken
               "bookedAt": 1762949000000,        // when its earning reached the ledger
               "earning": { "msat": 21000, "at": 1762949000000, "releases": 1763208200000
                            /*, "takenBack", "takenBackWhy", "takenBackBy" */ },
               "review": { "verdict": "rejected", "why": "the wrong dog",   // an answer's verdict, when given
                           "by": "admin-1", "at": 1762952600000,   // or "workflow:<name>": the run's own (task/reply)
                           "until": 1763208200000,     // when it can no longer change: the hold's end; absent while a type that pays on ok booked nothing
                           "final": false } }]
}

// TaskStats: the queue (GET /tasks/stats). Test instances are not the queue: none is counted
{
  "at": 1762952600000,
  "types": [{
    "type": "pet-match", "app": "workers", "enabled": true,
    "waiting": 3,          // open, not past due, no live lease (a lease past its expiry is waiting before the sweep marks it)
    "working": 1,          // open, not past due, a live lease
    "oldest": 840000,      // the oldest waiting task's age, ms; absent with none
    "dueSoon": 2, "dueHour": 0,   // open tasks due within 24 hours, within the hour
    "granted": 4,          // workers holding a live grant
    "holding": 1,          // live leases of the type
    "asking": 2,           // workers whose page holds a task/next waiting
    "readyTests": 10,      // its ready tests, not retired: what a paid open type's K is held to
    "toReview": 12,        // its real tasks' answers no verdict was given on, of any age (what GET /tasks?review=none lists, by answer)
    "appProblem": "app workers does not grant task/submit: its page cannot answer this type's tasks",  // absent when the app is fine
    "windows": {           // the last hour, day and week
      "hour": { "answered": 4, "expired": 0, "cancelled": 0, "disputed": 0, "skipped": 1, "leasesLost": 0,
                "toAnswer": { "p50": 300000, "p90": 900000 },   // made → settled, newest 1,000 settled tasks; absent with none
                "work": { "p50": 45000, "p90": 120000 } },      // taken → answered, newest 1,000 answers
      "day": { … }, "week": { … }
    }
  }],
  "workers": { "new": 1, "active": 4, "suspended": 0, "banned": 0 },
  "holding": 1,            // live leases across types
  "asking": 2              // workers with a held task/next
}
// `answered` counts answers (every copy); `expired` a task past due before the
// sweep marks it too, at its due; `leasesLost` the leases that ran out.

// TakeBackOutcome: one answer's earning
{ "lease": "…", "worker": "p256:02ab…",
  "result": "taken",                 // taken (now, or already) | released (past its hold) | none (it earned nothing)
  "earning": { "msat": 21000, "at": 1762949000000, "releases": 1763208200000,
               "takenBack": 1762952600000, "takenBackWhy": "the wrong dog", "takenBackBy": "admin-1" } }
```

### Open task types (`plans/human-steps.md` ruling 9)

- **Open by default.** A type is `open` unless staff save it `open: false`
  (invite-only); a type saved before the field existed is open. Any
  signed-in worker of its app who is not `suspended` or `banned` takes its
  tasks with no grant from staff, a `new` one included.
- **The first ask records a grant.** A worker's `task/next` that reaches an
  open, enabled type they have NO grant row for (named, or any of the
  app's with no `type`) records one, `by: "open"`, with `qualify` the
  type's K at that moment — as a staff grant records it: K when the type
  has K ready tests, else 0 — and a `new` worker becomes `active` (counted
  per worker from then on, "Budgets"). Qualifying, standing, the automatic
  revoke and review then work on it unchanged ("Tests, grading and
  standing", "Review"). `task/me` only reads: it lists the open types the
  worker may enter (`qualifying` when they would qualify first) and
  records nothing.
- **A revoke sticks.** A revoked grant — by standing, by staff, or by the
  type's deletion — is never made live again by "open": only `PUT
  /tasks/workers/:actor/grants/:type` does. `task/next` by name answers
  `not_granted` saying so.
- **Invite-only.** `open: false`: a worker takes it only with a staff
  grant, as before (`not_active` for a `new` worker, `not_granted` for an
  active one).
- **Whether a paid open type qualifies newcomers is the admin's**
  (`plans/human-steps.md` ruling 12). Saved with its tests off or
  `tests.qualify` (K) 0, anyone signed in earns from their first answer:
  the `task/set-type` card and the staff editor say so, and nothing is
  refused.
- **Short of tests.** A paid open type that asks for K and has fewer than
  K READY tests (not retired, every file in place) — saved so, or one
  retired since — takes NO newcomer until they are: a worker with no grant
  of it is treated as for an invite-only type and told why (`not_granted`,
  or `not_active` for a `new` worker: "takes new workers while it has K
  ready tests … ask again later"), and `task/me` does not offer it. A
  worker already in keeps their grant. An unpaid open type grants K 0 when
  short, as a staff grant does.

### Taking a task again (`retake`)

A worker who had a task is never handed it again: one they passed on
(`task/skip`), or whose lease ran out, goes to another worker. That holds
for every type unless it is saved `retake: true`, for work a person looks
at, puts down and comes back to (an errand that takes hours):

- A task of such a type that the worker passed on or let run out is theirs
  to take again. One they ANSWERED never is, and a lease of theirs still
  live is the task in their hand.
- `task/next` hands out the tasks the worker never had first, oldest first,
  then the ones they let go, the one let go longest ago first. So passing
  on a task brings the next one, never the same one straight back.
- `task/me`'s `waiting` counts them again.
- There is still one lease a task and worker: the new lease takes the dead
  one's place, under a new id. The staff's counts of skipped and lost
  leases therefore no longer count one that was taken again.

### Picking a task (`pick`)

A worker is handed the next task and sees no other: that is what keeps a
test from being told apart, and the easy tasks from being chosen. A type
saved `pick: true` is for work where each task is different and the worker
should choose (a board of errands):

- **`task/list { type? }`** answers `{ tasks: [{ task, type, show, payMsat
  }], more? }`: every open task the worker could take now, whatever they
  hold, of the types the calling app draws that are saved `pick` (or of
  `type` alone), in the order `task/next` hands them out, at most 100
  (`more: true` when there are others). The same tasks `task/me`'s
  `waiting` counts. `show` is what the task asks; `payMsat` what an answer
  earns were it taken now. A type they hold, or an open one they may enter;
  listing takes nothing and enters nothing. A type not saved `pick` lists
  nothing. A suspended or banned worker is refused (`not_active`). A host's
  own task store may list none.
- **`task/next { task }`** takes that one task, by the id `task/list` gave,
  under every check of a take: the grant (an open type is entered), the
  app, the type's limits, one task in hand (`lease_held` while they hold
  another; their own lease on it comes back as it is). `{ none: true }` at
  once when it is no longer theirs to take — someone has it, or it is
  answered, cancelled or past due, or they had it before (unless the type
  is `retake`) — and `wait` is not used. Refused `unknown_task` for an id
  that is no task, or a task of a type not saved `pick`.
- A type is never `pick` with `tests`: a test is served in place of a task,
  and a list would show which tasks are not tests. `400 bad_request` when
  saved so.
- With `retake`, a task the worker gave back (`task/skip`) is on their list
  again, after the ones they never had.

The kit: `useOpenTasks(type?)` reads the list, and `useTask(type, { task })`
takes the one picked and no other.

### Standing task types (`plans/human-steps.md` §5.7)

For work a worker starts: a photo of something they found. A type saved
with `standing: { workflow }` has work whenever a worker asks.

- **The ask makes the task.** With nothing a run made waiting for them,
  `task/next` makes a task of a standing type they may take and their
  lease on it in one write — any number of workers at once, one each. The
  task is keyed by the workflow, a run id chosen at the ask and the path of
  the workflow's first step; its `show` is that step's, resolved with the
  workflow's input defaults and params; it has no files. Tests are drawn in
  its place at the type's rate, as for any type.
- **The answer starts the run.** `task/submit` checks the answer, saves its
  files in the run's artifacts under that run id, settles the task and
  books its pay, then launches the workflow under that run id with input
  `{}` and no actor, billed to the workflow's owner (as an automation's
  fire). Its `human` step finds its task answered and returns at once. A
  launch that fails is retried by the minute's sweep; a run already on file
  under the id is never started again.
- **A skip or a lease run out closes it** (`expired`): no run is made, and
  `GET /tasks/stats` counts it as a skipped or lost lease, never an expired
  task. A standing task is never handed to anyone else.
- **The workflow** must exist and be on, start with a `human` step of this
  type (no `depends`, no `files`, a `show` reading only `input` and
  `params`), validate its input with none given, and — where runs must have
  someone to bill — have an owner. Checked when the type is saved (`400
  bad_request: standing: …`) and at each ask (nothing is handed out while
  it fails; the server logs it once).
- **`withinHours` and `copies` do not apply**: a standing task lives as long
  as its lease, and each answer is its own task.

### Kept tasks (`keep`)

For work a person does over hours or days and comes back to: a document
scanned a page at a time. A task is otherwise answered in one go, inside its
lease, and a worker holds one at a time. A STANDING type saved `keep: true`
lifts both: the whole piece of work is ONE task, saved to as the worker
goes, and handed in once.

- **No time limit, any number at once.** `task/next { type }` makes a kept
  task and its lease, whatever else the worker holds: `expires` is the last
  instant a date holds (8,640,000,000,000,000 ms), the sweep never closes
  it, and it is never the task "in hand" (`task/me`'s `holding`,
  `lease_held`). The type must be named: an ask for the next of anything
  never makes one. The one a worker opened and put nothing in comes back in
  place of a second, so a page that asks twice makes one task. The type's
  `limits` hold as for any task handed out; suspending, banning or revoking
  a worker closes theirs, as it does any lease.
- **`task/save { lease, answer?, add?, remove?, done? }`** changes what is saved,
  in one guarded write, and answers the task as it now stands, `{ ok,
  answer?, files }`. `add` is files in `task/submit`'s shape with an
  optional `at` — `[{ name, mediaType?, data, at? }]`, at most 10 a call,
  5 MB an image, 200 MB together, of the types the type's `attachments`
  rule takes — each put at `at` (0 first) or at the end; `remove` takes
  files off by `path` and deletes them; `answer` replaces the saved answer
  (any JSON object of at most 256 KB: the answer schema is held to at the
  hand-in). Removals first, so a page retaken is one call: `{ remove:
  [old], add: [{ …, at }] }`. A file the task already holds, by its name
  and its bytes (each file keeps the start of its SHA-256), is not added
  twice, so a save sent again does nothing; the same bytes under another
  name are another file. `done` takes a rejection's mark off files by
  `path` ("Sent back" below). Refused `bad_answer` past the rule's `max`, `bad_request`
  on a task of a type that is not kept, and as any call on a lease
  (`no_lease`, `lease_closed`, `wrong_app`, `not_active`).
- **Reading it back.** `task/next`'s `saved`, `task/save`'s answer, and
  `task/history { lease }` give the files in order; `task/file { lease,
  path }` reads one, through the worker's own kept lease, in progress and
  after it is handed in. `task/history { kept: true }` lists their kept
  tasks, in progress (`status: "open"`) and handed in, newest first, at
  most 200, each with `kept: { count, first?, answer?, from? }`; `files`
  only with `lease`.
- **`task/submit { lease, answer? }`** hands it in, once: the answer given,
  else the one saved, held to the answer schema; the files saved (any sent
  with it are added last), held to the rule's `min`. It settles as a
  standing task does: its workflow is launched under the task's run id and
  its `human` step returns the answer with `attachments`, every file in
  order. A kept type has no `check`: its workflow reads the files and
  answers with `task/reply { verdict }`.
- **`task/skip { lease }`** lets one in progress go: the task closes
  (`expired`, no run) and its files are deleted.
- **Sent back.** A handed-in answer never changes. One marked `rejected`
  (staff's review, or the run's reply) is fixed in a NEW task:
  `task/next { from: <its lease> }` makes a kept task holding its answer
  and copies of its files, in its own run (`from` on the task and on its
  history item). One fix at a time: the fix already started comes back
  while it is in progress (to two asks at once as well), `lease_closed`
  once that was handed in; `bad_request` for an answer that was not sent
  back (or was marked ok while the fix's files were copied), `no_lease`
  for a lease that is not the worker's own handed-in kept one. Once a fix
  is started, the answer it came from keeps its verdict: `PUT
  /tasks/:id/review` on it is `409 final` (review the fix). A rejection that
  MARKED pages (`PUT /tasks/:id/review`'s `marks`, on the history item's
  `review.marks`) starts the fix with each mark on its copied file,
  `mark: { do, why? }` on the files `task/next`'s `saved`, `task/save` and
  `task/history { lease }` give. A file replaced or removed takes its mark
  with it; `task/save { done: [path] }` takes a mark off (the page added
  after one marked `add`); the hand-in takes off any left, so the run
  never reads one.
- **Pay by the file.** `payPer: "file"` makes `paySats` what each file of
  the answer earns: the lease's stamp is the rate when the task was started
  (`task/next`'s `payMsat`, with `payPer: "file"`), and the hand-in writes
  the stamp times the files it holds. Everything after is as for any
  answer (`payOn`, `holdHours`, a rejection). The save refuses a rate that
  would pass 1,000,000 sats at the rule's `max`.
- **The type**: `keep` only with `standing`, never with `tests`, `copies`,
  `check` or `pick` (`400 bad_request`); its `attachments.max` may be up to
  5,000 (10 for any other type); `payPer: "file"` only with `keep` and an
  `attachments` rule. A save that leaves `keep` or `payPer` out keeps what
  the type had. A type with tasks in progress cannot be deleted (`in_use`):
  turn it off.

The kit: `useKept(type)` — `{ items, start({ from? }), save(lease, { answer?,
add?, remove? }), submit(lease, answer?), discard(lease) }` — and
`useKeptTask(lease)`, one task with every file.

### Pay (`plans/human-steps.md` §8.1)

- **The admin's, never the workflow's.** A task type's `paySats` (sats to
  the msat, at most 1,000,000 an answer; 0 or absent: unpaid) and `holdHours`
  (0 to 720, 0 by default: no hold, withdrawable at once) are set by `PUT
  /tasks/types/:name`, or by a `task/set-type` proposal an admin accepted
  ("Asking for a task type" below). A workflow names a type and cannot set
  its pay; no step a page or a model reaches writes it without an admin's
  yes.
- **Locked when the task is taken.** `task/next` stamps the type's pay on
  the lease (`payMsat`) and the answer earns exactly that. A lease taken
  before the type was paid earns nothing.
- **As answered, or once OK'd.** By default an accepted answer earns as it
  is answered. A type saved `payOn: "ok"` pays only for work a verdict
  accepted: its answer is booked when a verdict says ok — staff's (`PUT
  /tasks/:id/review`, a group's review) or the run that asked
  (`task/reply`'s `verdict`) — its hold running from the ok; a test's
  answer when graded `pass` or `error` (so a page cannot tell them apart);
  a rejected answer, or a test graded `fail`, is never booked, and the sweep
  leaves both. Until then the worker sees it as pending (`task/me`'s
  `pendingMsat`, `task/history`'s `pending`). Turning `payOn` off books what
  waits, except what was rejected.
- **Owed in sats.** An accepted answer under a paid lease is booked in the
  ledger (`payments/ledger.db`, made by the first paid answer): its
  `releases` is when it was accepted plus the type's hold AS BOOKED. It is
  HELD until then and withdrawable after, read on every call. What is
  withdrawable the worker withdraws ("Withdraw" below).
- **Taken back while held.** `POST /tasks/:id/take-back` (full scope; the
  service's alone, so no step reaches it) takes an earning back inside its
  hold, booking one not yet booked first; past its hold it is the
  worker's (`409 released`). Once, with `why` and who did it. A review's
  rejection takes one back too, and its `ok` inside the hold undoes that
  take-back alone ("Review" below).
- **The run's cost.** The `human` step's output gains `pay: { msat, usd? }`
  for a paid answer, `usd` at the rate (`GET /rate`) when the step
  returns, and the step's `step.end` carries those dollars as `cost` with
  `modelCalls: 0`: a run's `totals.cost` counts its human work. Never
  against a workflow's `maxRunCostUsd` or the Mothership, which cap model
  calls at the gateway. With no rate the output has `msat` alone and no
  cost is marked.
- **A test's answer earns as a real one does** (below): the same stamp and
  the same booking, or the pay would tell. A `fail` graded inside the hold
  takes it back (`takenBackBy: "grading"`); an `error` does nothing.

### Withdraw (`plans/human-steps.md` §8.2)

A worker withdraws what passed its hold. The page asks for an AMOUNT
(`task/withdraw { msat }`, what the worker receives), and strut keysends it
to the Sphinx address the worker's SIGN-IN gave, through the payer's third
door (§19), with nobody's yes per payment, inside the settings below and a
solvency check. The page never names or sees an address: the door hands the
step the one the visitor's session carries, and the step's config is `msat`
alone (anything else is refused). One withdrawal is one payment.

- **The person's own door** is what the steps call, not the task store: a
  `worker: true` step's call on an app door carries `ctx.services.payouts`,
  bound by the door to the viewer and the address their session carries —
  `view()` → `{ balance: { totalMsat, heldMsat, withdrawableMsat,
  nextReleaseAt? }, payout }` (`payout` below) and `withdraw({ msat })` →
  the answer below. It takes no actor and no invoice. So a person with no
  worker record (someone only a package paid) reads their balance and
  withdraws alike, and a package's worker step types it as
  `PayoutsCapability` (strut's index). None with a host's own task store.

- **The address** is the session's: a `sphinx` sign-in's Sphinx address
  (`<pubkey>_<lsp_pubkey>_<scid>`), kept when its pubkey is the key that
  signed — the worker's root key, which alone can claim a keysend to it.
  Strut checks again at the payout that its pubkey is the actor's key
  (`secp:<x-only>`). A member's session has none. Until sign-in keeps the
  address (`plans/human-steps.md` §8.2's PR 2), no session carries one and
  every `task/withdraw` answers `no_address`.
- **The checks, in order, before anything is reserved:** an address
  (`no_address`); the switch, and a wallet that can keysend — a Sphinx
  daemon with a pay token and the keysend route (`payouts_off`,
  `no_pay_credential`, `no_keysend`; an NWC wallet cannot pay an address);
  the wallet's balance holds what every worker is owed, this payout
  included (`wallet_short`; a balance that cannot be read in 5 s,
  `wallet_unavailable`; a short wallet refuses every worker alike); then the
  ledger's RESERVE, one transaction: the minimum (`below_minimum`), one
  payout on its way per worker (`payout_out`, naming it), the amount and its
  fee cap within what is withdrawable now (`over_balance`), the worker's and
  the server's UTC day (`over_worker_day`, `over_server_day`). A host's own
  task store pays nobody (`not_here`). A refusal is the step's error,
  `code: sentence`; where it helps the sentence says the most the worker may
  ask now (`maxMsat …`), as `payout.maxMsat` does.
- **The fee** is the worker's: at most the Sphinx LSP's own limit (0.5%, or
  5 sats), `maxFeeMsat`, and they are charged the fee the wallet was charged
  up to it. The page can say "you receive 5,000 sats; a fee of at most 25
  sats comes off your balance".
- **The answer:** `settled`; `pending` (on its way: `task/me` shows it as
  `payout.out`, and the server reads it every minute); or `failed` (its
  `error`, the reserve given back). `key` is the payout's: 64 hex. A payout
  leaves the worker's balance when it is RESERVED.
- **Any status:** a suspended or banned worker may withdraw what passed its
  hold. The switch stops everyone; a mixer ban stops the payment reaching
  them.
- **Stale:** a payout still pending a day after it was sent is no longer
  read; staff record it as paid or drop it (below). Only the worker's
  wallet knows which.

#### Withdraw with no Sphinx address (`plans/browser-workers.md`)

A worker who signed in with their browser's own key (`key`, an actor
`p256:<hex>`) has no Sphinx address. `task/me`'s `payout.to` is then
`"lightning"`, and `on` needs only the switch and a wallet that pays an
invoice (an NWC wallet can). The page calls `task/withdraw { msat }` as
before and still names no destination: its HOST answers the call with a
sheet of its own, which takes a Lightning address or an invoice and posts it
to `POST /visitors/withdraw` (§13.2), signed by the key that signed the
worker in. A host that draws no such sheet passes the call on, and the step
answers `no_address`.

- **The amount** is the invoice's. For a Lightning address it is `msat`,
  and strut asks the address for an invoice of exactly that (LUD-16, LUD-06),
  through a fetch that reaches no private address, only once their `payout`
  (below) says the worker may withdraw it.
- **One invoice is one payout:** the payout's `key` is the invoice's payment
  hash, and one used here before, by anyone, is `bad_invoice`.
- **The checks** are the keysend's, without the address and the keysend
  route; the fee is the worker's, at most the same cap.
- **Stale** is past the invoice's expiry plus an hour: read no more, it
  waits for staff, with no cancel and no automatic give-back.
- **The payout's `address`** (`GET /tasks/payouts`) is what the worker
  gave: the invoice, or the Lightning address.

`task/me`'s `payout`:

| Field | |
| --- | --- |
| `on` | withdrawing is open here now: the switch, a pay credential that can keysend, an address in the session, strut's own task store. The wallet's balance is asked only at a withdrawal. For a browser key's sign-in (`to: "lightning"`): the switch and a pay credential |
| `why` | when not `on`: `no_address` (sign in with Peel), `off`, `no_wallet`, `no_keysend`, `not_here` — in that order |
| `to` | `"lightning"` when the sign-in is a browser's own key, which has no Sphinx address: the page's host asks where a withdrawal goes ("Withdraw with no Sphinx address"). Absent: the session's Sphinx address |
| `minMsat` | the least one withdrawal may ask |
| `dayLeftMsat` | this worker's day cap left |
| `maxMsat` | the most one withdrawal may ask now: the least of the largest amount whose fee cap fits in what is withdrawable, the worker's day left and the server's; 0 under `minMsat`, while one is out, or when not `on` |
| `out` | `{ key, msat, maxFeeMsat, at, stale }`: the payout on its way |

**The staff's side** (full scope, routes beside the rest, which the Workers app
reaches through `staff/payouts`, `staff/save-payouts`, `staff/payout-read`
and `staff/payout-resolve`; nothing else reaches the settings — no step on
the shared bag, no proposal, no YAML, not `task/set-type`):

| Route | Answers |
| --- | --- |
| `GET /tasks/payouts?state=&worker=&before=&limit=` | `{ settings, today: { day, paidMsat, outMsat, count, serverLeftMsat }, payouts }` newest first; `state` is `out`, `stale`, `paid` or `failed`; `before` a payout's `seq`. Each payout: `{ seq, key, worker, address, msat, maxFeeMsat, state, at, day, feeMsat?, paymentHash?, ended?, why?, by?, stale }`. With no ledger: the defaults and none |
| `PUT /tasks/payouts/settings { on, minSats, workerDaySats, serverDaySats, inviteSats? }` | `{ settings }` with `changedBy` and `changedAt`: the whole row. `minSats` at least 1, each cap at least `minSats`, whole sats; `inviteSats` (an invite's starting sats when staff name none, "Inviting a worker" below) 1 to 100,000, 100 when left out; anything else `400 bad_request` |
| `POST /tasks/payouts/:key/read` | `{ payout, state, paymentHash, msat, feeMsat, maxFeeMsat, error?, entry?, existing? }`: read it now through the wallet it went out through, as `POST /earnings/withdrawals/:paymentHash/read` (§19) |
| `POST /tasks/payouts/:key/resolve { action: "paid" \| "drop", feeMsat? }` | `{ payout, action }`: `paid` settles it — the worker charged the amount and the fee given (else 0) up to its cap; `drop` fails it and gives its reserve back |

The settings (one row in the ledger, read inside the reserve's own
transaction, so a change holds at once): `on` false by default — off until
an admin turns it on; `minSats` 1,000; `workerDaySats` 1,000,000;
`serverDaySats` 10,000,000. The caps count amounts, not fees, of the payouts
on their way and paid that UTC day; a failed one counts for nothing.
Turning it off stops new payouts; one on its way goes on. `404
unknown_payout`, `409 reading`, `404 not_pending` and the wallet's codes as
§19's.

The payout's KEY — 32 random bytes strut makes before it sends — is the
treasury daemon's idempotency key (`POST /keysend { id, address, msat,
max_fee_msat }`, `GET /keysend/:id`, specs/LIGHTNING.md), the pending send's
key, and the `withdrawal` entry's `ref`.

### Inviting a worker (`plans/human-steps.md` §5.8)
Staff send a worker ONE https link, for one person. Strut asks the treasury
daemon for a Sphinx invite through the payer (the daemon pays the mixer for
it: the starting sats, and the mixer's price on top; specs/LIGHTNING.md
"Invites"), and answers the link on the base the share links use (§17.2
`publicAppLinks`: `STRUT_PUBLIC_URL`, else the request's own origin with a
proxy's headers and mount path honored; a Workers page's in-process request
takes where the page's own request came):

```
https://<public view>/public/join#action=i&d=…&c=…&a=<percent-encoded Tasks URL>
```

After `#`: the daemon's invite with its `sphinx.chat://?` taken off, then
`a=`, strut's own section: the share `link` of TASKS (`strut/tasks`, §14.16:
`<base>/?app=strut%2Ftasks&solo=1&public=1`) with `&input=<encoded>` after
it, encoded whole. Every invite opens Tasks, the server's one work page, so
a worker keeps one page per employer. The input carries `invite=<token>`,
the invite's own token (`strut-invite.<claims>.<hmac>`, auth.ts
`inviteToken`: the daemon's code, the app it opens, the task types it gives
(`t`, `[]` for none) and 90 days from the invite's creation), which the kit's
`useTask` / `useWorker` send as `invite` on `task/next` / `task/me`, and,
for an invite made for one kind of work, `type=<type>`, which Tasks opens
once `task/me` has answered — in the app that draws it, with Back to Tasks.
The worker who comes with it is given the INVITE-ONLY, enabled types the
token names that they hold no row of, by `invite:<code>` — one worker per
invite (once a grant it made is held by another, revoked or not, it gives
nothing), only while the daemon lists the invite `sending`, `ready` or
`used`, never a type staff revoked from them, never to a suspended or banned
worker; a token that does not hold, or opens another app, is ignored. A
token from before invites named their work (no `t`) gives every
invite-only type of the app it opens, as it did; a GRANT LINK sent before
(a code `link_…`, strut's own) keeps working, though staff make none now:
an invite works for someone who has Peel too. `/public/join` (§17.2) turns
the link back into `sphinx.chat://?action=i&…&a=…` for Peel, which signs a
new user up with the invite and then opens `a=` (someone who has Peel goes
there at once, the invite unused). The mixer keeps only code → starting
sats, and the core's parser ignores a section it does not know. The daemon
keeps the invites; strut notes only the kind of work each is for
(`<dataDir>/tasks/invites.json`), so a listing hands out the link that was
sent, and the task store keeps the grants an invite made. Open work (the
default) lets anyone in on their first `task/next`.

Full scope, beside the rest; the Workers app reaches them through
`staff/invite`, `staff/invites`, `staff/cancel-invite` and
`staff/tasks-online` (§14.15):

| Route | Answers |
| --- | --- |
| `POST /tasks/invites { sats?, type?, types?, label?, lang?, peel?, name?, app?, note? }` | `{ code, link, shortLink?, sats, status, type?, types?, peel?, name?, app?, note? }`: `sats` the worker's starting balance, the payout settings' `inviteSats` when left out (1 to 100,000); `type` or `types` the kind(s) of work it is for (left out or empty: open work alone; passing both is `400`). Tasks not in the public view is `409 no_worker_app`; any app that draws a requested type not in it, `409 not_online`; no such type, `400`. Each refusal comes before the wallet is asked. `status` is the daemon's: `sending` until the mixer has it, then `ready`. `peel: false` makes a NO-PEEL invite instead: no Sphinx invite, no sats and no wallet asked; `name` (optional, one line, at most 80) is an optional name for the person it signs in, as people here see them, and `app` the app it opens (Tasks when left out; not in the public view: `409 no_worker_app`; `app` without `peel: false`: `400`). `note` (at most 200 characters) is staff's own, listed with it; `app` and `note` without `peel: false` are `400`. Its `code` is strut's own (`link_…`), `sats` 0, `link` its `shortLink`, and it has no expiry (no `expiresAt`): it lasts until revoked. Its `status` is `unused` until a browser first signs in with its key (`firstUsedAt`), then `active`, then `revoked` (`revokedAt`). `types` may name several kinds of work: the invite grants each. `GET /public/i/<short>` redirects (`302`, no-store) to the app's single-app link with `invite_code=<short>` (and `input=type=<type>` when it names one kind of work), and no token: its person gets the invite's work on their first task call, by the invite that signs them in. The page leaves `invite_code` in the address bar, so a page the person bookmarks or copies is their key too, and signs in automatically with this browser's P-256 key (`POST /visitors/session { method: "key", inviteCode }`), signing in as the invite's one person on every browser: the link is their key. The first browser's key becomes the person (the invited name, the task grants); a later browser, with a key of its own, signs in as that same person (same balance and tasks), and its key is kept on the invite so it signs their withdrawals (`POST /visitors/withdraw`) too, until the invite is revoked. The page keeps `invite_code` to sign in again when its 30-day session ends. Listed by `GET /tasks/invites` whatever the wallet can do, as `{ code, link, shortLink, sats: 0, status, createdAt, type?, types?, by?, label?, peel: false, name?, app, note?, firstUsedAt?, revokedAt?, takenBy? }`, `takenBy` the worker it signs in, once a browser has (`staff/invites` adds `qrSvg`, the short link as a QR code) |
| `GET /tasks/invites` | `{ invites: [{ code, link?, shortLink?, sats, status, createdAt?, type?, types?, expiresAt?, by?, label?, lang?, takenBy? }], sats, why? }`: the daemon's invites, newest first, each `link` the one it was sent with (none while Tasks is not in the public view) and `type`/`types` its work; one that made a grant is `used` with `takenBy` (the worker), whatever the daemon says, since an account Peel already had never makes the daemon say `used`; `sats` the default; `why` — `no_pay_credential` or `no_invites` — when this server cannot invite, with no invites |
| `POST /tasks/invites/:code/cancel` | `{ code, status }`: one not used yet; `404 unknown_invite`. A no-Peel invite, used or not, is revoked (`{ code, status: "revoked" }`): its link stops at once (`/public/i/` answers the expired page, and it grants no more); a session it already started lasts its 30 days |
| `POST /tasks/online` | `{ app: "strut/tasks", public: true }`: Tasks put in the public view in the admin's name, as the Public view tab saves it with nothing unticked (§14.16: it calls only the worker's `task/*` steps). The one app a Workers page puts online itself; any other goes through the Public view or an `app/make-public` card. While a package's worker page stands in for Tasks (§14.16), Tasks is online already: the same answer, and nothing is written, so the stand-in stays |

`status` is `sending`, `ready`, `failed` (the mixer was not paid), `used` (a
new account took it) or `cancelled`. Refusals: `409 no_pay_credential`
(no pay token), `501 no_invites` (a wallet that is not a Sphinx daemon, or
one without the routes), `502 wallet_unavailable`, `409 wallet_refused` with
the daemon's words; `501 not_available` on a server built without them.

### Tests, grading and standing (`plans/human-steps.md` §7)

A TEST is a `show`, its files, the EXPECTED answer and how to grade it, for
one task type. It is the staff's: it has no run, and its expected answer
is read by the routes below and by its grader, nothing else — no step, no
other route, no `task/*` answer, no run log.

**Serving.** A type opts in with `tests` (above; §7.8's defaults fill what
is left out, `null` or absent is off). What a worker is served is an
INSTANCE: a task row (`root: "test"`, `workflow` and `path` empty) with one
lease, through every call a real task goes through, so a page cannot tell
them apart. Per type, by the worker's grant:

- **Qualifying.** A grant records K (`qualify`). Until K of the type's
  tests are answered since the grant, `task/next` serves only its tests,
  oldest grant first, whenever asked; then nothing of the type until those
  answers are graded. An answer graded `error` counts neither way, so
  another test takes its place.
- **Then** a test replaces a real task only when one could be taken: with
  chance `rate`, or `newRate` while the worker has answered fewer than
  `newTasks` real tasks of the type since the grant. The least-served
  ready test the worker was never served, never one made from a task they
  answered. An empty queue serves no test.
- An instance lives as long as its lease: skipped, let go of or timed out,
  it closes `expired` and is never handed out again. Answering one wakes no
  run; it is GRADED.

**Grading.** A test's `grade`, else its type's `tests.grade`:

- `"equal"`: the answer equals `expected` as JSON (keys in any order,
  arrays in order, numbers by value).
- `{ step, config? }`: a SEALED registry step (a sealed namespace or
  `sealed: true` on its definition), checked when the type or test is saved
  (`400 bad_grader`) and again at each grading. It runs once, never kept as
  a run, on `secrets` and `llmAuth` alone (no artifacts, shell, http, graph,
  runs, tasks; nothing reaches `onRunEvent` or the events sink), with no
  actor, billed to the GRADING PRINCIPAL — `STRUT_HOST_CONFIG`'s
  `tasks.principal` (`createStrut({ tasks: { principal } })`), else the
  admin who last saved the type — for at most 60 s and the type's
  `gradeCapUsd`. Its config is `{ answer, expected, show, type }`, each
  handed over as it is, with the grade's `config` over them; it answers in
  the claims check contract, `{ supports, content }`.
- Strut ships two such steps:
  - `{ "step": "grade/overlap", "config": { "min"?, "key"? } }` — boxes on
    an image. A box is `[x, y, w, h]` or `{ x, y, w, h }` (w and h above
    0, one unit for the answer and `expected`); each side is a box, a list
    of them, or an object holding one under `key`. Passes when the boxes
    pair off one to one at intersection over union ≥ `min` (0.7); a missing
    or an extra box fails. An `expected` that is not boxes grades `error`,
    an answer that is not boxes `fail`. The note is the counts and each
    expected box's IoU, no coordinates.
  - `{ "step": "grade/judge", "config": { "rubric"?, "model"? } }` — one
    model call compares the answer with `expected` under `rubric` (default:
    it says what the expected answer says, wording aside) on `model`, else
    `STRUT_DEFAULT_MODEL`; neither grades `error`. The reply must be one
    line, `PASS: <reason>` or `FAIL: <reason>`, the reason the note;
    anything else grades `error`.
- A grader that throws, runs out of time, is no longer sealed, has nobody
  to bill or gives no verdict grades `error`, which never moves standing.
  An answer not yet graded is graded by the minute's sweep (a restart
  included). 4 grade at once.

**Standing.** A worker's graded tests of one type since their grant, the
newest `window` of them. Once at least `minGraded` are graded (K, if
smaller, at the end of qualifying), a share passed under `threshold`
revokes the grant — `revokedBy: "standing"`, `why` such as `standing:
passed 13 of the last 20 tests of pet-match, under 80%` (`qualifying: …`
at the end of qualifying) — and expires the live lease of the type.
Skipped and expired instances count for nothing. A grant made again after
a revoke starts an empty window and qualifies again, unless `{ qualify:
false }`.

| Route | |
| --- | --- |
| `GET /tasks/tests?type=&retired=` | `{ tests: TestView[] }`, oldest first; `retired=true` the retired alone, `false` the live |
| `GET /tasks/tests/:id` | `{ test: TestView, instances: TestInstance[] }`, newest first |
| `POST /tasks/tests` | `{ type, show?, files?, expected, grade? }` → `{ test }`: `expected` checked against the type's answer schema (`400 bad_answer`); `files` the paths to come |
| `PUT /tasks/tests/:id/files/<path>` | the file's raw bytes (at most 3,800,000: what `task/file` can hand a page) → `{ test }`; a path not listed is `404 not_listed`. The test is `ready`, and served, once every listed file is there |
| `POST /tasks/:id/test` | `{ expected?, grade? }` → `{ test }`: a test made from a real task — its `show`, its files copied, and its accepted answer as `expected` unless one is given (a task with no accepted answer needs one). Its worker is never served it |
| `PUT /tasks/tests/:id` | `{ show?, expected?, grade? }` (`grade: null`: the type's) → `{ test }`; `409 in_use` once it was served or retired — retire it and make it again |
| `DELETE /tasks/tests/:id` | `{ test }`: retired, never served again, kept for the grades that name it |

```jsonc
// TestView
{
  "id": "5d1e…", "type": "pet-match",
  "show": { "guess": "same dog" }, "files": ["found.jpg"],
  "expected": { "same": true },
  "grade": "equal",                  // absent: the type's
  "fromTask": "9f2c…", "fromWorker": "p256:02ab…",  // made from a real task
  "ready": true, "missing": ["…"],   // missing: listed files not there yet
  "created": 1762948800000, "createdBy": "admin-1",
  "retired": 1763000000000, "retiredBy": "admin-1",
  "served": 31, "passed": 27, "failed": 3, "errors": 1
}

// TestInstance
{ "task": "…", "lease": "…", "worker": "p256:02ab…", "status": "settled", "served": 1762948800000,
  "answer": { "same": false }, "answeredAt": 1762949000000,
  "grade": "fail", "gradedAt": 1762949001000, "note": "the answer differs from the expected one" }
```

The in-process service (`strut.tasks`) also tells `onGraded` listeners
each grade: `{ lease, task, test, worker, type, result, answeredAt, at }`.

### Copies (`plans/human-steps.md` §7.6)

A `human` step's `copies: N` asks N workers one task (specs/SPEC.md
§4.1.9). How many a step may ask is the TYPE's `copies` (each copy is paid
work): a type without it asks one, and a step asking more than `max` fails
`bad_request: copies:` before a task is made.

| `copies` | | Default |
| --- | --- | --- |
| `max` | The most copies a step may ask for, and the most `more` reaches; 1 to 10 | 3 |
| `agree` | How many answers must match to settle; 1 to `max`, and at most the copies the task wants | 2 |
| `compare` | `"equal"` (as a test's grade), or `{ step, config? }`: a SEALED step comparing two answers in a grader's contract — the later as `answer`, the earlier as `expected` — run, billed and capped as a grader is (`400 bad_grader` when not sealed) | `"equal"` |
| `onDisagree` | `"more"`: ask one more worker, up to `max`; `"fail"`: dispute it | `"more"` |

- **Taken** like any task, by a worker who never held it, while its live
  and answered leases are fewer than the answers it wants; each answer stays
  on its worker's lease.
- **Decided** when the last answer asked for is in — a worker already at
  it is never cut off. Each answer joins the first earlier answer it
  matches; a group of `agree` (the larger, then the earlier, of two) settles
  the task with that group's first answer and worker. Otherwise `more`
  raises `copies` by one (the task is old, near the front of the queue),
  and at `max`, or with `fail`, the task is `disputed`: its run's step fails
  `task_disputed:`. `equal` decides in the last answer's own transaction; a
  step decides afterwards, while no lease is handed out, and a decision a
  restart or a failed comparison left is made by the minute's sweep (until
  the task expires).
- **Earned** by every copy as any answer is: booked when it is accepted,
  and kept whether or not it agreed — nothing takes a disagreeing copy's
  earning back. A test made from a copies task (`POST /tasks/:id/test`) is
  never served to any worker who answered it; a disputed one needs its
  `expected`.

The in-process service also tells `onAgreed` listeners each decision of a
copies task (not `more`): `{ task, type, agreed, answers: [{ lease,
worker, agrees }], at }`, `agreed` false when it was disputed.

### Files from a worker (`plans/human-steps.md` §5.6)

Some answers are a file: a photo of a court paper, a signed form. A TYPE
opts in with `attachments` (an admin's, as its answer and pay are):

| `attachments` | | Default |
| --- | --- | --- |
| `max` | How many files one answer may carry; 1 to 10 | 1 |
| `min` | How many it must carry; 0 to `max` | 0 |
| `types` | Media types it takes, `image/*` a family; 1 to 20 | `["image/*", "application/pdf"]` |

- **Sent** with `task/submit { lease, answer, attachments }` (the kit's
  `useTask().submit(answer, files)`), in `POST …/run`'s shape and caps (10
  files, 5 MB an image, 200 MB another file and together), then held to
  the type's rule; everything is checked before anything is written.
  `task/next` hands the rule out as `attachments`.
- **Saved** in the task's RUN's artifacts as `tasks/<task id>/<name>` (a
  job run's too, never the job's directory), a name already there numbered
  (`page-2.jpg`), BEFORE the task settles: the run wakes to them. A crash
  between leaves files no answer names.
- **Named** by the `human` step's output, `attachments: [{ name, mediaType,
  size, path }]` (`path` under the run's artifacts; absent with none), and
  per answer on a copies task's `answers`, the top-level ones the agreed
  answer's. Copies compare answers alone, never files. An `agent` step puts
  them on its prompt with `attachments: "{{ <step id>.attachments }}"`
  (the agent's `attachments` takes a list of the run's files beside `true`
  and `false`, specs/SPEC.md §4.1.9). Staff read them on the
  lease (`attachments`) and through `GET /tasks/:id/files/<path>`.
- **A test instance** takes them as a task does, checked alike, and drops
  them: it has no run, and a grader sees the answer alone (a type's check
  sees them, below).
- **The door.** A page's request on `POST /public/mcp` with a signed-in
  visitor's session, and any on `POST /mcp`, may be as large as a public
  launch with files (`PUBLIC_RUN_FILES_BODY_MAX_BYTES`, about 20.3 MB); an
  anonymous visitor's stays at 4 MB (`413`).

### A check before an answer is accepted (`plans/human-steps.md` §5.6.7 c)

A paid answer earns the moment it is accepted, and a workflow's own steps
run after that. To refuse a bad one first (a photo of the wrong thing), a
TYPE names a CHECK, an admin's as its pay is:

```json
{ "check": { "step": "grade/judge", "config": { "rubric": "A sharp photo of one whole book page or its cover: no text cut off." } } }
```

- **The step** is a SEALED registry step in the graders' contract, as a
  test's `grade` is — `grade/judge`, or one published `sealed: true` —
  never `"equal"`, which needs an expected answer. It is handed `{ answer,
  show, type, files? }`, no `expected`: the task's `show`, and the answer's
  files as `[{ name, mediaType, data }]`, `data` base64. Its `config` is
  the rule's. It runs once, under the type's `tests.gradeCapUsd` (default
  $0.05), for at most 30 s, and answers `{ supports, content }`. Who pays
  is picked as for graders: the deployment's grading principal, else
  whoever last saved the type (a save on the API key alone keeps them),
  else nobody is named and the server's own model key pays.
- **When.** In `task/submit`, after the answer's shape and files pass and
  before anything is written, while the page waits: a test instance's
  answer too (a page cannot tell it from a task), each copy's on its own.
- **A fail** (`supports: false`) refuses the answer `bad_answer: <content>`:
  the lease stays the worker's, so they send it again; no file is saved,
  no run woken or started, nothing earned. A check that cannot run (gone,
  not sealed now, past its time, no verdict, its model refused) refuses too,
  `bad_answer: this answer could not be checked just now: send it again in
  a moment`, and the server logs why once per type until one runs.
- **`grade/judge` as a check**: handed no `expected`, a model reads the
  `rubric` (default "The answer, and the files sent with it, do what the
  task asks."), the task's `show`, the answer and its images and PDFs, and
  replies `PASS: …` or `FAIL: …`; a FAIL's reason, which the worker reads,
  is in the task's language. Each answer is one model call.
- Nothing is kept of a refused answer.

### A run's reply — `task/reply`

After a worker answers, the run that asked can tell them what came of it —
the mirror of the `human` step's `show`, read after the answer (a picture
an `image` step drew from their photo):

```yaml
- id: tell
  type: task/reply
  config:
    task: "{{ shot.task }}"          # the human step's task
    show: { note: "Here it is" }      # a JSON object they see
    files: ["{{ remix.path }}"]       # files of this run they can open
    verdict: "{{ check.ok ? 'ok' : 'rejected' }}"   # the run's verdict on the answer
    why: "{{ check.reason }}"         # read by the worker; a rejection must say
```

| Step | Config | Answers |
| --- | --- | --- |
| `task/reply` | `{ task, show?, files?, group?, verdict?, why? }` | `{ task, at }` |

- **A verdict.** `verdict` (`ok`, or `rejected` with `why`) is the run's
  judgement of the answer the task settled with (a copies task's agreed
  one), given as staff give one ("Review" below) by `workflow:<name>`: it
  moves money as theirs does, counts against standing as theirs does, and
  staff can change it until it is final. On a type that pays on ok
  (`payOn: "ok"`) it is what the answer earns by: `ok` books it, a
  rejection leaves nothing owed, so a photo the run refused and its retake
  are paid once between them. `why` without a verdict is `400`; an `ok`'s
  empty `why` is none. A reply may be a verdict alone.

- **A group.** `group` (at most 200 characters, one line, trimmed) names the
  deliverable the task is part of — a book its pages, a batch its photos —
  which the run knows once the answer is in. A reply with only a group
  leaves what was told as it was; a later reply without one keeps it. Staff
  read and review a group as one (`GET /tasks/groups`, `GET /tasks?group=`,
  `POST /tasks/groups/review`, §14.15's `staff/groups` and
  `staff/review-group`, the Workers app's Answers by group) and mark it done
  (`POST /tasks/groups/status`, `staff/group-status`); the worker reads their
  groups, each with its status and why, and each answer's verdict and why
  (`task/history { groups, group }`), so their app can show what they handed
  in and what was sent back. A group is `open`, `submitted` or `done`: the
  worker hands one in (`task/group-submit`) and a run moves one between
  `open` and `submitted` (`task/group-status { type, group, status, why? }`,
  a step of a run alone, by `workflow:<name>`); `done` is staff's alone
  (`409 group_done`). Each move into `submitted` launches the type's
  `onGroupSubmit` workflow, if it names one.

- **Only the run that asked.** A workflow's step (`effect: "write"`, on the
  shared bag): the store reads the CALLING run off the step's run control
  — its id and workflow, never an input — and the task must be one that run
  asked (`unknown_task` otherwise). An app page's own call (a one-step run),
  another run naming the id, or a custom step forging one are refused; so is
  an agent's tool call.
- **Only on an answered task**: settled by an answer. Open, expired,
  cancelled or disputed is `not_answered`; a test instance has no run.
- **What it holds.** `show`: a JSON object, at most 256 KB. `files`: files
  of the run's artifacts, each a path or `{ path, name?, mediaType? }` (what
  a `human` step's `attachments` lists), at most 10, each at most 3,800,000
  bytes — what `task/file` can hand a page inside `step_run`'s 5 MB answer
  (a 3 MB picture, 4 MB as base64, passes). A reply has one of them, a
  group or a verdict. The
  task keeps `reply: { show?, files?: [{ name, mediaType, size, path }],
  at }`; the files stay in the run.
- **Replaced whole** by a later reply.
- **Read by** the workers who answered (every one, on a copies task): on
  `task/history`'s `reply`, its files through `task/file` with the lease
  they answered by — never a worker who skipped or whose lease ran out. And
  by staff: `GET /tasks/:id`'s `task.reply`, `GET /tasks/:id/files/<path>`.
- **A standing type** works the same: its run launches under the task's run
  id after the answer.
- **Opt-in**: a workflow that never calls it shows the worker nothing new.

### A run's adjustments — `task/adjust`

A run can pay a worker who held its task more than the task's pay: a start
fee, the time they spent, a bonus. The run works out the amounts (a
package's formula: minutes from its own records, a bonus once its check
passes); strut pays each as an ADJUSTMENT, the record staff's
`POST /tasks/adjustments` writes:

```yaml
- id: pay-time
  type: task/adjust
  config:
    task: "{{ rescue.task }}"        # the human step's task
    worker: "{{ rescue.by }}"        # or another worker who held it
    sats: "{{ minutes.total * 20 }}"
    kind: time                       # "start", "time", …; "bonus" by default
```

| Step | Config | Answers |
| --- | --- | --- |
| `task/adjust` | `{ task, worker, sats, kind?, why? }` | `{ adjustment: { key, worker, kind, type, msat, at, why?, by, ref, owner? } }` |

- **Only the run that asked**, as `task/reply`: the calling run, read off
  its control, must be the task's (`unknown_task`); never an agent's tool.
  The worker must have held the task — answered it, passed it on or let it
  run out (`unknown_worker` otherwise).
- **Each kind once per worker and task**: its key is
  `task:<task>:<worker>:<kind>`, so a replayed step pays nothing twice, and
  the same kind again answers the first.
- **Capped by the type**: in all, at most its `limits.adjustSats` per worker
  and task, checked in the ledger's transaction (`limit_reached` past it);
  a type without `adjustSats` pays no adjustments (`refused`). A save that
  leaves `adjustSats` out keeps it; `limits: null` or `adjustSats: null`
  clears it.
- **Paid at once**, never held or taken back: in the worker's balance, XP,
  the type's spend and budget, and `numbers`' `adjustmentSats`. `by` is
  `workflow:<name>`, `ref` `task:<task>`.
- **Charged where the task's pay is**: the owner account it was made under
  (`TaskRecord.payer`, from what is free, else `insufficient_funds`), else
  this server's wallet — whoever owns the type now. Never in a run a
  visitor paid for (`refused`): it set aside the task's pay alone.
- **After the step returns**: a run pays from the `human` step's output
  (`task`, `by`, `answers`) and the workers its own records name. A task
  that expired fails the step, so its workers are not paid this way.

### A run's leases — `task/leases`

The run that asked a task reads who holds it now and who held it, so it
can act on a hand-over while its `human` step still waits: tell a device
who may drive it, close the room the last worker was in, pay that worker
for their time (`task/adjust`). A branch beside the `human` step reads it
by the step's id; `since` and `wait` make a `loop` turn once per change:

```yaml
- id: watch
  depends: []                        # beside the human step, while it waits
  type: loop
  config:
    maxIterations: 200
    until: "{{ $current.status && $current.status !== 'open' }}"
    body:
      id: leases
      type: task/leases
      config:
        step: rescue                   # a top-level human step of this run
        since: "{{ $current?.cursor }}"
        wait: 50000
```

| Step | Config | Answers |
| --- | --- | --- |
| `task/leases` | `{ task \| step, since?, wait? }` | `{ task: string \| null, status?, holders: string[], leases: [{ worker, taken, expires, status, closed?, reason? }], cursor }` |

- **`task` or `step`**, one of them: the `human` step's `task` output, or
  the id of a top-level `human` step of this run. By `step`, `task: null`
  (and `cursor: "none"`) until the step has made its task.
- **Each lease, oldest first**: `status` `open` (`holders` are these
  workers), `submitted` (answered), `skipped` (passed on, with the
  `reason` the worker gave) or `expired` — an open lease past `expires`
  reads `expired` before the sweep marks it; `closed` is when it ended.
  Never a lease's id: that is the worker's.
- **`since` + `wait`**: `since` is a read's `cursor`; with `wait` (ms, at
  most 55 000) the read holds while the task's status and leases are the
  same, looking every 250 ms, and answers as soon as one changes or `wait`
  runs out. Without `since` it answers at once.
- **Only the run that asked**, as `task/reply` (`unknown_task`); never an
  agent's tool. The run's wake on its `human` step is held while the branch
  runs: end the loop when `status` leaves `open`.

### Review (`plans/human-steps.md` §9.6)

A settled answer has woken its run, and the run has gone on. So a review
is a MARK on the answer, never an undo: `PUT /tasks/:id/review` (full
scope; the service's alone, so no step but the Workers app's
`staff/review` reaches it) changes nothing in the run — its step's output,
its events, the task and what a `human` step reads stay as they were, and
no run is woken. Checking before the run goes on is the workflow's (a
second `human` step of a review type, or copies).

- **Per answer.** A verdict is keyed to the ANSWER — the task and the
  worker who gave it — so each of a copies task's answers is reviewed
  apart (`worker` names which). One row an answer, replaced when it
  changes (`reviews` in `tasks.db`). Only a real task's answer: a test's is
  graded.
- **`ok` or `rejected`.** A rejection says `why`; `ok` may. Both keep who
  gave it (`by`) and when (`at`).
- **Changeable until the hold ends, then final.** `until` is the answer's
  earning's `releases`, or for an unpaid answer the type's `holdHours`
  from when it was answered. A first verdict may come later, final at once;
  any change after `until` is `409 final`. On a type that pays on ok, a
  paid answer with nothing booked has no `until` and is never final: no
  money moved, so a rejection (the run's too) can become `ok` any time,
  which pays it.
- **By a person or the run.** Staff give it here; the run that asked gives
  one with `task/reply`'s `verdict`, `by` `workflow:<name>`.
- **Standing.** A rejection counts against the worker's standing in the
  type as a failed test does: a `fail` in the window, at the time the
  answer was given, for answers given since the grant (`standing.rejected`
  says how many of the window are rejections), and the standing check runs
  after it, so it can revoke (`why` says how many of the window were
  rejected answers). `ok` takes it out of the window; it is not a pass, and
  a revoke it caused stays. A type with no tests has no standing to move.
- **Money.** Inside the hold a rejection TAKES BACK the answer's earning
  (its `takenBackWhy` is `review: <why>`, `takenBackBy` the reviewer), and
  `ok` RESTORES that take-back: the earning counts and is held again, and
  the take-back it cleared is kept in the ledger (`pay_restores`). `ok`
  restores only a take-back a rejection made, never one by hand (`POST
  /tasks/:id/take-back`) or a graded test's. Past the hold nothing moves:
  a first rejection then is a mark and a standing fail alone, and paid
  money never moves back. On a type that pays on ok, `ok` BOOKS the
  answer's earning (held its type's hold from then) and a rejection before
  any ok books nothing. The answer carries its `earning` after the
  verdict.

### Asking for a task type — `task/set-type` (`plans/human-steps.md` §9.8)

The BUILDER writes a workflow with a `human` step and its worker app, so it
is the one that knows a task type is needed. It may ASK for one; an ADMIN
says yes. Two steps, on every step's bag, over `ctx.services.taskTypes`:

| Step | Config | Answers |
| --- | --- | --- |
| `task/types` | `{}` | `{ types: [TaskType less changedBy, plus openTasks?, workers?, answeredWeek?, readyTests?] }`: each type (`open`: open or invite-only), its open tasks (`openTasks`), how many workers hold it (`workers`, a count: who is the staff's to read), its answers in the last 7 days (`answeredWeek`) and its ready tests (`readyTests`). The four counts are absent on a server whose task store is its host's and answers no queue |
| `task/set-type` | `{ name, title?, app, answer?, leaseSeconds?, withinHours?, enabled?, open?, paySats?, holdHours?, payOn?, limits?, tests?, copies? }` | `{ type: TaskType }`, as a PROPOSAL an admin accepted (§12) |
| `task/report` | `{ type?, days? }` | `{ types: TypeNumbers[] }` (`GET /tasks/numbers`'s): how the work is going, read inside the assistant's turn |
| `task/grant` | `{ type, worker? }` | `{ worker, type, status, notice? }`, as a PROPOSAL an admin accepted: `worker` left out is the person who asked |
| `task/set-own-type` | `task/set-type`'s config without `owner`, `starter`, `standing`, `round`, `onGroupSubmit`, `check` | `{ type: TaskType }`, owned by the CUSTOMER who accepted the PROPOSAL (below) |
| `task/account` | `{ before?, limit? }` | `{ owner, entries }` (`GET /tasks/owners/:owner`'s): the run's customer's own account |
| `task/deposit` | `{ sats }` | `{ paymentHash, invoice, sats, expires }`: a Lightning invoice that credits the run's customer's own account once paid |
| `task/deposit-read` | `{ paymentHash }` | `{ status: pending \| paid \| expired, sats }`: one of the run's customer's own deposits, read now (credited once paid) |

- **Customers** (`plans/task-owners.md`): a customer is a member whose
  account an admin opened under the member's own id. On a customer's run,
  `task/types` and `task/report` answer their own types alone, and
  `task/account` their own account (`not_a_customer:` for anyone else);
  `task/deposit` and `task/deposit-read` add sats to it by invoice and read
  one back (another's reads `not_found:`).
  `task/set-own-type` is a proposal the CUSTOMER accepts; its door opens
  only for that accepted record, saves the type owned by them, and refuses
  a name another customer or the house has (`name_taken:`), a step grader
  or comparator (`admin_field:`), and a change of pay or copies while any of
  the type's tasks is open (`open_tasks:`). A customer's runs ask only their
  own types; another customer's type, or the house's, fails the `human`
  step with `refused:`.

- **Only as a proposal an admin accepted** (`approver: "admin"`, as
  `package/install`): a direct call, a workflow's step, `meta/run-step`
  and a subflow are refused. The door behind it (`taskTypes.save`) opens
  only for the ACCEPTED `task/set-type` record on disk for that name and
  that input, the admin's edits included (`set_type_needs_admin:`
  otherwise), so a forged `ctx.proposal` saves nothing. The type's
  `changedBy` is the admin who accepted. A member's accept is `403
  admin_required:`.
- **Checked before it is proposed.** Each field is held to what `PUT
  /tasks/types/:name` takes: the answer's shape to the subset strut
  checks, `tests` and `copies` to their rules, the name, the bounds and the
  pay to the msat. A shape strut cannot check is the model's error, and no
  proposal is made. A grader step is checked when the type is saved.
- **Built on a card still waiting.** No type of that name yet, but a
  `task/set-type` card for it still pending in this thread (`waiting`): the
  ask is merged over that card's input as a change would be (`askOver`) and
  kept so on the record, the card shows the whole type and says "It replaces
  the earlier card for this task.", and the waiting card is closed
  (`replaces`). "Make it $6" before the first card was approved leaves one
  card, the whole task at $6.
- **Merged over the type.** A field left out keeps its value, never the
  default; `tests` and `copies` objects merge over the type's own rules (or
  the defaults), `standing` replaces the type's, and `null` turns any of
  them off. A new type needs `answer`
  (`bad_request:` on accept otherwise; the card says so first).
- **Open unless asked otherwise.** A new type left without `open` is open
  ("Open task types"). A new PAID open type has no tests yet, so anyone
  signed in earns from their first answer: the card's **Who can do it** says
  so as a danger, and the admin's accept saves it.
- **What it cannot do.** It grants no worker, deletes no type and changes
  no worker: those are an admin's, in the Workers app (§14.15).
- **Seeds.** Only the `builder` workflow grants `task/types` and
  `task/set-type`, and lists `task/set-type` in `approve:`. The `job` and
  `orchestrator` seeds do not, nor the builder chat, which has no
  proposals.

**The card** (`describe`, §12), for an admin who is not technical,
actions "Approve" and "Don't". Its title is "New task: <name>", "Change
task: <name>" or "Turn off task: <name>" (the name's dashes as spaces), and
its summary one sentence in the person's words — who can do it, when, and
the pay in dollars with the sats: `Only people you invite can do the
"coffee shop visit" task whenever they like, as many as they like, for
$3.50 (5,500 sats) each, paid from this server's wallet.` Then, shown: for
a change **What changes** (each field before and after, in the same
words); **A worker hands in** (the photos or files, then each question by
its title and what is given — `• The same pet? — yes or no`); **When**
("Any time…", naming the workflow each one starts, for a standing type;
"When a workflow sends one out…" otherwise); **Who can do it** (only
people you invite, or anyone signed in to the worker page; a paid type
anyone may take with no qualifying test, or short of its K ready tests, is
a danger saying so plainly); **Pay** (dollars and sats, the wait before a
worker can withdraw, for a change the pay now and what the last week's
answers would have cost; a RISE is a danger). Under Details (`detail:
true`): **Task type** (its name and app; a danger, shown, when the app is
not here or does not grant `task/next` and `task/submit`), **The answer**
(one line per field — `same ("The same pet?"): yes or no, required` — or
"needs the app's own view" with the schema), **Time limits** (the lease,
and the expiry unless standing), **Workers**, for a change **Open tasks**
(with new questions, that their answers are checked against them), and
**Tests** and **Copies** (a merge the save would refuse is a danger,
shown). It reads a type's rules, never a test: no expected answer is on
it.

### Support — the staff's chat with workers (`plans/support-chat.md`; `plans/people-and-hosts.md` §5)

Workers write to the treasury daemon's account, named "Support", from Peel,
as to any contact; staff answer from the Workers app's Support tab
(§14.15). Support is an APP: it has no route of its own. Its tables are
the Workers app's own SQLite (its `db/001-support.sql`; the test package's
`src/apps/__fixtures__/workers-package/apps/workers/db/001-support.sql`: `conversations`,
`messages`, `files`, `settings`; §14.1's `sqlite/*`), the page reads and
writes them with SQL, and six `support/*` tools do what touches the
daemon. Strut no longer reads the daemon's DMs: the daemon hands each
record to `support/receive` through the Workers app's `hosts:` (§13.5).

**The daemon's call.** `POST /mcp` with the `sphinx` host key (§13.4),
`x-strut-account: sphinx:<the contact's pubkey>` and the contact's alias in
`x-strut-account-name` (which names them, §13.3), calling `step_run { app:
"strut/workers", type: "support/receive", config: { records } }` (the name
strut's own had; the host door reads it as the Workers app, §14.15). Each record
is one of the daemon's DM feed (`specs/LIGHTNING.md`, "Support's DMs"),
all of one contact, oldest first — a worker's file with its bytes (`file: {
data, name? }`, or `fileError: "too_large"` over 25 MiB). The answer is `{
kept, skipped: [{ seq?, id?, error }] }`: a record kept before changes
nothing, so a retry is safe, and one that cannot be kept (another contact's,
a malformed one) is skipped and named, never the call. The daemon sends
each record in order, one call at a time, until a `2xx`. A record that
changes (a send's `status`, a deletion) comes again under a new `seq`;
Support keeps the newest it saw per message, so an older one never undoes
a newer one. Each call tells the app's channel `support` (a state, `key:
"changed"`), and when a welcome is due starts `support-outbox`.

| Tool (the Workers app's page unless said) | |
| --- | --- |
| `support/receive { records }` | The daemon's, above. Never a send: a host's bag has no `sphinx` |
| `support/send { worker, text?, replyTo?, file?, retry? }` | `{ message }`: kept as `sending`, sent from "Support" (`POST /dm { id, to, text?, reply?, file? }`, `id` 64 hex strut made), kept `sent` or `failed` with `error`. `worker` is the worker's actor; `file` is `{ base64, type, name }`, at most 2.5 MiB, its bytes kept (a Retry sends them again), `text` then its caption; at most 32 KiB as the message's JSON with its quoted id (`bad_request: too long`). `retry: <key>` sends a failed one again under its id, or one still `sending` a minute on with no id; the daemon sends one id once. `no_conversation` for a worker who has not got Support as a contact |
| `support/delete { key }` | `{ message }`: one of Support's own deleted for both sides (`POST /dm/:id/delete`); a failed one here alone; `not_yet` while still sending |
| `support/file { key, offset? }` | `{ key, name?, mediaType, bytes, offset, base64, next? }`: a message's file, 3 MB from `offset` (a step's result is capped at 5 MB, §14.1); ask again from `next`; the pieces' base64 joins as one. `no_file` for none kept or deleted |
| `support/set-photo { photo: { base64, type } \| null }` | `{ url }`: Support's picture through the daemon (`PUT`/`DELETE /dm/photo`), jpeg, png, webp or gif, at most 1 MiB (the page sends a 512 px JPEG); its bytes kept in `settings` to show |
| `support/send-due` | `support-outbox`'s one step: `{ sent }` |

`support/send`, `support/delete` and `support/set-photo` need the `sphinx`
capability (`plans/people-and-hosts.md` §4): on a first-party page's bag
shown to an admin, on a package's Workers app's call shown to an admin
(`workers: true` alone), and on a run the box's Workers app launched,
nowhere else. With no message token, or an NWC wallet, they refuse
`not_available`.

**A package's own steps as Support.** A package whose `strut.yaml` says
`requires.sphinx: true` (shown at install; `GET /packages` lists
`sphinx: true`, §16) has its OWN steps hold `sphinx` in those places when
the call or run is for one of its own apps and the step is not an agent's
tool; any other package's step, and one that did not ask, never holds it.
The daemon's call names `support/receive` as above; it runs the Workers
app's package's own `support/receive` when the package ships one (a step
name in an app of a package is that package's own first), else strut's,
and its bag holds no `sphinx` either way. A package hears a payout paid
through `on: [{ event: payout.paid, workflow }]` (§16, "Workflows on graph
writes"), which runs for its Workers app, so it writes its own line.
Strut's payout line and welcome go only to a Workers app whose database
holds the tables above.

**What the page reads and writes.** Conversations (`actor` is the worker:
`secp:` and their pubkey without its first byte), unread counts
(messages from the worker past `seen_key`), a thread and search are SQL. So
are the page's own columns: `seen_key` / `seen_at` (shared by the staff),
`status` (`open` or `done`; a worker writing again reopens it),
`assignee` (taken: the page writes and compares `:actor`, which strut binds
to the viewer, §14.1), and `settings` (`welcome`, `payout_lines`). Each
write is a kept `step:sqlite/exec` run with its admin, and the page writes
"seen" only when there is something unread. A message row is `{ key, id,
from_me, kind, text, reply_to, sats, deleted, by, status, error,
media_type, file_name, file_size, file_state, seq, at }`: `kind` is
`message`, `file`, `payment` (sats a worker sent: a line, not in the
books) or `contact` (they added Support); a deleted one keeps its row and
the page shows "Message deleted"; `by` is the admin who sent it, or
`welcome` / `payout`, and the page never shows an admin's; `file_state` is
`kept`, `too_large` or `failed`. The page reads again when the channel
says so, and every 30 s besides. It shows the tab when the wallet is a
Sphinx daemon with its message token (`earnings/read { wallet }`'s
`messages`), or Support has a conversation.

**The welcome** (`plans/support-chat.md` §5). Empty, none is sent. Once an
admin saves it, a trigger on `settings` keeps when it was turned on
(`welcome_since`); a `contact` record newer than that marks the
conversation's welcome due, and `support-outbox` sends it, once per worker
(`welcomed_at`). Saving again keeps `welcome_since`; clearing the text
turns it off, and the next save starts again from then. A worker who
already had Peel adds no contact (Peel ignores an invite on an account it
has; a Share link carries none), so a worker's FIRST `task/me` or
`task/next` here, signed in with Peel, sends it too: to the Sphinx address
their session carries (`POST /dm { to: <address> }`, the daemon meeting them
there for 3 sats), unless Support already has a conversation with them.

**Payout lines** (`plans/support-chat.md` §6). When a worker's payout
settles (§22, "Payouts"), the engine writes to them from Support `"Paid you
1,200 sats"`, once per payout (its id made from the payout's key), when
they are Support's contact and `payout_lines` is on (the default). It is
kept in the thread as `by: "payout"`.

Support as first built (the `/support` routes, its tables in the task
store's file and `<dataDir>/support/`) is dropped at boot, with no copy
(`plans/people-and-hosts.md` ruling 7).
