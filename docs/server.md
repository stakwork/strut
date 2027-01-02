# The server: createStrut, hosts and peers

`createStrut()` and what surrounds a run over HTTP: callbacks, rooms, the drain, the events sink, the MCP servers a caller or the deployment brings, and peers (other struts).

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| HTTP        | Hono + @hono/node-server                                                   |

## Key concepts

- **`createStrut()` is the primary entry point** (`src/createStrut.ts`).
  It builds a configured instance — Hono `app`, `workspace`, `store`,
  `services`, plus `run()`/`listen()`/`rebuildRegistry()` helpers — and
  mounts every route (`/workflows`, `/steps`, `/secrets`, `/chat` +
  `/chats`, `/health`, `/health/pulse`, static UI). Everything is injectable via
  `StrutOptions`: pass your own `workspace` (any `WorkspaceStore`),
  `registry` (disables step discovery + publishing), `store` (e.g.
  `MemoryRunStore`), `chatStore`, `secretStore`, `services` bag,
  `dataDir`, or toggle `serveUi`/`enableChat`.
  **Storage boundary:** nothing outside `workspace.ts` reads a workspace
  directory. `WorkspaceStore` exposes custom step code two ways —
  `getStepSource(type)` (text, all tiers) and `materializeCustomSteps()`
  (an importable dir for `buildRegistry`). The inherently-local things —
  run artifacts, step cassettes, the chat builder's shell cwd + scratch/ —
  hang off `dataDir` (default: the file workspace's root, so a
  file-backed deployment keeps one directory). Unspecified store defaults
  follow the workspace's kind (file → file stores under `dataDir`; any
  other impl → memory); an explicitly passed store always wins, and no
  capability is gated on a concrete class. `storage-conformance.test.ts`
  is the boundary's spec — a new backend passes by running it.
  **Graph backend:** `GraphWorkspaceStore` (`src/graph/workspace-store.ts`;
  `Neo4jWorkspaceStore` is its first name, kept as an alias) over any
  `GraphBackend` — Neo4j, or a LadybugDB file (plans/ladybug-backend.md) —
  keeps workflows/steps as `StrutWorkflow`/`StrutWorkflowVersion`/`StrutStep`/
  `StrutStepVersion` nodes (content-addressed versions; soft deletes;
  `USES_STEP`/`DEPENDS_ON` edges) and each version's steps as
  `StrutWorkflowStep` nodes (`collectStepRefs`, keyed by workflow, hash and
  path: `FIRST_STEP` from the version, `NEXT` along `depends`,
  `HAS_CHILD_STEP` to a nested body or `onError` step, `STEP_TYPE` to the
  type's `StrutStep`; a node per built-in step type is seeded at boot with
  `tier: core | lib`, which the custom-step reads skip, and the steps of
  versions published before are backfilled once, detached) through a dozen pattern-level statements
  written with the backend's dialect helpers, and passes the same
  conformance suite on both (`npm test` on a Ladybug file, `npm run
  test:graph` live on Neo4j). It is the default server's workspace
  (`src/graph/wiring.ts`; connection from `NEO4J_URI` / `NEO4J_HOST` /
  `NEO4J_USER` / `NEO4J_PASSWORD`, defaulting to localhost:7687 / neo4j /
  testtest like the mcp host — so Neo4j is a boot dependency);
  `STRUT_WORKSPACE_BACKEND=ladybug` puts it on one LadybugDB file instead
  (`<dataDir>/graph/graph.lbug`, `STRUT_GRAPH_DB`; `ladybugWorkspaceFromEnv`)
  — the desktop package's default — and a filesystem workspace found under
  the same `dataDir` is imported into the file at that boot
  (`src/graph/fs-import.ts`: every version under its label with its
  metadata, the files then moved to `fs-workspace.imported-<ts>/`, the run
  records left where they are; a failed import boots the fs workspace,
  loudly, and tries again next boot); `STRUT_WORKSPACE_BACKEND=fs` opts back
  into the file workspace. The backend behind the workspace (or
  `createStrut({ graph })`) is `ctx.services.graph`, what the `graph/*`
  steps read and write through. Runs/chats stay in
  their stores; `src/graph/projector.ts` (or the `graph/project` step)
  projects them into `StrutRun`/`StrutAgentSession`/`StrutToolCall`/
  `StrutChat`/`StrutTurn` with `EXECUTED`/`IN_RUN`/`IN_SESSION`/`SPAWNED`/
  `IN_CHAT` edges — summaries + `log_ref` pointers, never payloads, but
  for a CONVERSATION TURN's words, kept whole (`TEXT_MAX_CHARS`, 50k; past
  it the start and the end) and first in the node's search text, so
  keyword search reads what was said and the embedding its first 256
  tokens: a `StrutTurn`'s `user_text` / `assistant_text` (every text of
  the turn's steps, never its thinking), and on a `StrutAgentSession` with
  a `session_id` its `message` (the agent step's `message` config — the
  person's words when the prompt wraps them in more, which the
  orchestrator, job and builder seeds set to `{{ input.prompt }}` — else
  the prompt) and `reply` (a structured reply's `text`, else the result);
  a one-shot agent keeps previews, and no node keeps tool traffic, a
  system prompt or an attachment. Search hits carry the preview
  (`description_key`); `graph/graph-get` reads the whole text;
  idempotent upserts; on a Ladybug file the projector writes `StrutRun`,
  `StrutJob`, `StrutArtifact` and `StrutProposal` with `EXECUTED` / `IN_JOB` /
  `HAS_ARTIFACT` / `DELIVERED` / `IN_RUN` / `ACCESSED` and skips the rest, and its statements are the dialect's. **Every top-level run is projected when it ends**
  (`createStrut`, from the `services.onRunEnd` hook the verify pass rides;
  claims on or off; detached, so a graph that is slow or down never holds
  a teardown) — check runs (`origin: "verify"`) and `run_step` runs
  excepted; a kept step run still reaches the graph only with evidence.
  The verify pass does not project it again: `runRef` joins the projection
  in flight (`projectRunOnce` is single-flighted per run), else takes the
  settled node the graph holds. A `StrutRun` carries, beside its status
  and times, who launched it and from where (`origin`, `automation_id`,
  `actor`, `principal`, `parent_run_id`, `app` + `app_version`), what its
  model calls spent (`cost_usd`, `model_calls`, `input_tokens`,
  `output_tokens`, from `RunSummary.totals`, else summed from the log) and,
  when it failed, `failed_step` (the run overview's rule). WHO: a run a
  person launched themself (`personOf`: no `parentRunId`, `startedBy`,
  `wake`, `onWrite`, `automation`, `verify` or `trial`, and a person's
  origin — none, `app`, `host`, or `peer` on a person's credential) gets
  `Person -LAUNCHED->` from the `Person` with that `actor`, and a Jamie
  turn `Person -SENT->` its session (Neo4j); a job gets `Person -STARTED->`
  from its record's `createdBy`, wherever it started. The Person is made
  the first time (`personNode`, one at a time per actor), named by
  `people.db`'s name, else the actor; a name still the bare actor takes
  the person's name once one is known, and one the graph gave them since
  is kept. A version of a workflow, a step or an app gets `PUBLISHED`
  from its job and from its person when it is published, by the workspace
  store and not the projector (`linkPublishers`; `createStrut()` hands it
  the job index and the names, `setPublishers`), best effort: a link that
  fails is logged and the publish stands. A failed run's `Error`, and what
  caused and fixed it, are written there too, once per run
  (`src/graph/errors.ts`, docs/graph.md). A graph whose `Person` is not strut's (a box's own, keyed by
  its name, with no `actor`) gets none. `people.db` stays the record of who
  someone is (docs/security.md "People"). What the graph held before
  these links gets them ONCE PER GRAPH at boot (`backfillPeople`,
  detached): every live `StrutRun` with an `actor` (its `run.start` read
  for `personOf`), a Jamie turn's session, and every `StrutJob` from its
  record, a page of 500 at a time, stamped `strut_people_backfill_v1` in
  the migration ledger when done; a close ends it between pages,
  unstamped, and the next boot starts over (the edge writer keeps one
  edge per source, type and target). Then the
  workflow's RUN COUNTS are
  recounted onto its `StrutWorkflow` (`refreshWorkflowUsage`, one at a time
  per workflow): `usage_count`, `usage_count_30d`, `success_count`,
  `error_count`, `last_run_at`, `last_run_status`, over the live `StrutRun`s
  that `EXECUTED` one of its live versions — never incremented, so a
  re-projection changes nothing and `graph/project` backfills them; the 30-day
  count is as of the workflow's last projected run; a workflow delete clears
  them. **So is every builder chat, when one of
  its turns ends** (`projectChatOnce`, from `launchChatTurn`'s `finally`,
  and again when a detached run it launched settles; one at a time per
  chat, a call during a projection queuing one more): its `StrutChat`, a
  `StrutTurn` per user message, `SPAWNED` to each run it launched — the
  run's projection in flight is waited for. Neo4j only (a Ladybug file
  holds no chat types), and no `ACCESSED`: a chat's tool calls are not
  nodes. **An assistant conversation is the same `StrutChat`** (`kind:
  assistant`; a builder chat's is `builder`): a run that is a turn of one
  (the conversation index's record, `src/conversations.ts`) upserts it from
  the record — title, last status, turn count, who first spoke — and its
  agent session is `IN_CHAT` it, so a conversation is one node whichever
  way strut held it; its turns are the `StrutAgentSession`s, their words
  whole. Neo4j only, for the same reason. Runs cut off before their end, and chats older than this, are
  the `graph/project` step's. **Provenance convention:** a graph-touching step
  marks its output with `withAccessedNodes(output, [{ ref_id, node_type? }])`
  (`core.ts`; a non-enumerable marker — invisible to the model, `{{ }}`
  expressions, and JSON). `wrapToolsWithEmit` lifts it onto the tool call's
  `step.end` event as `nodes`, untruncated — the runner does the same for a
  graph step the workflow itself ran, and a step that launched another run
  reports that run's nodes as its own (`meta/run-workflow` from the child's
  log, `strut/run-workflow` from the peer's tail, peer-tagged;
  `foldAccessedNodes`) — and the projector writes one
  `ACCESSED` edge per ref the graph holds (`StrutToolCall → any node`; a
  workflow step's `nodes` are in the log only). Every
  `graph/*` (and mcp `jarvis/*`) node-touching step does this; a step that
  reports nothing gets no edges — never inferred from prose. **What is
  reported is what the caller NAMED** — fetched by ref or key, expanded,
  created, edited, moved — with its `node_type` and `name` (`describeNodes`
  in `graph/_shared.ts` reads them for a write that only had the ref).
  Never what came back as a list: `graph-search` reports nothing,
  `graph-neighbors` the expanded node only, `graph-edges` nothing (the
  edges among nodes the caller already holds), `graph-get` never its
  `children`, a `walk` hop the node it expanded and what it kept. The run
  flyout lists them per step (`kit/src/folds/accessed-nodes.ts` folds an agent's
  tool calls; filtered to `Concept` by default) and opens one in place
  through `GET /graph/nodes/:ref_id`. The same
  marker mechanism carries an agent step's transcript: `withMessages(output,
  session)` → `step.end.messages` (lifted by the runner for steps and by
  `wrapToolsWithEmit` for tool calls; `messagesOf` reads it).
  `server.ts` is a thin wrapper (`getApp`/`startServer`) over
  `createStrut()` — graph workspace by default, file stores for the rest.
  **Many struts in one process** (`src/folder-maps.ts`): a module that
  keeps something per data folder in a module-level map (the rooms, the
  proposals' index, the jobs' feeds, their archive and index passes, the
  history's repository state, the packages' `strut.yaml` reads) declares
  it with `perFolder(name, map)`. Each strut holds its folder from
  construction (`holdFolder`) and lets go last in `close()`; when no other
  strut in the process is open over the folder, every such map forgets its
  keys under it. So a process that opens and closes thousands of struts
  (an eval's samples, each on a folder of its own) keeps none of them, and
  a strut still open over the same folder keeps what it shares with the one
  that closed. A new map of that shape is declared the same way.

- **Run callbacks — a host hears the result without tailing**
  (`src/callback.ts`; createStrut's `postRunCallback`). `POST
  /workflows/:name/run { …, callback: { url } }` (and the `/:version/run`
  twin) validates the URL — http(s), else 400 and nothing launches — and
  the 202 carries `callback: true`, the host's proof this server honors
  it. When the run settles strut POSTs, once, `{ event: "run.end",
  workflow, runId, status: "success" | "error" | "cancelled", output?,
  error?: { message }, transcripts?: [{ step, stepType, url }], durationMs }`
  (a wake turn's also `delivered?`, what the job runs it woke on
  delivered, as the conversation index reads it: docs/jobs.md, "ONE WAKE")
  — each agent session as a LINK (`GET …/runs/:runId/transcripts/<step
  path>` serves its bare `messages` array), never inline — detached from the run's teardown,
  with the chat callback's delivery rules (a few retries; a 4xx is the
  host refusing it). The URL is the host's credential: `run.start` and
  `run.resumed` record `callback: { origin }` only, so no read endpoint
  (events, stream, summary) can leak it; the URL itself is kept by the run
  store beside the log (`RunStore.setRunCallback` / `getRunCallback` —
  `callback.json` on files — served by nothing), so a durable resume, by
  hand or boot-time auto-resume (§5.3), posts `run.end` the way the launch
  would have (before 2026-10-01 a restart dropped it, and hive learned of a
  resumed run only through its reconcile cron, up to 10 minutes later),
  and a run whose log ended but whose summary the dead process never
  wrote posts it when boot writes the summary. A restart still drops a
  post in flight; the host's fallback is `GET
  /workflows/:name/runs/:runId`. The web UI never sends one.
  **Rooms** (`src/rooms.ts`, plans/chained-orchestrators.md §3): for a host
  that cannot be called (a laptop behind NAT), `callback` and `jobCallback`
  take `{ room: true }` — the launching actor's room, a WebSocket the
  client holds open on `GET /rooms` — kept as `room:<actor>` wherever a URL
  is kept, so the store, a resume and the jobs' inheritance carry it
  unchanged; `run.start` records `callback: { room: true }`. Only a
  request whose actor strut can vouch for asks for or joins one (`full`
  with an actor, or `peer:person`); the shared peer key's actor is a
  header any strut sets. Not durable: a room with no socket open queues
  the newest 1 000 in memory. `strut/run-workflow { room: true }` asks a
  peer for one (`specs/CALLBACKS.md` §8).
  **Inbox** (`src/inbox.ts`): what a workflow tells a person (the `deliver`
  core step), kept in `<dataDir>/inbox.db` because it lives nowhere else.
  Each message also goes to the person's room as `inbox.message`; a client
  that was away catches up on `GET /inbox/changes` from its cursor, which
  survives a restart. Only for messages that are their own record: a
  proposal, a job or a run is read from its own feed, never copied here.

- **The caller's MCP servers — a host's way back into itself**
  (`src/mcp-servers.ts`). The pull-direction twin of `callback`: `POST
  …/run { mcp: [{ name, url, token?, headers?, toolFilter? }] }` (Hive's
  `McpServerConfig`, field for field; HTTP only — a caller names a URL,
  never a process for strut to start) hands this run's agents the caller's
  tools — Hive its org's MCP, any other caller its own. Kept exactly as the
  callback is: validated before anything launches (400), the 202 carries
  `mcp: true`, `run.start` / `run.resumed` record `mcp: [{ name, origin }]`
  only, and the entries — credentials included — are kept by the run store
  beside the log (`RunStore.setRunMcp` / `getRunMcp`, `mcp.json` on files,
  owner-only), served by nothing, so a durable resume reconnects. Every step
  sees them as `ctx.mcp` (beside `ctx.job`); the `agent` step's `mcp`
  (default `true`) turns them into tools, and `job/start` / `job/continue`
  / `meta/run-workflow` hand them on to the runs they launch, so a job
  started from a Hive turn reaches the same Hive. `strut/run-workflow`
  never forwards them: they are this caller's, for this strut. An agent
  with `mcp: false` keeps to its own tools and hands its tools a `ctx`
  without them — its sub-agents and the jobs it starts get none. A token
  that expires mid-run (Hive's are 4 h JWTs) makes the call an `Error:`
  text; the host mints for the run's length.

- **Peers — calling a workflow on another strut** (`plans/federation.md`
  §2.2, §3; `src/peers.ts`, `src/steps/lib/strut/run-workflow.ts`). A strut
  knows nothing about other struts; a host may tell it its OWN workspace (`self`: `PUT /self`, `STRUT_SELF`, `createStrut({ self })` — `{ id?, label?, description?, repos? }`, kept apart from the peers). A **peer** is a
  record someone put here — `PUT /peers/:id { baseUrl, token?, label?, description?, repos? }`
  (hive pushes one per workspace swarm, id = the workspace slug, what a
  person types as `@slug`) or `STRUT_PEERS` / `createStrut({ peers })` on a
  strut nobody can push to — kept in a fourth encrypted file, `peers.json`.
  A record stored under another `STRUT_SECRET_KEY` counts as not there, so
  the host puts it again.
  **Two kinds of link** (plans/peer-person-links.md): the record's `token`
  is the BOX's, for everyone here, and may be left out; beside it a person
  may hold their OWN token for the same peer id (`PUT
  /peers/:id/people/:actor { token }`, `DELETE` the same; full scope, the
  record on file first), so they are themselves on the peer. A `PUT
  /peers/:id` replaces the record and the box's token and keeps the
  people's; `DELETE /peers/:id` takes the people's with it, so an id put
  again for another box never carries them there. A record a package's step
  put (`Peer.byStep`) gets no person's token until the host puts it again
  (docs/security.md).
  `GET /peers` lists ids, labels and base URLs, `token: true` when the box
  has one, nothing about people; a peer's credential sees only the records
  with a box token, unmarked, as before people could link. No token has a
  read route. `GET`/`PUT`/`DELETE /self` is this strut's own record, never in `/peers`.
  Steps get `ctx.services.peers`: name a peer, make a request, the token
  injected inside — the run's person's own if they have one, else the
  box's (`forPrincipal`, bound by runner.ts `bindPrincipal`); with neither
  the peer is not there for them (`strut/list-peers` leaves it out, a fetch
  is `peer_unknown:`). A run with no principal, and anything strut reaches
  for nobody (pinging the peers when this strut's catalog moved, the
  package search over the peers' installs), uses the box's alone; a
  nobody-run (`runsAs`) is its workflow owner's run, so the owner's. The
  builder gets `list_peers` and `peer` on
  `list_workflows` / `get_workflow` / `run_workflow`, as the chat's actor
  reaches them (`builderDeps`). **`strut/run-workflow`**
  launches `POST {peer}/workflows/:name/run` with this run's principal as
  `x-strut-actor` — so the peer bills that person from its own delegation
  and binds `secrets` to them; nothing crosses — and waits on the peer's
  SSE tail, reattaching with `?skip=N` after a dropped connection. The tail
  is reader-initiated by design: a desktop strut behind NAT can call a cloud
  one, while a callback would need a route back. Cancelling the caller's
  run POSTs cancel to the peer; `wait: false` returns the handle;
  `job` is explicit and never this run's own (no shared directory across
  struts — the peer's job is a different job of the same name, kept there
  as `peer/<job>`). The peer runs only a workflow whose YAML says `peer:
  true`, as published (no `params`). The output
  is the peer's result; each entry of its `artifacts` comes back tagged `{
  peer, job }` (the job as the peer holds it) and is never resolved here —
  `run.end` carries it as it came, the Jobs view badges it and opens it
  through the read-through below, the host resolves it against the peer
  (`specs/CALLBACKS.md` §4). While it waits, the peer run's
  `job/status` calls (a step's, or the agent's `tool:job_status`, on the
  tail) are said again on THIS run's job as this run's line, `peer: <id>`
  on the update, so the job card here shows a build on a peer as it goes
  (docs/jobs.md "Live feeds"); only when both runs have a job, and only
  the line and checklist. A refused
  launch fails the step with the peer's message (not open to peers,
  `job_busy:`); an id not on
  file for the run's person is `peer_unknown:`; a peer that stays unreachable is
  `peer_unreachable:`. The token to give a peer record is the peer's
  `STRUT_PEER_KEY` (see "Auth": read, launch, control what it launched),
  never its deployment key. **Read-through, the files slice**
  (plans/chained-orchestrators.md §5): `GET /peers/:id/jobs/:job/files[/…]`
  and `/peers/:id/artifacts/:runId[/…]` fetch that peer's job files and run
  artifacts with this strut's token for it — the request's actor's own,
  else the box's — and `peers/<id>/` before
  either goes one more hop, each with its own token — so an entry tagged
  `{ peer, via, job }` opens from a strut with no record for `via`. And a
  peer's APPS (plans/apps.md §7.4): `GET /peers/:id/apps` and
  `/peers/:id/apps/:name/:version/files[/…]` (the document's `ETag` and a
  host's `If-None-Match` pass through), plus `POST /peers/:id/mcp`, which
  relays an app page's tools/call with the request's actor's token for the
  peer, else the box's — with a person token, the peer answers with
  `step_run` alone, as that person; an app's channel socket is relayed the
  same way, as its ticket's actor — so strut's UI hosts a
  peer's app as `?app=@<peer>/<name>`. The UI's viewer reads a peer's file
  with its own credential and shows the bytes (no file token here opens
  the read-through), and `?artifact=/peers/<id>/jobs/<job>/files/<file>&solo=1`
  shows one alone — what Peel opens for an org's deliverable (specs/API.md
  §14.3, "One file alone"). Those paths only; served under this
  strut's artifact headers (no scripts: the peer's file is untrusted
  content on this origin; a host frames a document's text); `?key=` never
  forwarded. An AGENT's read tools reach a peer without any of that
  (`src/peer-reads.ts`, 2026-11-29): `peer` on `meta/get-run`,
  `meta/list-runs`, `meta/search-runs`, `meta/get-workflow`,
  `meta/list-workflows`, `meta/get-step`, `meta/list-steps` and
  `graph/graph-get` makes the same read on that peer, off its GET routes —
  so a run `strut/run-workflow { wait: false }` started there, or one the
  peer's builder launched, is read with no launch and no model turn on
  the peer. A workflow sealed there keeps its runs from these tools, as
  from the peer's own. Not yet: the rest of read-through over HTTP (a
  peer's runs and workflows in the UI), a Peers dialog.

## Files

What each file and folder in this area is, in the order of the tree.

### `specs/`

design specs — read SPEC.md first; EVAL_, EVOLVE_, RUN_CONTROL_ companions; API.md is the client how-to for the HTTP API (every endpoint, response shapes, a worked run); CALLBACKS.md the one for `POST …/run { callback }`; DESKTOP.md the desktop app's how-to for the chain to a person's orgs (pairing records, rooms, the wake turn, deliverables through the read-through); WALLET.md the wallet contract an app's page and its host speak (NWC over the MCP Apps bridge, plans/app-payments.md), normative in `@strut/kit/wallet`; LIGHTNING.md what the SERVER's wallet must answer (plans/paid-runs.md §9): the Sphinx daemon routes `src/payments/sphinx-daemon.ts` calls (most not in the daemon yet: the sphinx side builds to it), the NIP-47 calls of the NWC provider, the error codes, the exchange rate

### `src/createStrut.ts`

createStrut() factory: Hono HTTP API + detached run launch + SSE run reattach (tail) + detached /chat (launch+reattach) + static serving; injectable registry/store/chatStore/services

### `src/folder-maps.ts`

The module-level maps keyed by paths under a data folder (`perFolder`), and the count of open struts over each folder (`holdFolder`, taken at construction, let go last in `close()`): the last strut over a folder to close makes every such map forget its keys under it, except under a folder inside it that another strut still has open. `keysUnder(dir)` lists what each map holds there (what `folder-maps.test.ts` reads). See "Many struts in one process" above.

### `src/server.ts`

thin wrapper over createStrut() (getApp/startServer) — the default server, on the backend `STRUT_WORKSPACE_BACKEND` names (graph/wiring.ts): Neo4j by default, `ladybug` one LadybugDB file + the fs import (a failed import boots the fs workspace, loudly), `fs` the file stores. Boots itself ONLY when it is the process entry (argv[1]'s realpath == its own file: `tsx src/server.ts`, `node build/server.js`, a symlink to either; or, under pm2, whose wrapper is argv[1], pm2's `pm_exec_path` == its own file) — a host whose own entry is called `server.js` and imports the barrel never starts it, run directly or by pm2 (server.test.ts spawns that host, and pm2's wrapper). `startServer()` installs ISO 8601 UTC log timestamps via `installLogTimestamps()` (`src/log-timestamps.ts`) before booting so startup, subsystem, and HTTP request/response logs carry date and time while structured JSON lines (such as `{"event":"ready",...}`) remain valid JSON with a `timestamp` field. Its SIGTERM/SIGINT handler first calls `markCleanStop()` (exported for scripts/desktop.js's handler too): `<dataDir>/stopped.json`, so the next boot resumes the runs this stop cut off as a planned restart, which the 5-resume crash-loop guard does not count (RUN_CONTROL_SPEC §5.3); then it closes the Ladybug graph and exits within 1.5 s

### `src/log-timestamps.ts`

idempotent `installLogTimestamps()` / `formatLogArgs()` helper: wraps `console.log`/`info`/`warn`/`error`/`debug` to prefix plain log lines with an ISO 8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ `) and inject a `timestamp` property into single-argument structured JSON object lines (preserving valid JSON for hosts parsing the `ready` event). Called by `startServer()` (never by `createStrut()`, so embedding hosts keep control of their own console).

### `src/boot-timing.ts`

where a boot's time went: `bootTiming()` → `{ part(name), line() }`. `createStrut` marks each part as it ends, and `listen()` logs one line, longest first: `[boot] 3.2 s: steps 1.3 s, history 0.8 s, other 1.1 s`. Read it first when a server is slow to start.

### `src/mcp-servers.ts`

the CALLER's MCP servers (`POST …/run { mcp }`): parseMcpServers (the launch field, Hive's `McpServerConfig` shape: name, url, token?, headers?, toolFilter?; HTTP only), mcpOrigins (what `run.start` records), connectMcpTools (the agent step's client: the SDK's Streamable HTTP client, lazy, one per server for the step; `<server>_<tool>` in name order, a server that fails skipped with a warning, a failed call an `Error:` text, results capped, images as `withMedia`)

### `src/mcp-registry.ts`

MCP servers REGISTERED once (`/mcp-servers` routes, `<dataDir>/mcp-servers.json`, `ctx.services.mcpRegistry`): values by secret NAME (`tokenSecret`, `headerSecrets`), resolved through the run's secrets — the actor's first; an agent's `agentTools: [mcp/<server>/<tool>]` (globs) connects them; a tool not marked `readOnlyHint` nor `ungated`, or named in `approve:`, records a proposal whose apply (`mcpStepDef`, decide's `stepFor`) calls it once. A per-launch `mcp` is untouched (specs/API.md §11.3). The one named `browser` is also the browser the `browser/*` steps drive (docs/browser.md "A browser registered at run time")

### `src/callback.ts`

host callbacks, shared by `POST …/run { callback }` and `POST /chat { callback }`: parseCallback (http(s) only), callbackOrigin (the loggable part), postCallback (one JSON POST, a few retries, never throws, never awaited by the work it reports on); a run's callbacks may name a ROOM instead (`{ room: true }` → `room:<actor>` kept where a URL is kept, `parseLaunchCallback` / `roomTarget` / `roomActorOf`; `postCallback` hands it to its `room` deliverer)

### `src/rooms.ts`

ROOMS (plans/chained-orchestrators.md §3): the callback contract over a socket the CLIENT holds open — a room per ACTOR, every open socket gets each `run.end` / `job.update`, none open → a bounded in-memory queue (1 000) flushed in order on the next join, a 30 s ping; `roomsFor(dataDir)` (one registry per data directory: the job callbacks' deliverer finds it from the job's root; forgotten when the last strut over the folder closes, `src/folder-maps.ts`). createStrut's `GET /rooms` + `strut.upgrade(req, socket, head, { basePath })` run the upgrade through the app's own gate and hooks (`env.incoming` = the Node request, as on HTTP), so a standalone strut (`listen()` hooks it) and a host that owns the server (mcp routes `/lab/rooms`) decide the room the same way; only a `full` or `peer:person` request with an actor joins

### `src/inbox.ts`

INBOX: a durable per-person message store (`node:sqlite`, `<dataDir>/inbox.db`, opened on the first write; `INBOX_IN_MEMORY` where the run store is in memory) behind the `deliver` core step and `ctx.services.inbox`. A message is `{ title, summary?, kind, severity, pointer?, dedupeKey?, origin?, sender? }`; one sequence number across all people (`inbox_meta.seq`) orders every write, and a `dedupeKey` write updates that person's message in place (same `id` and `createdAt`, a new `seq`). `list` reads newest first; `changes` reads after a cursor, oldest first, and long-polls on a `LiveFeed` (src/live-feed.ts) used only as the doorbell: the table is the record, so a woken read reads it again. A person keeps their newest `INBOX_KEEP` (1 000); `dropped:<actor>` in `inbox_meta` is the newest seq dropped, and a cursor before it reads from the start with `reset: true`. Opening a store drops, once (`proposal-copies-dropped` in `inbox_meta`), the proposal copies strut#1435 wrote (kind `proposal`, key `proposal:<id>`, no sender). createStrut pushes each write to the person's room (`inbox.message`) and serves `GET /inbox` and `GET /inbox/changes` to a `full` or `peer:person` request with an actor

### `src/drain.ts`

the DRAIN (`GET`/`PUT`/`DELETE /drain`, specs/API.md §8.1): what an updater or a backup turns on before restarting the process — every new ROOT run is refused with a `draining:` error (createStrut's `trackRun`, where every launch path registers, throws `DrainingError` for a run with no live parent; the HTTP launch routes, `POST /chat` and elicitation answers answer 503 + `Retry-After` first; a step run over HTTP that declares `effect: "read"` still answers), a schedule's fire is held, a wake turn stays queued on disk (launched when the drain lifts or at boot), and what is running finishes — a run a run in flight launches still starts. `idle` = no run executing (a paused one is not waited on) and no builder chat turn running and no public tool call in flight (src/public-tools.ts). In memory: a restart starts undrained; `minutes` lifts it by itself

### `src/pulse.ts`

the PULSE (`GET /health/pulse?since=<ms>`, specs/API.md §8.3; plans/scale-tests.md item 1): the box's health every second, the last 10 minutes in a ring in memory (none on disk: a restart starts it empty), behind the one gate — the key, a person's session or a peer's credential (`/health` alone stays open). One per PROCESS (`pulse`, a `createPulse()`): each createStrut `watch`es it with what only it knows — its runs in flight (paused ones not counted), its public runs against `STRUT_PUBLIC_RUNS_MAX` (past it a launch is refused, not queued: counted in `refused`), the wakes waiting (`Wakes.waiting()`), its data dir for `disk` — and unwatches at `close()`; the first watch starts the sampler (an unref'd 1 s timer, `monitorEventLoopDelay` at 10 ms, a `gc` PerformanceObserver), the last one gone stops it, and every hook is a no-op while nobody watches. A sample: `loop` (event-loop delay p50/p99/max beyond the 10 ms timer), `memory` (heap used, heap limit, RSS, GC pause in the second), `cpu` (% of one core), `http` (in flight, done by status class, p95: createStrut's first middleware), `runs`, `waits`, `graph`, `refused`, `models` (in flight, done, p95: `resolveModel` wraps every model it hands out, `counted` in src/llm.ts, a stream ending at its last part, error or cancel), `disk` (free bytes under the data dir). The code being measured reports with plain calls: **graph statements** are timed where the driver runs them — `Bolt.run` and `txRows` (src/graph/bolt.ts; the Neo4j engine's transactions pass their `Bolt`), every LadybugDB connection's statements (`timed`, src/graph/ladybug/db.ts, the model's read-only ones too) and the model's Neo4j Cypher (src/graph/query.ts) — grouped by FINGERPRINT (`fingerprint`: literals stripped), the top 10 a second by time and the 3 slowest statements in full; one over 200 ms is EXPLAINed once per fingerprint (`Bolt.explain`; on a Ladybug file the read connection, reads only: a write's EXPLAIN there takes a write transaction, refused beside an open one) and flagged `readsEvery` when its plan scans a whole label (`NodeByLabelScan`, `AllNodesScan`; Ladybug's `SCAN_NODE_TABLE`, where every node is one table, as against `PRIMARY_KEY_SCAN_NODE_TABLE`). A plan keeps its operators' names alone, each a copy (`ladybugPlan`): a name read out of the drawing is a slice of it and kept the whole drawing, up to 2 MB for a wide statement, in each of the 1,000 plans. **Waits are named** — `waited(name, ms)` from every place that makes people queue, a wait under 1 ms not counted: `package-writes` (createStrut's package `oneAtATime`), `projector` (graph/projector.ts `oneAtATime`), `public-runs` and `public-tools` (their admissions, one at a time), `wake` (from a conversation's first queued end until its wake turn launches: src/wake.ts), `ladybug-writes` (the file's write queue), `ladybug-reads` (reads held while the file's WAL is folded in: docs/graph.md). A new queue reports too: that is the convention. **Refusals** — `refused(kind)` where a budget says no: `address.requests`, `address.launches`, `address.calls`, `file-link.requests` (src/public-routes.ts), `person.day` (src/visitors.ts `createVisitorBudget`), `public-runs.full`, `public-tools.full`, `public-tools.address`, `item.day` (an item's daily cap: src/public-runs.ts, src/public-tools.ts)

### `src/events-sink.ts`

the EVENTS SINK (`STRUT_EVENTS_SINK`, `createStrut({ eventsSink: { url } })`): every run's events, whoever launched it, batched and POSTed to ONE URL the deployment names as `{ event: "run.events", events }` — telemetry for a server that draws what strut is doing. The ENVELOPE only (`slimRunEvent`, an allowlist: `SINK_FIELDS` + `error.message` + the run's `workflow`): type, when, which run and step, how long, what it spent, which version — never `input`, `output`, `messages`, `params`, `nodes` or a stack; a listener that needs more reads the run by id with the key. Hung on the services bag as `onRunEvent`, the twin of `onRunEnd` the runner calls at every emit (after a host's own). Batched (~1 s or 100), one POST in flight so batches land in order, retried briefly then DROPPED, the oldest dropped when the queue passes 10k — the log is the record; nothing in a run waits on it. A URL that is not http(s) fails the boot

### `src/peers.ts`

PEERS (plans/federation.md §2.2, §3): the other struts this one may call — `{ id, baseUrl, token?, label? }` in a fourth encrypted file, peers.json (`P_<hex(id)>`), behind PUT/DELETE/GET /peers (GET: ids, labels, base URLs, `token: true` — never a token) + `STRUT_PEERS` / `createStrut({ peers })`, the paste door for a strut nobody pushes to. `token` is the BOX's and may be missing; each PERSON's own token for the peer is its own entry beside the record (`T_<hex(id)>_<hex(actor)>`, plans/peer-person-links.md: `setPerson` / `deletePerson`, gone with the record), so setting one never rewrites the record or another's. `reach(id, principal?)` is the record with the token a request carries — the person's own, else the box's, else none — and `reachable(principal?)` the records so reached. `ctx.services.peers` names a peer and makes a request with that token injected (readable by nothing; what a step can do through it is the token's scope on the peer); unbound it is the box's view, `forPrincipal` a person's (re-binding replaces the person). The client the step and the builder's `peer` tools share: launchOnPeer (POST …/run, `x-strut-actor: ctx.principal`), tailPeerRun (the peer's SSE tail, reattached with `?skip=N` after a drop — reader-initiated, so a strut behind NAT can call a cloud one), cancelOnPeer, runOnPeer, listPeerWorkflows / readPeerWorkflow

### `src/peer-reads.ts`

What an agent's READ tools show of a peer: `peer` on the meta reads and on graph/graph-get lands here (a peer's workflows are peers.ts's `listPeerWorkflows` / `readPeerWorkflow`, the builder chat's). Only GETs, which any peer credential opens — the plain peer key is enough — and nothing runs on the peer. `peerRuns(peers, peer)` serves the three reads a run store gives (`listRuns` from `GET /workflows/:name/runs?limit=`, each summary kept from that answer; `getRunSummary`; `getRunEvents`, an agent session there a `transcript` link), so `listPeerRuns`, `readPeerRun` and `searchPeerRuns` are authoring.ts's own `listRunSummaries`, `readRun` (the run view, run-view.ts) and `searchRunEvents` over it: a peer's run comes back in the local shape, tagged `peer`. A search fetches each run's log whole and matches here. SEALED (src/sealed.ts): `sealedOnPeer` refuses a workflow whose active version on the peer says `sealed: true` (`GET /workflows/:name/flow`) and a step's own runs (`step:<type>`) sealed by this strut's namespaces or by the peer's listing (`GET /steps` carries `sealed: true` for a def that seals itself) — a rule of these tools, as the local one is: the peer's routes still serve a sealed run to a peer credential (a peer reads every GET route, ruled 2026-10-09 and 10-22), so a custom step with `ctx.services.peers.fetch` is not held by it. `listPeerSteps` walks the same paths as meta/list-steps from the peer's one listing; `readPeerStep` gives `{ peer, type, description?, origin, input, source? }` with `input` the config's FIELDS as the peer's form lists them (`GET /steps/:type/schema`: a peer serves no JSON Schema and no output schema). The tier is `custom` from the peer's label or its workspace list, else by the name — no namespace is core, `<namespace>/<name>` is lib — because a peer whose host built the registry labels every type `core`. `readPeerNode`: one graph node by `ref_id` or by `node_type` + `name`, with `children` its table of contents and where it sits — ONE call to the peer's `GET /graph/get`, which runs the peer's own graph/graph-get on a view pinned to the reader list it keeps for the caller (`graphView(graph, graphReaders, "peers" | "ui")`: a peer may run no step there, so the route runs it for it; always 200, `{ node }` or `{ message }`), so the answer is the local shape — `properties`, `edges`, `children`, `paths` — tagged `peer`, and graph/graph-get reports the node as accessed under the peer (`AccessedNode.peer`), so nothing resolves the ref against this graph. `owner`, `namespace` and `include_deleted` stay local. A 404 is a peer from before the route (2026-11-29) and is said so: for the graph alone, the SERVING strut needs this version too. A string when it cannot be resolved, as the local step answers.

### `src/throwaway.ts`

A THROWAWAY STRUT (specs/EVAL_SPEC.md §3): `openThrowaway(options, contents)` makes `createStrut` on a temp directory holding the `workflows` (each published as its admin), `packages` (each installed from its ref, `POST /packages/install { ref }` — `file:<dir>`, a git URL — before the apps; a package named with its ref keeps its own apps to its install) and `apps` (copied without `journeys/`, `node_modules` or app state, and published) it is handed, and nothing of the server's live data: its own workspace (files, or a LadybugDB file of its own with `graph`, `workspaceOf`), a data folder that is also its steps' data root, runs in memory, no secrets but the model keys, provider records and gateway `models` hands it (`MODEL_SECRET`, for a run that calls a model) and a fresh case's test `secrets`, a fresh case's `web` as its `services.http` (src/case-web.ts `fixtureWeb`: the sites its fixtures name answered from them, every other site real), and with `ownSteps` (a fresh case's; createStrut's option of that name) its workspace's own steps, custom and its packages', layered over the caller's registry, so its work may write a step and its packages' steps load, its `secrets` strut's own capability over those values with `ownSecrets` held by its admin (a fresh case's `person.secrets`: a run whose principal is the admin reads them first, a package step as `secrets.own`), with `approves` (a fresh case's, unless its `person.approves` is false) its admin as createStrut's `testPerson`, who says yes to each card of those step types the moment it is made (docs/knowledge.md "The test person's YES"), its `graph` contents written last (src/graph-seed.ts, needs `graph`), a payer that refuses every payment (`PAYS_NOTHING`: it reads its server's environment, wallet included, and a fresh sample's test person says yes to a purchase too), in container mode homes of its own (createStrut's `ownHomes`: a person's home there is the throwaway's, removed with it, docs/agent-launcher.md "Home folders"), nothing in the background, and every seeded feature off unless `on` names it (`ThrowawayFeature`). Its steps are the caller's `registry` (the server's own, in this process), so the caller refuses a step that keeps data at a fixed path before opening one (src/journeys/guard.ts). The handle: `strut`, `dataDir`, `request` / `call` as its admin, `fetch` (its admin with full access, anyone else as a member), `run` (a workflow) and `step` (a step), each throwing on a failure, and `close`, which drops the strut, its graph and its folder; a failure while it is filled leaves nothing. The journey copy is made on one (src/journeys/copy.ts, docs/apps.md "JOURNEYS"), and so is each sample of a case that starts fresh (EVAL_SPEC §3, docs/knowledge.md "A CASE THAT STARTS FRESH"): `FRESH_FEATURES` are on, and `runKept(throwaway, home, workflow, input, options)` runs the case there and, once its work is done (src/work.ts `workDone`, up to 30 minutes), copies each of its runs into home's store with what caused it, its job's directory into home's jobs, and each top-level run's cost onto the budget job it spends (`Home.spent`).

### `src/steps/lib/strut/`

strut/list-peers: `self` (this workspace, when set) and the peers on file as an agent chooses one — { self?, peers: [{ id, label?, description?, repos? }] } (what the host said each workspace holds), never a token or URL. strut/run-workflow: dispatch-through (plans/federation.md §2.2) — run a workflow on a PEER and return { peer, workflow, runId, status, output?, error?, durationMs }; waits on the peer's tail, cancel of this run cancels the peer's, `wait: false` returns the handle, `job` is explicit (never this run's own: no shared directory across struts); grantable to an agent as `agentTools: ["strut/*"]`. Gated by a host, its card is its own `describe`: "Ask the assistant on @<peer>" for the `orchestrator`, else "Run <workflow> on @<peer>", with the first line of the input's `prompt` under it (before 2026-12-17 the card was the tool description's first sentence). One call needs no card even then (2026-12-31, `asksOwnAssistant`): the person, in the turn of a message they sent from strut's own page (`ctx.app` first-party: the Jamie app), having their assistant ask their OWN assistant on a server they linked. The peer's token is then a person's (`peers.personOn`, the name in the token this strut holds; none for a record a package's step put on file, `Peer.byStep`), the workflow is `orchestrator`, the session is that person's own thread there, and the call holds nothing else (`params`, `version`, `job`, or an input field beyond `prompt` and `session`: `orchestrator` also takes an `agent` to run). It runs inside the turn and its answer is the call's result; the assistant there still asks before it changes anything. Any other call asks as before, and so does any turn with nobody there to have asked: a WAKE (a finished job's text, which may quote the web, would otherwise decide what is sent), a job, a turn a host launched with the key (its own wakes look the same: Peel's DM), a workflow's step, a package's agent, a trial. Four things ride on the tail it reads anyway: the peer run's `step.end.nodes` are folded onto THIS step's `step.end`, each tagged `peer: <id>` (a ref is only meaningful against the graph that recorded it — the projector skips a tagged ref, the flyout badges it, nothing here opens it); each entry of the peer output's `artifacts` comes back tagged `peer` + `job` — the job the peer's `run.start` recorded (`peer/<job>` on its peer key), so a `path` stays the peer's and artifact-refs.ts leaves it alone (an entry already tagged — the peer got it from a third strut — is re-tagged as the NEXT HOP, `{ peer: <this peer>, via: <the third>, job: <the third's> }`, opened through the peer's read-through, plans/chained-orchestrators.md §5; in the plain output, so the builder's pack carries it); the handle is journaled at launch as a synthetic `step.end` at `<path>#launch` (no stepType) so a resumed caller REATTACHES to the same peer run instead of launching a second one — the child did not die with the caller; and each `job/status` call on the peer run (`STATUS_STEP_TYPES`, its input checked by `statusUpdate`) is notified on this run's job as this run's own status line, marked `peer` — the feed only, never this log; a reattach reads the tail from its start, so the newest line comes back once (one per run, keyed by the run). Only when this run has a job and the peer's run has one (it said the line to no one otherwise). A peer run that died there and was not resumed is `peer_run_stale:` (its tail ends with `done { status: "stale" }`, retried with backoff first). An ask of the peer's `orchestrator` whose turn there started or continued a job: the job's end wakes the conversation that asked (`jobs.followOnPeer`, src/peer-jobs.ts, docs/jobs.md)
