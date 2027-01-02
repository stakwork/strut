# Jobs, conversations, wakes and proposals

Jobs (one directory and memory across runs), the job index and threads, conversations and the wake, live feeds, proposals, and the workflows strut seeds.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Key concepts

- **One wake — a conversation hears its job's reply** (`plans/jamie-app.md`
  §1; `src/wake.ts`). A job turn that ends naming a conversation on this
  strut (job/start's `startedBy.session`, a host launch's `conversation`, or
  a job on another strut: `src/peer-jobs.ts` for one the assistant there
  started when asked, `POST /conversations/wake` for a host's) runs one more turn
  of the conversation's workflow, its prompt the template's `params.wake`:
  Hive's web chat, a tribe, a call and Peel's DM all get the same wake, so
  no host keeps its own. The job's run.end says `wake: "launched" | "capped"
  | "none"`; the wake turn's says `wake: { job, runId }`. A card the
  person DECIDES (a proposal the conversation's turn or its job made) wakes
  it the same way, its prompt the decision's `[proposal-result]` line, its
  mark `{ proposal, runId, job? }`; the 202 of a
  conversation launch says `wake: true`, which is how a host knows to stop
  waking itself (§7). Specs: `CALLBACKS.md` §9, `API.md` §3.

- **A package starts a chat — work it starts for a person, as a Jamie chat**
  (`plans/package-seams.md` §7, ruled 2026-11-23; `conversation/start`).
  A package's workflow (an `on:` run, as the writer) or a page (as its
  viewer) calls `conversation/start { message, job: { title, brief, kind?,
  repos? }, about? } → { session, job }`: a new conversation of the run's
  person, `<person>/<12 hex>`, whose first turn is a PREPARED turn of the
  `orchestrator` — the person's `message`, strut's fixed reply `"On it."`
  and the job already running, its card read from the turn's job/start step
  (`turnJobs`) as for any turn. No model decides it: the job is `$prepared`
  on the run (`RunOptions.prepared`, on `run.start`), a launch-level field
  `startConversation` in createStrut alone sets — never in `input`, so a
  host's launch that puts `prepared` there is a model's turn as ever. The
  turn runs as any turn does, but its `turn` agent is SCRIPTED (`reply`,
  docs/agent-step.md): the answer `{ text: "On it.", start: <the job> }` is
  committed to the session as the model's final_answer, under the system
  prompt the turn rendered and the route it resolved, and no model is
  called — so the session's first turn is that exchange, and Jamie's next
  turn (the wake, or what the person types while the job runs) reads the
  person's message and the job it started. The message is the package's,
  sent in the person's name, so the session keeps it as data: under a line
  naming who started the chat and saying the person did not type it,
  between `<<<message` and `>>>` markers (`scripted.prompt`), the markers in
  it escaped (`unmarked`, src/wake.ts) as the wake escapes a job's reply. The
  chat shows the message as kept. The
  turn asks for the wake (`wakeAsked`), so the job's end reports in that
  chat; it carries the calling run's `on:` mark on to the job, so a
  package's chain stays one chain. The record keeps `from` (the calling
  workflow's or page's package) and links the chat to `about` (a node's
  ref_id; "Work about a node" below), on every list row;
  `conversation/list { about }` and `GET /conversations?about=` find the
  viewer's chats about a node, archived or not, newest first. It
  refuses with no person, inside a job's run (its own chat is where its
  work shows) and in a trial. Not sealed (`effect: "write"`): granted like
  any step. The chat's title is the job's. A box with no model connected
  starts no chat: the scripted turn resolves the model it answers under.
- **Work about a node — a chat or a job linked to any graph node**
  (`plans/work-about-a-node.md`; `src/about.ts`, `steps/lib/about/`). A
  canvas card, a customer, a legal matter: strut knows no app's node
  types. The link is kept on the chat's or the job's own record (`about`:
  `{ node, by, auto?, why?, at, removed? }` each), so a chat's link is as
  private as the chat and reading either reads its links with no graph
  scan. Made by `about/link { node, chat | job, why? }`, `job/start {
  about }`, `conversation/start { about }` and a page's first turn of a
  new chat (`run/launch { about }`); taken away by `about/unlink`,
  which keeps the link marked `removed`: readers leave it out, and only a
  PERSON links it again — a page's own call, as its viewer (`linker`,
  `pageCall`); any other run links as its workflow (`auto`), and is refused
  one a person removed. A person links a chat they may read; a workflow's
  run any chat (the canvas's hourly pass reads every chat's title and
  links them, ruled 2026-12-16), and any job. Read both ways:
  `conversation/get` and `job/get` answer `about`, each link's node named
  from the graph (type, name, `status`) with `open`, the link that opens it
  in the app whose app.yaml `opens:` lists its type (the first by name when
  two do), else in Knowledge (`?app=…&input=node%3D<ref_id>`); a node the
  graph no longer has is left out. A row of `conversation/list` and
  `job/list` carries the nodes' ref_ids, and `{ about: <ref_id> }` lists
  the chats or jobs linked to one — a job's read off its marks,
  `jobs/.about/<node>/<job>`, never every record (`jobsAbout`). A link is
  not a turn and not a use: neither `updatedAt` nor `usedAt` moves. Jamie
  draws a pill per node on the chat and its job cards, and a link
  `?app=strut/jamie&input=about%3D<ref_id>` opens a new chat about the
  node, linked at its first message.
- **Jobs — one directory and one memory across many runs**
  (`plans/jobs.md`; `src/jobs.ts`, `src/artifact-refs.ts`, `steps/lib/job/dir.ts`).
  A host hands strut work as a *job*: `POST …/run { job: "<id>" }` — a
  flat, global id the CALLER mints (the session-id format), beside `input`
  and `callback`, never in `input`. It is recorded on `run.start` and the
  summary, handed to every step as `ctx.job`, seen by templates as
  `{{ $job }}` (always a key in scope — `undefined` on a plain run, so
  `session: "{{ $job }}"` is a cold agent then, not an error), and kept by a
  durable resume. `job/dir` returns `<dataDir>/jobs/<id>/`, the SAME
  directory for every run of the job, held by one run at a time
  (`job_busy:`; a child run launched by `meta/run-workflow` shares it — the
  child carries the job, and `holdJob` walks `ctx.control`'s parent chain;
  a run that parks lets it go while it waits, and a wake — any durable
  resume — takes it again where `job/dir` replays, waiting for a run that
  took the job meanwhile instead of failing: `reholdJob`, `StepDef.onReplay`),
  and the generalization of yesterday's `workdir`:
  `git/checkout { workdir: "{{ $job }}" }` checks repositories out INTO it,
  the idle sweep removes those and keeps the job's own files (with the
  archive bucket, they go there once the job is idle: "A job's files in
  the archive" below). So a job
  workflow is `job/dir → agent (cwd: the dir, session: "{{ $job }}") →
  pack`, and turn twelve opens the `plan.md` turn three wrote with a
  transcript that remembers writing it; without a job the same YAML is a
  one-shot in the run's artifact dir. **Deliverables** are declared in
  the run's OUTPUT, `artifacts: [{ id, kind?, title, path | url | content }]`
  (`specs/CALLBACKS.md` §4): the `run.end` callback (and `GET
  …/runs/:runId/artifacts`) carries them resolved — `path` →
  `/jobs/<id>/files/<path>` (served like `/artifacts`, sandboxed) or
  `/artifacts/<runId>/<path>`, `kind` from the extension when omitted, an
  `error` when a file is not there — while `output` stays as packed. The
  same `id` on a later run is a newer version of the same thing; one live
  file behind one link is the contract (no snapshots). The job agent is the one
  WORKFLOW strut SHIPS, `job` (`src/workflows/job.yaml`, seeded at boot by
  `createStrut` through `src/job-seed.ts` — moved out of the mcp lab's seed
  on 2026-10-13: every job primitive was already strut's, and a standalone
  strut had a Jobs sidebar with nothing to run in it); its `params.tools`
  grow on the swarm, and a host appends its own grants and prompt section
  through `createStrut({ job: { tools, system } })` — the lab adds `pod/*`,
  a desktop strut adds nothing — and an installed package through its
  `strut.yaml`'s `job: { tools, approve? }`, naming its own steps (a Stadeum
  box's pods, plans/followed-repos.md §3) and strut's own steps one by one
  (`git/push` for a change ending as a pull request without a pod; stadeum
  plans/software.md §5, item 16), each held to what a package may grant
  (`strutGrantProblem`, docs/security.md "A package's grant of strut's
  steps"). A grant only adds: a tool is granted once whoever names it, and
  asks first when any grant (the template, the host, a package) says so. A `context/concept` step reads the `Job`
  Concept (seeded by strut, `src/concepts/Job.md`; `params.concept`) and the
  kinds under it into the end of the agent's system prompt, the way the
  builder's prompt reads `Workflow Builder`, so the agent sees them before
  it acts and opens the matching page: which workflow does which kind of
  work is its children, graph data, never prompt text. It does not have to
  open them all by itself: the ones that apply to the message are handed
  over in full (`context/pages`, docs/knowledge.md "The pages that apply"),
  after the page of the job's kind. The page's own docs
  are the agent's INSTRUCTIONS (2026-11-24): how to work, running a
  workflow, earlier jobs, no browser of its own, and that the work is done
  when it is verified, moved there from `job.yaml`'s `params.system`, which
  keeps the mechanics (the directory, the checkouts, the reply's fields).
  The read asks for `max: 10000`, the page being longer than a kind's.
  Looking at a site, and the captcha a person solves, is a kind of its own
  under it, `Browser`. Where no graph holds the page (a server on plain
  files), the step reads the file strut ships, and the pages under it open
  the same way (graph/graph-get, docs/knowledge.md). The thread keeps its
  first turn's prompt, so a job keeps the page and the list it began with.
  **A coding agent over ACP does the turn** when the launch names
  `input.agent` (Claude Code, Codex, goose, any ACP command): the one
  `work` step takes `agent: "{{ input.agent }}"` and hands the turn to it
  (the `agent` step's switch, docs/agent-step.md, plans/agent-containers.md
  §9.1), with `mode: input.mode`, `auto` when the launch names none
  (2026-12-08: in `edit` it could run no command, and its refusals' ask had
  no way back — nothing sets a job's mode, so a "go ahead" ran in `edit`
  again; strut's own agent runs its shell unasked here), and the launch's
  `model` (strut's `params.model` otherwise). Everything else is the step's as for strut's
  own agent: the same `params.tools` and `params.approve`, served to it over
  MCP for the turn, so a gated call is a proposal there too; the same reply
  shape, as the `final_answer` tool; the same prompt, the memory and Recent
  Work sections, the job id, the kind's page and the others that apply
  included. `system` (the
  mechanics and the `Job` page) opens its thread's first message instead
  of a system prompt. `result` reads `work.object`, else what a turn that
  never called final_answer leaves: the agent's text, the files its edits
  changed and its mode's ask. The step ignores `cacheTtl` and `maxSteps`
  and passes no `sshKeys`, and a `note` event in the run says so. Not for
  it: strut's checklist notes (`trackChecklist`, strut's own loop); its
  checklist is the agent's own plan instead (below), and what a compaction
  carries over (`carry`): the agent compacts its own conversation, out of
  strut's sight, so the memory and Recent Work it drops come back only when
  they change. The host's
  side (mint an id, launch, store the refs, proxy a link) is closed by design.
  **Holds** (§6): a tool that claims something that must outlive the run —
  a pod — records it on the job through `ctx.services.jobs.hold(job, { id,
  kind, release: { type, input } })`, naming the registry step that lets it
  go; the tool that releases it calls `release`. Strut runs the release
  steps (a bare type's active version, under a minimal context: the bag,
  the registry, the job) when the job is deleted — `DELETE /jobs/:id`,
  which then removes repositories, directory and record; 409 while a run
  holds it, 500 and nothing removed when a hold will not release — and
  from the idle sweep, which lets holds go before it removes repositories
  (a hold that fails stays for the next sweep; a bare run with no registry
  leaves jobs with holds alone). Strut knows nothing about pods: a hold is
  an id, a kind and a way to be released. One with an address carries
  `url`, the job's `urls.<kind>`, and may carry `links`, more addresses on
  it by name (a pod's second frontend), each the job's `urls.<name>` and a
  row of its own on Jamie's job card (`holdUrls`, job-index.ts: kinds
  first, so a name never takes a kind's place). A trial's sample of a job's case
  is a job of its own, `trial-<batch>-<hex>`, closed the same way once the
  sample is judged (src/trials.ts, docs/knowledge.md "Trials and tests").
  While it runs, no listing shows it (`GET /jobs`, `job/list`, Recent Jobs,
  a node's jobs: `isTrialJob` on the id, before its record is read) but for
  `trials` (`?trials=1`) and the past job a case replays as; `GET /jobs/:id`
  reads it, and its `StrutJob` says `trial: true` (docs/knowledge.md
  "TELLING TESTS FROM WORK").
  **The index** (plans/job-index.md; `src/job-index.ts`): a job you can
  name, find and read back. `POST …/run { job, title }` names it — the
  title is a launch-level field like `job` and `callback`, never in `input`
  (the workflow's `input:` block would strip it, and strut must write it
  onto the record without knowing the workflow); the RUNNER records every
  run launched under a job as one line on its record, at `run.start`,
  through `ctx.services.jobs.recordRun` (children with `parentRunId`;
  a resume records nothing), so a job's record is the job's history and the
  sweep keeps one that has runs. A session's turn line records the `job` it
  was made under (`SessionInfo.jobs`). `GET /jobs?q=` and `GET /jobs/:id`
  read it all back — runs with status, threads, holds, files, and the
  job's CURRENT deliverables folded from its runs' outputs (the "same id =
  newer version" rule of §3 made real: newest run first, first id wins,
  an entry with none keyed by its path, url, app or title as `run.end`
  keys it (`artifactIdOf`), nothing stored) — and `job/list` / `job/get` / `job/read` are the same
  reads as steps the job seed grants, so a turn can find an earlier job by
  words, see what it produced, look at a screenshot it took, and learn the
  thread id to continue. On a graph workspace the projector stamps `job` on
  `StrutRun` / `StrutAgentSession` and upserts one `StrutJob` node per job
  (title + a summary of its deliverables and latest reply; `IN_JOB` from
  each run) in the run-end hook, so `graph/graph-search` finds a job by
  meaning. Each current deliverable is a `StrutArtifact` too (one per job
  and artifact id, the fold's newest version: `HAS_ARTIFACT` from the job,
  `DELIVERED` from each run whose output declared it; another strut
  server's deliverable and one with an `error` are left out). A job whose
  directory has a `plan.md` with an items block also gets its `Plan` and a
  `PlanStep` per item, written at the end of each top-level run the way
  the file says them then (plans/plan-nodes.md, src/graph/plans.ts): what
  anyone searches to find a plan, its items, and the jobs that did them.
  `job/plan { job }` reads it back as `{ title, items: [{ id, title, state,
  after, jobs }] }` (null with no graph, or no plan), what Jamie's job card
  draws as a chart.
  A job's live links (plans/work-about-a-node.md) are `ABOUT` edges from
  its `StrutJob` to each linked node the graph holds (`writeJobAbout`),
  set again at the end of each top-level run and at once by about/link
  and about/unlink (`writeJobAboutOf`, when the graph has the job's node),
  so a canvas card reaches the jobs about it, and a job's Plan the card. Not
  yet: `job` on chats, a jobs sidebar, continuing ANOTHER job's thread from
  inside a turn (its files are in the other directory; `session_busy:`).
  **Neither a turn nor a listing reads every record** (2026-11-19). A
  swarm holds 100k jobs after months. The sweep used to read every record
  on every `job/dir` and kept checkout, and `GET /jobs` read them all (at
  once, through `Promise.all`) before it applied `limit`. Two indexes of
  empty files now sit beside the records, kept by `updateJobRecord`
  (jobs.ts) under the record's lock. `jobs/.used/<day>/<usedAt ms>-<id>`
  is one entry per job at its `usedAt`: the listing reads it newest first
  and stops at `limit` (`jobsByUse`), and `prefix` is decided on the id
  before a record is read. `jobs/.sweep/<id>` names the jobs the sweep has
  something to look at: repositories, holds, or a fresh record with no
  runs. A job of runs alone, which is most of them, costs a turn nothing.
  A job leaves `.sweep` once the sweep has seen it idle with nothing left,
  and a write that gives it a repository or a hold puts it back. Records
  from before are put in by one pass per data directory, the first time a
  sweep or a listing needs them, stamped in `jobs/.indexed`. What still
  reads further back: a filter (`workflow`, `mine`, `q`) reads until it has
  `limit` matches, all of them when nothing matches. With `q` and `limit`,
  the answer is the newest `limit` matches, title hits first, no longer the
  best-scoring `limit` of all of them.
  **A search stops after 5 seconds** (2026-12-09, `JOB_SEARCH_BUDGET_MS`).
  `q` reads each job's deliverables (the fold: every run's summary, each
  deliverable resolved), so a word few jobs carry read every job on the
  server. On peel (~60 jobs a day) that took 65–106 s, and once 18
  minutes, while the Jamie turn that called `job/list` waited on it. A
  search now answers with what it found once its time is up, and
  `searchedSince` (the `usedAt` of the oldest job it read) says how far
  back it got. A listing without `q` has no time limit. The search text
  of a job whose runs have all ended (`searchText`: each current
  deliverable's title and summary) is kept in memory until a run is
  added, its holds change or one of its workflows is sealed or unsealed,
  so the next search reads that job's record alone and gets further back.
  **An app reaches a job BY NAME** (2026-10-22): the `builder` publishes
  it and lists `{ id, kind: "app", title, app: "<name>", version?, input? }` in
  its reply, resolved to the version's document with `app: { name,
  version, hash, builtAt, input? }` (artifact-refs.ts); a job that ran the builder
  passes the entry on, and a page over the job's OWN results is an HTML
  file in its directory. The `Job App` kind and the job seed's `app/init`,
  `app/build`, `app/get` are retired — three doors to an app confused the
  orchestrator; the job-app RUNTIME went after it (a directory's own
  identity and narrowed token, the implicit own-job grant, "Publish as an
  app" — plans/chained-orchestrators.md §6): a `{ kind: "app", path }`
  entry is an error saying to hand the app over by name.
  **A job READS the apps here** (2026-11-25, plans/one-job-agent.md work
  item 1): the drop above took every `app/*` step, so a job asked for a
  screenshot of an installed app had no address for it. `job.yaml` grants
  `app/list`, `app/get`, `app/look` (as the person, in strut's own host;
  it needs the Playwright browser) and `app/calls`, and nothing that
  builds or publishes; the `Job` page says an app published here is found
  and looked at with them, not with browser-explore. job-seed.test.ts
  pins the four and runs each as the job's agent tool.

- **A job's files in the archive** (plans/retention.md §7.3; `src/jobs.ts`
  `archiveIdleJobs` / `openJobFiles`, `src/job-archive.ts`). With the
  archive bucket (`STRUT_ARCHIVE_S3_*`), a job's folder leaves this disk
  once nobody has used the job for the retention window: `STRUT_RETENTION`
  when it is a duration, else 7 days (ruled 2026-12-17: the fleet window,
  no window of its own). The retention sweep, hourly, uploads the folder
  without its working copies (copies, which `sweepJobs` removes and nothing
  uploads) and container mode's git caches as ONE gzipped tar,
  `<prefix>/jobs/<id>/files.tar.gz`, by the system `tar` streamed through
  `startLocal` (nothing written beside it; links, executable bits and, as
  root, owners kept), checks the object's size, notes it on the record
  (`JobRecord.parts.files`: `archive`, `evictedAt`; the run summary's
  `PartState`) and only then removes the files, leaving `ARCHIVED.md` in
  the folder: one line naming `job/read` and `job/get`, for an agent that
  looks there with its own tools (`cat`, `ls`, a container mount) instead
  of strut's. It is taken away before the files come back, so a job's own
  file of that name comes back as it was, and put back when they cannot
  come back. A job a run holds (a live
  controller with the job, or `holdJob`) or that keeps a hold (a pod) is
  left alone, and so is everything without a bucket (plans/retention.md
  §8.1). It reads only the jobs marked in `jobs/.local/` (put by every
  open; every job on file once per data directory, stamped
  `jobs/.local-indexed`), so a swarm of old jobs costs a sweep nothing.
  Every upload is whole: a job used since its last one goes up again over
  the same key. One sweep uploads up to 4 GB (`ARCHIVE_BYTES_PER_SWEEP`),
  the first job always. Whatever reads or writes the folder OPENS it first
  (`openJobFiles`, one at a time per job, beside the sweep's upload under
  the same lock), which brings the tar back into the folder and notes
  `restoredAt`: the runner for EVERY run under a job before its first step
  (a fresh run, a resume, a check of it, a child: `JobsCapability.open`),
  an upload and its delete, `GET /jobs/:id/files/<path>`, a run's files
  route when they are its job's, `job/read`, `job/file`, `job/get` (it hands out the
  folder, `dir`; one that cannot come back leaves the rest of the view and
  says why in `filesError`), the app and journey steps that name another
  job's folder (`app/get`, `app/publish`, `app/look`, `app/journey`,
  `journeys/play`, `journeys/check`, through `resolveAppPath`), and a
  `docx/*` step reading another job's file by its link. Files brought back
  stay a day (`RESTORED_KEEP_MS`), then go again; so do files this process
  opened (in memory, forgotten when the last strut over the folder closes,
  `src/folder-maps.ts`), so what reads or writes after an open, outside
  the lock, never finds the folder gone. A bucket that cannot give them
  back fails the open with `job_files:` (the run ends in that error; the
  file route answers 503): a reader must not find the folder empty, nor a
  writer write where a later restore lands. A listing brings nothing back:
  the paths the folder had are kept in `jobs/.archived/<id>`, and
  `listJobFiles` (`GET /jobs/:id` `files`, `GET /jobs/:id/files`) and
  `jobFileExists` (a deliverable's link, an artifact url; a folder is there
  while a file under it is) answer from them.
  `sweepJobs` keeps the record of a job whose files are in the bucket, and
  `DELETE /jobs/:id` deletes the object. Not brought back at the start of
  a turn: the read-only mounts of other jobs' folders a conversation's
  sandbox gets (container mode's `readJobs`), which would bring back every
  job a conversation ever started at each of its turns. A mount is the
  job's own folder, so a `job/get` of the job in the turn fills it.
- **A budget on a job — a cap on its model calls, kept at the gateway**
  (stadeum plans/experiments.md, "A budget on a job"; `src/jobs.ts`,
  `src/mothership.ts`). `JobRecord.budgetUsd` is a person's yes to the
  spending: set by `PUT /jobs/:id/budget { usd | null }` (the deployment key,
  an admin, or a member who launched a run under the job), or by
  `job/start { budgetUsd }` — the orchestrator's reply `start.budgetUsd` —
  carrying the figure the person gave in the conversation. Nothing a job's
  own agent holds can raise it. **What spends it:** every run whose
  `budgetJob` is the job (`RunOptions.budgetJob`, `ctx.budgetJob`; it
  defaults to the run's `job`). That is the job's own runs, their children,
  their checks (the verify pass hands the source run's budget job to each
  check), and a trial's samples a run of the job asked for:
  `knowledge/trial` / `knowledge/test` pass `ctx.budgetJob`, and each sample
  runs as a job of its own (`trial-…`) still spending the asker's. `run.start`
  records `budgetJob` when it is not the run's job, so a resume keeps it.
  **The SPEND** is strut's estimate: the runner writes each top-level run's
  `totals.cost` on the budget job's ledger when it settles
  (`JobRecord.spent`, by run id, `recordJobRunCost`; a resume overwrites
  its entry), so a sample's cost outlives the sample's own record, which
  goes once it is judged. A child's is already in the parent that waited on
  it. A step that fails after calling a model counts too: it marks its
  error with what it spent (`withUsage`; the `agent` step does), and the
  runner puts that on the `step.error`, with what any retried attempt
  spent, or on its `onError` fallback's end (`tallyUsage` counts both).
  `jobSpentUsd` sums the ledger. Two keepers. **Strut** starts nothing more
  under a job that has spent it: the runner refuses a new run that would
  spend it (`job_budget_spent: …`, before `run.start`, so it is not one of
  the job's runs; a resume and a verify check go on), and the launcher
  refuses `job/start` / `job/continue` at once (a launch naming a budget
  writes it first, so a raised one lets the job go on). **The gateway**
  refuses what is in flight: the Mothership puts a link of the job's own
  (`jobLinkId`, the same run id for every run that spends the job's budget,
  capped at the budget, living as long as the delegation) between the
  delegation and each such run's link, which is capped at no more than what
  the ledger says is left — so the cap holds even after the gateway's
  counter for the job expired. A grant made in such a run (a pod's model
  key) sits under the same link (`forPrincipal(p, budgetJob)`). Its 402
  reads `job_budget_spent:` (`explainJobSpent`). A job turn that ended for
  want of budget wakes no model turn: its end is a fixed line, the wake's
  outcome `capped` (src/wake.ts `budgetSpent`), and the host shows it as it
  is. `GET /jobs[/:id]` carry `spentUsd` and `budget: { usd, spentUsd,
  leftUsd }`; the web's job view shows "budget $64 of $100" with a button
  to set it. Not yet: a job started FROM a budgeted job's run with
  `job/start` is not held to the parent's budget (no job's agent holds
  `job/start` today); a pod's calls through a grant are counted by the
  gateway alone, never on the ledger; and with no gateway (no Mothership)
  only the between-runs refusal holds.

- **Live feeds — what a job and the graph are doing, for a reader that
  cannot be called** (`plans/live-feeds.md`; `src/live-feed.ts`,
  `src/graph-writes.ts`). A host hears a job on its `jobCallback`; an app's
  page can open no connection and has none. So every `job.update` is also
  KEPT (per job, the newest state of each thing, in memory: at most 1 000
  jobs' feeds, one untouched for an hour let go, and a closed strut's at
  once, `src/folder-maps.ts`) and read with a
  cursor that may WAIT — `job/updates` / `GET /jobs/:id/updates`, kit
  `useJobUpdates` — and every graph write a run makes through strut's
  writers is HEARD: `bindGraph` wraps the run's `services.graph` writers,
  the run's job gets `job.update { kind: "graph" }` (cumulative, a second
  after the last write and at the run's end — which is what makes Hive's
  canvas re-read the cards a brainstorm just wrote, not when the job ends),
  and the deployment's `graphChanges` feed keeps ids, types and time for
  `graph/changes` / `GET /graph/changes` / kit `useGraphChanges`, whoever
  wrote. An agent's token counts are in the feed ALONE: `kind: "usage"`,
  `id` `<runId>:<step path>`, `detail` the step's cumulative `TokenUsage`,
  after each model call and compaction (src/steps/core/agent.ts), which
  Jamie's job card sums live; `notifyJob` never posts one to a
  `jobCallback` or a room (`FEED_ONLY_KINDS`, jobs.ts), since a host hearing
  one per call showed it as progress (the sphinx runner's DM line read
  "<job>: usage", 2026-12-17). A run says what it is doing with
  `job/status { title, items? }`
  (`kind: "status"`, one per run, the newest replacing the last): the line,
  and with `items` the turn's checklist (1–8 steps, each `todo`, `doing` or
  `done`, sent whole every time, in `detail.items`). The job and builder
  agents are granted it. On a turn of more than one step they set the steps
  out before any other tool: the step's own description says so ("call it
  FIRST"), because a sentence in their 10k-character prompts alone never
  made Sonnet 5.5 call it in three real runs (2026-11-23), and the
  description did in two of two. The description did not keep the list up
  to date on long turns: two Pod Setup turns on a real box (2026-11-23, 15
  and 26 minutes, about 60 calls each) sent it once at the start and never
  again, or never. So the agent step tells it, in the user's turn
  (`trackChecklist`, docs/agent-step.md): after the turn's message, to set
  the steps out first; and after 10 tool calls with no status call, the list
  the person sees, again at 20, 40, …. A reminder at the end of a tool's
  result (strut#862) was ignored: a tool's result is data to a model.
  A turn on a coding agent over ACP hears none of that, and Claude Code
  keeps `job_status` behind its tool search, so its description is never
  read either (a local job, 2026-12-09: 116 events, no status call). Such
  an agent keeps its own to-do list and sends it whole as ACP's `plan`
  session update, and acp/prompt says each one on the run's job as the
  run's line (`planUpdate`, src/steps/lib/job/status.ts):
  `pending`/`in_progress`/`completed` as `todo`/`doing`/`done`, the step in
  progress (else the next, else the last) as the line, and a plan longer
  than eight its eight entries from the one before the first not done; a
  plan the same as the last is not sent again (Claude's adapter sends each
  twice). Never a sub-agent's or a replayed one. On a job's turn acp/prompt
  also gets the list kept: Claude Code offers its task tools only to Claude
  4 models and older unless `CLAUDE_CODE_ENABLE_TODO_TOOLS` is set, so the
  `claude` preset starts with it (`JOB_ENV`), and the turn's message ends
  with `CHECKLIST_NOTE`, the `[checklist]` note strut's own agent hears
  first, since unasked Claude Code never looks for those tools behind its
  tool search (a real four-step turn, 2026-12-09: no list without the note,
  every step ticked with it). Claude Code keeps its list across a
  thread's turns, so a continued job's plan starts with the last turn's
  steps again: acp/prompt keeps each turn's plan texts in the session
  record (`plan`, `planTexts`) and the next turn's `planUpdate` marks
  those `earlier: true`, first and outside the eight (the last
  `EARLIER_MAX`, 20); a plan with no step of its own goes unmarked.
  strut/jamie's job card draws the list under the line, an earlier turn's
  steps folded into one "N earlier steps" row when every one of them is
  done (lib/trace.ts `foldEarlier`) and in the list when one was left
  undone. A build on a PEER
  (`builder` with `peer`, `strut/run-workflow`) runs its agent there, so its
  lines land in the peer's feed: the step reads each `job/status` call off
  the peer run's tail it already follows (a `job/status` step's or the
  agent's `tool:job_status`, its input checked as the step checks it) and
  says it again on THIS run's job as this run's line, `peer: <id>` on it
  (`statusUpdate`, src/steps/lib/job/status.ts). The card needs no change.
  Nothing is written to the run's log, and a reattach after a restart
  re-reads the tail from its start, the newest line replacing the rest. Only
  the line and checklist cross: a peer's shot, recording, hold or graph
  write is a notification in its own feed, not on the run's log, and its
  file lives there (docs/server.md "Peers"). Cursors are `<epoch>.<seq>`: a restart
  empties the feeds and the next read says `reset: true` — a feed is a
  notification, never the record. Not heard: raw Cypher, another process's
  writes.

- **A job's pull request fails its checks: one turn to fix it**
  (`plans/pr-checks.md`; `src/pr-checks.ts`, `job/pr-checks`). Hive's
  check-failure wake, in strut. A job's pull requests are its artifacts of
  `kind: "pull_request"`, and the run that reported one says on its
  `run.start` who ran it and which conversation its end woke. A pass reads
  the jobs used in the last 7 days. It reads each pull request as that
  person, through `git/pull-request-status` (the forge's step for its host,
  so a GitLab or Forgejo package's pull requests are watched too), and once
  every check has finished and one failed, it launches one
  turn of the job: the PR card's Fix, naming the conversation, so its end
  wakes it. That happens once per failure: none is sent when a turn told to
  fix it (strut's own, `JobRecord.prFixes`, or a person's Fix click, the same
  words) started after its failed checks finished, and a pull request gets
  at most `PR_FIXES_MAX` (3). A re-run or a pushed fix that fails again is a
  new failure (peel#614). The mark is taken before the launch and given back
  if the launch is refused. A job
  with a turn in flight is passed over until the next pass. Strut decides
  who and what. When to look is a caller's: `job/pr-checks`, which
  strut-github's schedule runs, takes no person and no text. A pull request
  a pass finds merged or closed is also kept as such on the job's artifact in
  the graph (`pr_state`), which is how the dream knows whether work landed;
  one opened again, or another delivered under the same id, has none.

- **A step says "look again later": one turn once it settles**
  (`plans/job-follow-ups.md`; `src/follow-ups.ts`,
  `ctx.services.jobs.followUp`). For work that goes on after a step
  returns — a pod's bake takes ten minutes — so the job's agent ends its
  turn instead of sleeping in a shell, and the person can talk to the job
  meanwhile. A step in a job's turn names a look (a step and its input), an
  interval and a limit; strut keeps it on the job's record, runs the look
  as the person of the run that asked until its output says `settled:
  true`, and sends the job one turn carrying the answer (or saying it timed
  out), naming that run's conversation with `wake: true`, as the CI wake
  does. A turn that is due while a run of the job is in flight waits on
  the record until the job is free. A package never names the person: it
  names nothing but the look, and only with its own steps. The look is
  driven by strut's own timer, armed only while one is pending, so it
  needs no schedule, and only a step that asks gets a turn (nothing on
  Hive's swarms does).

- **Jobs sidebar — the operator's view of a job** (`plans/jobs-sidebar.md`;
  `src/job-threads.ts`, `web/src/components/JobTimeline.tsx`). The first-class
  item in a job is a THREAD, not a run: `GET /jobs/:id` folds every agent
  execution in the job's runs' logs — a `step.end` carrying `messages`, or an
  attempt of the core `agent` step — into threads by session id (a cold agent
  is a thread of one), each turn pointing at its run and step path with its
  usage, cost, context, tool calls, transcript link and the artifacts the run
  declared, and under it what it spawned (a sub-agent by path, a child run by
  `parentRunId`, a `strut/run-workflow` peer run). Nothing in it names a
  workflow or a step id, so the seed can rename `work` and the view holds. An
  agent strut did not run (the pod's goose) is a tool call until its step
  marks its output with `withMessages`; then it is a row like any sub-agent.
  The UI: the sidebar's history panel — ONE slot below Workflows, **Runs |
  Jobs** in its title row, the two lists sliding between them, the mode
  remembered in localStorage (`historyMode`), both scoped to the selected
  workflow (`GET /jobs?q=&workflow=`) — the timeline in the canvas area when
  a job is selected (the workflow stays selected underneath as that filter,
  so the list you clicked in never reshuffles; `timelineOpen` = a job and no
  run, and the topbar is the job's then; a run opened from it keeps the job
  for the breadcrumb, `?job=` deep-links), a read-only thread view in the
  flyout (the chat's renderer, lifted into `Transcript.tsx` /
  `transcript.ts`), and a job chip on a run's row. No send box: a host
  launches turns.

- **Proposals — a tool call a person approves before it runs**
  (`plans/proposals.md`; `src/proposals.ts`, the `agent` step's `approve:`).
  Jamie's `propose_*` tools, generalized: there are no proposal TYPES. An
  `agent` step names registry steps in `approve:` beside `agentTools`
  (globs as there; `params.approve` on the `job` and `orchestrator` seeds,
  filled by the host's delta — `createStrut({ orchestrator: { approve } })`,
  `STRUT_HOST_CONFIG`'s `approve`). A gated tool keeps its name and schema
  (plus `rationale`), but a call does not run the step: the gate parses the
  input with the step's own schema (a bad one is refused to the model as a
  direct call would be), writes the record to `<dataDir>/proposals/<id>.json`,
  journals the call at `<agent path>#<call>` (a resumed turn gets the same
  proposal), tells the job's host (`job.update { kind: "proposal" }`) and
  returns `{ proposal, status: "pending", url }` — the turn goes on (no
  `withStop`; ending the turn stays the automation steps' and Peel's device
  requests' way, for a decision awaited inside the turn). The same step is
  an immediate write in a janitor automation and a proposal in a chat; the
  WORKFLOW decides, never the model. The same agent's `meta/run-step`
  refuses a gated type (`ctx.gated`, docs/agent-step.md), so the gate is
  not run around in one call. A person decides at `POST
  /proposals/:id/decide { action: accept | reject, input?, reason? }` —
  hive's card, strut's own run overview and job timeline, a host's route —
  and on accept strut runs the step then and there with the recorded input
  (the person's edits merged one level and re-parsed by the step's schema;
  400 and still pending when they do not fit) under a minimal context
  (`releaseWith`'s: the bag with `secrets` bound to the proposing run's
  principal, the registry, the job, the decider as `ctx.actor`, the run's
  MCP servers best effort), recording `result: { output | error }`; reject
  records the reason and runs nothing. A decided proposal is final (409 with
  the record — a double click does nothing twice); a `failed` apply may be
  accepted again. The apply is never a model turn: the proposing SESSION is
  told on its next turn, in code — one `[proposal-result] <id>
  applied|rejected|failed · <step> "<title>"` line per decision before the
  prompt, an applied one followed by what the apply returned (PROPOSALS,
  below), stamped `reportedAt` when the turn commits, on strut's own agent
  and on one over ACP alike — and the CONVERSATION
  it was made in (`threadOf`: a job's card, the conversation that started
  the job) is woken with that line where its host asked for wakes (the wake,
  above; for a job's card the line ends `· job <id>` with no output, which
  the job hears when it is continued, and the agent step
  does not repeat a line its prompt already carries). `run.end` carries `proposals:
  [{ id, step, title, status, url, rationale? }]` beside `artifacts`, from
  the records (`GET …/runs/:runId/proposals` is the same list; `GET
  /proposals?job=&session=&runId=&status=`, `GET /proposals/:id` the
  records — a person token (`peer:person`) lists only the proposals of its
  own threads (`by.conversation`, else `by.session`, is `<actor>` or
  `<actor>/…`: a proposal shows where it was made, so a Hive chat's is
  answered in Hive and never listed to the person's device; `propose`
  fills `by.conversation` from the run tree, `conversationOf`: a job's run
  belongs to the turn that started it, a child run to its root's, and a
  step `meta/run-step` runs is tracked under its caller and carries its
  job and person, so its card shows where the caller's would), decides only
  its own, and reads any by id, as it already reads every run's log and a
  job's files, plans/proposal-links.md; the plain `peer` none); the
  `proposal/list` + `proposal/get` steps are the agent's reads (and `proposal/result`, the rest of an applied output its `[proposal-result]` line cut, PROPOSALS below); a step's `describe` may name a WAITING proposal of the same step in the same thread that the new one REPLACES (`replaces`, found with the capability's `waiting(step, { runId, job? })`), and `propose` closes it — `rejected` by `strut`, "Replaced by a newer card", `replacedBy` on the record and its brief, reported at once — only while it is pending, of that step, in that thread (`replaceProposal`), so the thread is left with one card (`app/make-public` replaces a waiting card for the same app); `proposal/decide` is strut's own app's door (first-party only). **Only an
  ADMIN accepts some** (plans/member-rights.md): a step with `approver:
  "admin"` (`StepDef.approver`; `package/install`, `remote/buy-credit`; `package/commit` decides it per call, an admin's for a repository, the person's own for the team's package over their own link) is accepted only
  by full scope — the key, an admin's session, a host's server with the
  key; a member's session (Jamie's `proposal/decide`) or a person token
  gets `403 admin_required:` and may still reject (`acceptRefusal`). The
  app door stamps `AppRef.admin` when the connection holds full scope, and
  it rides on every run the page launches; a turn whose person is KNOWN not
  to be an admin is refused the proposal itself (`proposeCall` →
  `adminStanding`: `ctx.app.admin`, else createStrut's `personIsAdmin` over
  the root's `run.start` — `origin: peer`, an app turn, `startedBy`, a
  wake), since a proposal shows only where it was made and nobody there
  could accept it. The record and brief carry `approver`; a page's
  `proposal/get` adds `viewer: { admin }`, and Jamie's card says "An admin
  must approve this" in place of Accept. The host's
  card renders by `step` — `graph/create-node`'s input is what hive's
  `graphNodeCreate` card draws — and a generic one from the
  step's schema (`GET /steps/:type/schema`). V1 gates the graph and Concept
  writes (`graph/create-node`, `edit-node`, `create-triplet`,
  `create-batch-triplet`, `move-node`, `delete-edge`, `delete-node`; a
  Concept is a node of type `Concept`); hive-owned rows (initiatives,
  milestones, prompts) come later as lab `hive/*` steps with nothing new
  here. Not yet: MCP tools behind the gate (the apply would need the
  launch's credential), a step's `describe` hook for a card's preview,
  `approveWait` (a decision awaited inside the turn), expiry, grouping
  (`after`). **In the graph** each proposal is a `StrutProposal`
  (`projectProposalOnce`, graph/projector.ts): a projection of the record,
  written when the call is made, again when its run ends (`IN_RUN` the
  run) and at each decision and apply (`ACCESSED` to each node the apply
  wrote that the graph holds) — the title, step, rationale, who and what
  was decided, never the input or the result. The record stays what every
  list reads; the node is for what points at a proposal and for search
  (`graph-search { types: ["StrutProposal"] }` finds one by why it was
  made). `graph/project` backfills the proposals of the runs it projects.

## Files

What each file and folder in this area is, in the order of the tree.

### `src/system-workflows.ts`

SYSTEM WORKFLOWS: the built-in automations strut ships, one folder each under src/workflows/system/<name>/ (`workflow.yaml` + `automation.json`), installed at boot as category `system` at version `s-<content hash>` (a seed always matches git) with the automation OFF, but for the ones on by default (`installSystemWorkflows(ws, { on, store })`: the `dream`, where createStrut seeded `Organization`). WHO SET IT (`Automation.setBy`): `strut` on one it installed, whose on or off and rhythm follow what this server and this release have by default at every boot; `person` from the first change through the automations' doors (scheduler.ts), and on one they deleted (made again, off): never touched after that. One from before `setBy` (2026-12-23) is decided once, where it is on by default: it is strut's only if it is off, alone, of a rhythm strut shipped (`formerTriggers` in automation.json), with the shipped name and input, no callback, and none of its runs on record (a run keeps its summary when its log is evicted). What leaves no trace, and so reads as untouched: one switched on and off again before it fired, or deleted and made again by the next boot. A folder with no `automation.json` is a workflow something else runs (`concept-check`): installed the same, with none. `SYSTEM_WRITER` (`janitor`): who a write from inside one is recorded as

### `src/jobs.ts`

`moveJobs` gives jobs other ids (an app's, when the app gets another name: docs/apps.md `src/apps/moves.ts`), with the repositories checked out in them (their cache is told where each is now), leaving one that has to stay (`jobsStay`: a run is in it, it holds something, or its git cache is in its own folder). `jobFilePath` is the real path of a file in a job's directory, refused when a link leads out of it (docs/security.md "Links"); the file route, `job/read`, `job/file` and the uploads go through it. The job directory (plans/jobs.md): `<dataDir>/jobs/<encoded id>/` + its record beside it (usedAt, the repos checked out into it), held by one run at a time (`job_busy:`; a child run launched by `meta/run-workflow` shares it — its controller descends from the holder's; `reholdJob` takes it again for a run a durable resume replays past `job/dir` or a kept `git/checkout` — their `onReplay` — and waits while another run holds it, told at once when it goes), the idle sweep (holds released, repositories removed, files kept; it reads only the jobs in `jobs/.sweep/`; never removes the record of a job whose files are in the bucket), the ARCHIVE of an idle job's files ("A job's files in the archive" above: `useJobArchive`, `archiveIdleJobs`, `openJobFiles`, `jobFileExists`, `jobs/.local/`, `jobs/.archived/`; the tar transport is `src/job-archive.ts`), the two INDEXES beside the records (`jobs/.used/` by `usedAt`, `jobsByUse`; `jobs/.sweep/`, `needsSweep`; kept by `updateJobRecord`, filled for older records by one pass, `jobsIndexed`, stamped in `jobs/.indexed`), HOLDS (plans/jobs.md §6: `ctx.services.jobs.hold/release/holds` — what a tool claimed that outlives the run, a pod, recorded with the registry step that lets it go; `releaseWith` runs it under a minimal context from the sweep and from `DELETE /jobs/:id` → `deleteJob`), `withLock` (the in-process keyed mutex the git steps share), the file listing/path guard the `/jobs/:id/files` routes use, `JOB_WORKFLOWS` + `turnOf` (the job-shaped workflows a job's turns may run — `job`, `builder` — and the job's newest such run: what `job/continue` launches and `GET /jobs/:id` reports as `workflow`), `CARRIED_INPUTS` (what a job's next turn that strut launches takes from its newest turn's `run.start` input when the launch names none: `kind`, `peer`, and the coding agent it runs on over ACP with that agent's `mode` and `model`, and the `cwd` it works in; `job/continue` through the launcher, `launchJobTurn` for follow-ups and PR fixes, and `run/launch` with a `job` on a job-shaped workflow, which is how a card in Jamie sends the job its next turn (Go on, Fix, a captcha's answer, a stored secret), all through createStrut's `carryJobInputs`; a card that carried none put a job on a coding agent back on strut's own agent and its model key), the FOLLOW-UPS a step asked for (`JobRecord.followUps`, `editFollowUps`, marked in `jobs/.follow-ups/` and read back by `jobsFollowingUp`; src/follow-ups.ts runs them), and LIVE UPDATES (plans/live-artifacts.md: `setJobCallback` keeps a launch's `jobCallback` in `jobs/.callbacks/`, never in the record; `notifyJob` / `ctx.services.jobs.notify` POST `job.update` there, ordered per job and coalesced per thing; holds and the verify pass announce themselves, a hold's update naming the job's turn in flight through the `runOf` seam; the jobs a run starts through `job/start` / `job/continue` INHERIT the launching run's `jobCallback` — kept beside its log by `RunStore.setRunJobCallback`, so a jobless orchestrator turn carries one for the jobs it starts, CALLBACKS.md §5); every update is also KEPT, callback or not, in a per-job feed (`readJobUpdates`, src/live-feed.ts, 200 things a job, in memory) that `ctx.services.jobs.updates`, the `job/updates` step and `GET /jobs/:id/updates` read — how an app's page, which cannot be called, follows its jobs (plans/live-feeds.md §1). And `prFixes` with `editPrFixes`: the one automatic fix per pull request (plans/pr-checks.md, src/pr-checks.ts), changed under the record's lock without stamping `usedAt`

### `src/job-archive.ts`

The transport for a job's files ("A job's files in the archive" above): `uploadFolder` (the names at the top of a folder, `./`-prefixed, through the system `tar` streamed by `startLocal`, gzipped and counted on the way, the object's size checked) and `downloadFolder` (the object through gunzip into `tar -x` in the folder, its tar size checked against the record's; `tar` exits at the archive's end marker, so what follows it is counted and dropped, and only its exit code and that size judge the read: a pipe it closed first failed restores under load). Nothing is written beside the folder.

### `src/live-feed.ts`

`LiveFeed` (plans/live-feeds.md): the newest state of each thing, in the order things last changed, for a reader that asks "what changed since my cursor?" — `<epoch>.<seq>` cursors (another process's, or one past what the feed dropped, reads everything with `reset: true`; `"now"` is the feed's position), `wait` held on a promise (≤ 55 s) and answered a second after the first new thing (`FEED_GATHER_MS`), so a reader asking again on each answer makes at most a call a second. In memory: a feed is a notification, never the record. `evictable` picks what goes first when it is full, `remove` takes things out with no change, `readNow` answers in the same tick. Used by a job's updates (jobs.ts), the graph change feed (graph-writes.ts) and channels

### `src/proposal-feed.ts`

the PROPOSAL FEED (plans/live-feeds.md, "Proposal feed"): a LiveFeed of proposal EVENTS — `created`, `decided`, `applied`, `failed`, the event read off the record's status — one per change, never folded, 1 000 kept, the envelope only (id, status, kind, title + summary cut at 200, actor, time; never the input). createStrut makes ONE and pushes every record the proposals' `changed` hook is told of, beside the `StrutProposal` projection, so proposals.ts knows nothing of it; read by `GET /proposals/changes` and `proposal/changes` (`ctx.services.proposalChanges`), scoped by `visibleTo` like the list (a host key's name travels with its scope as `host`, so it reads its own conversations' events)

### `src/proposals.ts`

PROPOSALS (plans/proposals.md): a tool call a person approves before it runs. A step's `describe(cfg, ctx)` (§7, built 2026-10-29) runs at proposal time, best effort, and its `title` / `summary` go on the record for the card (`package/install` reads the package's page off the index). Every step a person approves gives one: without it the title is the description's first sentence, which is written for the model (`strut/run-workflow` had none until 2026-12-17, so Jamie's card read as its tool doc). The CARD is minimal by default (2026-12-11, src/proposal-card.ts): the title is the headline ("Commit 15 changes to stakwork/strut-canvas → main"), the summary one short line under it (a commit's message title), a `danger` field only what goes wrong or is lost (the yes fails; something deleted or overwritten), never a normal value; every other field is a detail a host folds under Details, each name said once (a package's items without its prefix, `itemNames`); its `input`, when it gives one that the step's schema parses, is the input KEPT on the record — the one asked with a default read now filled in (`app/make-public` pins the app's version live when asked), so the yes applies what the card showed. A step's `answerGated(cfg, ctx)` (plans/concept-evals.md item e) runs before a gated call is proposed: an answer it gives stands in for the proposal (the model reads it, no record is written) — for a call there is nothing for a person to decide on here (`knowledge/edit-page` on a page whose text comes from git answers with its own checkout proposal, or skipped, whatever the dream's review says); undefined proposes as usual. The `agent` step's `approve:` list (beside `agentTools`) gates registry steps: a call to one records a proposal — `<dataDir>/proposals/<id>.json`, moved to `proposals/archive/` once decided (rejected, applied, failed): the step type, the input the step's schema parsed, the model's `rationale` (added to the gated tool's schema), who proposed it (run, path, job, session, actor, principal; `test` when a check's run did, whose accept then names no job on what it publishes) — journaled at `<agent path>#<call>` so a resumed turn finds it, and returns `{ proposal, status: pending }` to the model, which goes on. `decideProposal` is the person's door (`POST /proposals/:id/decide { action: accept | reject, input?, reason? }`; a person decides what `decides` allows — their own ask's card, and, as an admin through strut's own page, any card only an admin accepts): accept APPLIES the step in code — the recorded input with the person's edits merged and re-parsed by the step's schema (a bad merge is 400, still pending), under a minimal context (`releaseWith`'s shape: the bag with secrets bound to the proposer's principal, the registry, the job, the decider as `ctx.actor`, the run's MCP servers best effort), the result or the error on the record; reject records the reason; a decided one answers 409 with the record, a `failed` apply may be accepted again. Every list (`listProposals`: `GET /proposals`, a run's, `run.end`, a conversation's turns, the session's `[proposal-result]` lines, `waiting`, `after`) filters an IN-MEMORY INDEX — each record less its payloads (its step, status, `by` whole), loaded once per process by one pass over both folders and kept current by every write — so only what it returns is read, each decided one from `archive/` first: a server holds 100k+ proposals after months, and failed ones pile up in the archive. What a request may see (`visibleTo`: a person token its own threads, by id any; a host key, `viewer.host`, its own conversations' (`host/<name>/…`), by id too; on strut's own page an admin's `pageSees` too, `viewer.admin`), a step type (`step`) and a thread (`thread`: `by.conversation`, else `by.session`) are decided on the index, before `limit`. So `waiting(step, run)` reads that step's pending proposals in that thread (else that job), and `StepDef.after` NAMES the step it waits on (`{ step, when(cfg, input) }`: `meta/set-automation` waits for a `meta/publish-workflow` of its workflow), so an accept reads only that step's not-yet-applied proposals. `limit` has no default inside (a run's, a job's, a thread's list is narrow by its filter); the open doors pass one: `GET /proposals` the newest 200 (`PROPOSAL_LIST_DEFAULT`) when it names none, `proposal/list` its own. proposals-index.test.ts counts the files each of these reads (`src/test-util/count-reads.ts`, which any test can use to hold a read to what it returns). `run.end` carries `proposals: [brief]` from the records, `GET …/runs/:runId/proposals` the same; a job run's host gets `job.update { kind: "proposal", state }` at each change; `ctx.services.proposals` is the record's writer and reads (the `proposal/list` + `proposal/get` steps). The proposing SESSION is told on its next turn, in code: `[proposal-result]` lines before the prompt, stamped `reportedAt` once the turn commits, a line the prompt already carries left out. A FINAL decision (rejected, applied, failed — never `accepted`) also tells `DecideDeps.decided`, which createStrut hands to the wake: the conversation the card was made in (`threadOf`: `by.conversation`, else `by.session`) gets one turn, its end `proposalEnd`'s — the decision's `[proposal-result]` line, `· job <id>` in place of the output when a job made it (the job hears the output on its next turn) — so the assistant goes on without the person saying it was decided (src/wake.ts; what it does then is the `Orchestrator` page's). No proposal types: the step is the contract `requireApproval(type, input, ctx)`: a step that reaches past this strut (`strut/run-workflow`) runs only as an accepted proposal (`ctx.proposal`) whenever a host delta's `approve:` names it; no host gate, no change, and one call is let through: the person's assistant asking their own on a linked server (docs/server.md, "strut/run-workflow"). As a step of a workflow run — a scheduled one, the builder's `remote` branch (`job/start { peer }`, `meta/run-workflow` with `input.peer`) — it ASKS: `proposeCall` records the call (journaled at `<path>#propose`, so a resume finds it) and the run parks on `proposal:<id>` (createStrut's `proposal` park source, docs/engine.md "Parked runs"). The person's yes applies the step there and then, as for any proposal; the run wakes and the step returns the apply's output, with the graph nodes it touched; a no fails the step (`rejected: … : <reason>`), as does a failed apply; a cancel of the waiting run rejects the proposal. Where the run could not wait — an agent's ungated tool call, `meta/run-step`, a free public run, a host's own proposals capability (no source) — the call is refused as before, saying why; a trial asks no one (`held:`). No standing yes lives here: a host that remembers "always allow" (Peel) decides the proposal. An applied proposal keeps the step's line on what it did (`StepDef.outcome(output)`, built 2026-12-07, cut to 500 characters) as `result.outcome`: Jamie's card shows it under the summary, and the `[proposal-result]` line ends with it (`proposalResultLines`), so the session knows too — `package/commit` names the pull request still to merge, which before was silent (the card said only "Applied"). After it comes what the apply returned (`result.output`: a string as it is, else JSON), for the proposing session and never the card, between `<<<proposal output` / `>>>` markers it cannot close (`>>>` and `<<<` inside it are spaced out), up to `PROPOSAL_OUTPUT_MAX` (20,000 characters); past that the entry names the read for the rest, `proposal/result { id, from }` through `meta/run-step`, a read (`effect: read`, so a conversation's turn runs it too) answering `{ id, status, text, from, total, next? }` a page of 20,000 at a time, to the proposer only (the run's job, actor or principal; on a strut with no people, anyone). Why (2026-12-16): a job's `strut/run-workflow` to a peer was applied, but its line said only "applied" (that step has no `outcome`), so the job proposed the same check again. In-process steps only: a sandboxed custom step's is not called.

### `src/job-index.ts`

the job INDEX (plans/job-index.md), the read side of jobs.ts: createJobIndex({ dataDir, store, sessions, sealed }) → list (every job newest-used first, read one record at a time from `jobs/.used/` through `jobsByUse` and stopped at `limit` (with `count` it reads on, for `JOB_COUNT_BUDGET_MS` at most, to answer how many match as `total`), each with `workflow` — the newest turn's, `turnOf` — when it has one, and `repos`, its working copies as `host/owner/name` read off each one's cache path (`reposOf`), `q` through src/search.ts over the title + current deliverables, `workflow` keeps the jobs with a recorded run of it — the sidebar's filter; `actor` the jobs that actor launched a run of — the record's `actors`, `GET /jobs?mine=1`, the sidebar's user icon; `artifacts: true` adds each row's current deliverables, the fold `q` reads — job/recent's, never `GET /jobs`) / get (runs with status from the run store, threads from the record's `sessions` — the ids of the threads a turn committed under the job, each read on its own, never the server's every session — holds, files — a walk that never enters a checkout in `repos` — and the ARTIFACT FOLD: the successful top-level runs' `artifacts[]` newest first, the first of each id winning, resolved like …/runs/:runId/artifacts — so a turn that ran on a peer (the `builder`'s `remote` branch) folds the peer's deliverables tagged, never `not found`; a sealed workflow's run shows its status and nothing more) / runs (the record's run lines alone, newest first, no status: what the claims layer reads — a job's active turn, whether a run is one of its — so a ledger read or an answer to a check never builds the whole view) / read (one file: text head+tail-capped, an image as bytes for withMedia). THREADS ON THE RECORD: what commits turns — the sessions capability an agent step commits through, and a conversation's fork — gets the session store wrapped in `recordingJobSessions` (jobs.ts; `strut.sessionStore` stays the store itself), so a turn committed with a `job` adds its thread to that job's record (`noteJobSessions`, under the record's lock; not a use, `usedAt` stays; no record, nothing written). Records from before the field are filled in by ONE pass over the session store the first time a job is read on a server (`sessionsIndexed`, the old rule: a turn line's `job`, or named `<job>` / `<job>/…`), marked done in `jobs/.sessions-indexed`; a pass that fails is logged and not retried until a restart. Why: `get` used to list every session on the server — each one's `turns.jsonl`, one after another — for every job read, and the claims layer reads jobs on every ledger read and every answer: 2,499 sessions on swarm38 made an Accept take 18 s on 2026-11-19, past Hive's 15 s. createStrut builds it into `ctx.services.jobs` beside the record's writes; `GET /jobs[/:id]` and the job/* steps are thin over it; the projector builds `StrutJob` from `get`

### `src/job-case.ts`

a PAST JOB AS A CASE to test pages on (docs/knowledge.md "A PAST JOB IS A CASE too"): `caseFromJob` — its first turn's workflow and input, `cut` (when it was asked), `pages` (the Concepts that turn used, which later trial runs add to) and `read` (the ones its own steps handed it or opened, but for any the job wrote, which a replay reads as they are now) — and what holds a run to the cut where the graph does not: `pastCut`, `jobsAsOf` (only jobs made before it, and the run's own), `conversationsAsOf`, `asOf` (Recent Work's dated items) and `conceptFilesAsOf` (a page the graph holds and the cut hides is not answered from the file strut ships). `bindTrial` (src/runner.ts) puts them on the run's services, with `runsAsOf` (src/runs.ts, docs/engine.md) for the run reads a refusal for `peer`, and `doorsAsOf`: every door a run writes or publishes by, with its reads alone (docs/knowledge.md "IT WRITES AND PUBLISHES NOTHING"). Tests: `src/job-case.test.ts`, `src/graph/trials.test.ts`

### `src/job-subject.ts`

what a JOB check reads (plans/job-claims.md §3) — PURE: buildJobSubject(view, { runId, dir, output? }) → `JobCheckSubject`, the job's STATE from the index's view (dir, repos, the artifact fold, holds, `urls`, the turn's output, the latest reply) as the check step's run input, so a check's config says `url: "{{ input.urls.pod }}/settings"` or `cwd: "{{ input.dir }}"`. The verify pass builds it once per pass (`jobInputOf`) for every check on a job subject — in place of the step subject's log-derived input

### `src/job-threads.ts`

the job's THREADS (plans/jobs-sidebar.md §1): foldJobThreads — every agent execution in a job's runs' logs (a `step.end` carrying `messages`, or an attempt of the core `agent` step) grouped by session into threads, each turn with its run, usage, cost, the thread's context after it (from the session's turn line), tool-call count, transcript link (`?full=1` for a session turn), the run's declared artifacts (on its last top-level turn), and under it what it SPAWNED: a sub-agent by path, a child run by `parentRunId` (hung on the tool call whose output names its run id), a `strut/run-workflow` peer run (one whose output names its session there joins that thread, `@<peer>/<session>`, so a build on a peer is one thread); a step the gate skipped is no turn; a run with no agent is one turn of `stepType: "run"`. Pure; `GET /jobs/:id` serves it as `threads` (`?threads=0` / `?nodes=1` / `?limit=`), the web's Jobs sidebar renders it

### `src/run-concepts.ts`

the CONCEPTS a run read, off its log: runConcepts — every `step.end`'s `nodes` (`withAccessedNodes`) that is a `Concept`, in the order first read, each with how (`conceptUse`: `proposed` for an edit, `opened`, `neighbors`, `injected` for a page a step is handed — `context/concept`, `context/memory`, `context/pages` — and `searched`; the write and search words are the kit's `accessOf` / `isSearch`) and when it was first read (one only handed, when it was handed), and for a read the PLAN STEP under way then (`step`: the words of the `job/status` call before it in the log — its `items`' step `doing`, else the first `todo`, else the last, `stepUnderWay`; absent for one read before any plan), so a page draws each Concept under the step that read it; a search hit alone is left out, being shown, not read. Folded where strut already holds the log: each conversation turn (`conversation/get`'s `concepts`, src/conversations.ts `readTurn`) and each run of a job's view (`runs[].concepts`, src/job-index.ts: off the logs `threadsOf` folds, or with `job/get { concepts: true }` alone, `logsOf`, the newest `limit` runs, a settled run's kept — up to 2 000 — so a page polling a job reads again only the log of a run still going), so a page names what a chat read without reading a log. Pure. The same read gives a settled job run its DETAILS (`runs[].details`, `foldRunLog`): `turnDetails` (src/run-details.ts) — its time, model and effort, tokens, cost, calls per tool, and the steps that failed (`errors`, a `step.error` each) and retried (`retries`, a `step.retry` each), left out at zero, what a conversation turn's details line shows — since a job runs detached and none of it is on the turn that started it.

### `src/turn-doing.ts`

what a conversation turn is DOING while it runs, off its log: turnDoing — its newest tool call (a `step.start` of `tool:<name>`, src/agent-tools.ts `wrapToolsWithEmit`) in a person's words (`toolWords`: `web_search` "Searching the web", `web_fetch` "Reading a web page", `strut_run_workflow` "Running <the workflow's name as words>" — `Deploy preview` for `deploy-preview` — or "Asking @<peer>" for another server's assistant, `job_start` "Starting a job: <title>", the other `job_*` tools, the store's search, a page proposed), or the reply as it begins ("Writing the reply": the empty `reply.delta` the agent step writes as each answer's text begins, docs/agent-step.md), with when it started (`at`); newest wins. A tool with no words gives no line, so the one before stands: a page read is already the turn's `concepts`, and an internal name never reaches a person. `conversation/get` serves it as a turn's `doing` while the turn runs (src/conversations.ts `readTurn`), never once it ended; Jamie's working card weighs it with the page read and the job started (lib/trace.ts `workingLine`, docs/apps.md). Pure.

### `src/job-seed.ts`

the ONE workflow strut ships, `job` (plans/jobs.md §5): seedJobWorkflow — createStrut publishes src/workflows/job.yaml at boot by content hash (`publishWorkflowByContent`, `source: "seed"`; a seed always matches git: a new text publishes + activates the next version, a text seen before — a delta taken back out, a template reverted — is made active again, and a workspace edit lasts until the next boot), with the HOST's delta applied first — `createStrut({ job: { tools, system } })`, the twin of `chatSystem`: grants appended to `params.tools` (the lab's `pod/*`; one the template already grants is not listed twice), a section appended to `params.system` after strut's (what the deployment adds — which workspace, which peers); the merged text is the hash. Exactly one seeder per name. `job: false` seeds nothing. The INSTALLED PACKAGES add to the same delta (plans/followed-repos.md §3): `packageJobGrants({ workspace, cache, graph }, strutGrant)` reads each installed package's resolved `job:` from the package cache by the digest installed (`listInstalledPackages`, then `PackageCache.get`; nothing prunes the cache) — its own steps and strut's it names, each of strut's held again to `strutGrant` (createStrut passes `strutGrantProblem` over the registry in force, so a package installed before a strut that changed the step grants it no more, with a warning) — the types after the host's in `params.tools`, the `approve` ones in `params.approve` too (`withJobGrants`), deduplicated and sorted so the text, and so the version, does not depend on install order; no stamp on the versions. A package grants while something of it is still its own here (a workflow, step or app whose active version it wrote): an edited step stays granted, but an uninstall or a subscription's take-out that keeps a fork leaves only forks and the helpers they import, which grant nothing. A package the cache lacks or cannot read grants nothing, with a warning. createStrut seeds `job` at boot as before (`seedJob`), and again after every package write, inside the `oneAtATime` every install, update, uninstall, subscription sync and repo Open/Pull/Commit goes through, so re-seeds are serialized; a re-seed whose package grants equal the last one's publishes nothing, so a workspace edit of `job` lasts until what packages grant changes, or the next boot. The seed at boot runs before the boot's subscription sync: the re-seed after that sync is what grants a newly followed package. Only `job`: `orchestrator` and `builder` take no package grants. A grant only adds: two packages naming one of strut's steps grant it once, an uninstall of one keeps the other's, and it asks first when any grant says so. A package's `approve` gates the agent's tool call through `params.approve` only; createStrut's `hostApprove` (proposals' `hostGates`, read by `requireApproval`, which only `strut/run-workflow` calls) stays the host's: it gates a step whatever the route, and a package says how its own grant is used, not how strut's step runs elsewhere (and `strut/run-workflow` declares no `effect`, so no package grants it)

### `src/orchestrator-seed.ts`

another workflow strut ships, `orchestrator`: seeded exactly as `job` (templateWithDelta from job-seed.ts; among its tools `meta/get-run`: a run read as a tree inside the turn, here or with `peer` on another server — src/peer-reads.ts — so "how did that run go?" starts no job; and, since 2026-12-13, **a step by name, in the turn** (plans/admin-asks-assistant.md): `meta/search-steps`, `meta/get-step` and `meta/run-step`, so what this server keeps is read inside the turn by the step a Concept page names for it (a package's own records: the work by people on a box where a package keeps it, docs/tasks.md), and a package brings no tool to this list. In a turn `meta/run-step` runs only a step that reads, proposes one that declares `approver`, and refuses the rest as a job's (docs/builder.md, run-step); never `meta/*`, the authoring surface), with the same host delta — `createStrut({ orchestrator: { tools, system } })` (Peel adds sphinx/*, calendar/*, its automation steps; the lab adds its graph reads, gated writes and its lookups, `explore` + `logs`). `orchestrator: false` seeds nothing. `personalOrchestratorSystem(person)` is the section a PERSON's own strut (a laptop, the desktop app) appends (plans/chained-orchestrators.md §1): its peers are the person's orgs, a turn decides where a request belongs (this machine, or which org), hands an org's to that org's `orchestrator` through `strut/run-workflow { …, input: { prompt, session: "<person>/<org>" }, room: true }` and relays the reply word for word

THE ORCHESTRATOR'S RULES are the `Orchestrator` page (src/concepts/Orchestrator.md), read in full every turn, and the pages under it, which the `rules` step lists after them by name + description only: a rule not every turn needs (secrets, work for people, the public view, app grants, installing packages, peers and lookups, asking) is a page under it whose description says when to open it ("Open when …"), and the turn opens it with graph/graph-get. A check on how the assistant replies stays on `Orchestrator` (docs/knowledge.md). A change to these pages is measured locally with `scripts/orchestrator-eval/` (no node_modules): `run.mjs --repo <checkout> --label <x>` plays each case in `cases.mjs` as one turn through the `claude` CLI on the person's own login, with the system prompt the workflow builds from that checkout's pages and the tools stubbed (`stub-mcp.mjs`, graph_graph_get serving the checkout's pages), and `run.mjs --compare a.json b.json` tabulates pass rate, pages opened, latency, input tokens and tool calls. It is Claude Code's harness, not a live server: compare two runs of it, never its numbers with a server's.

### `src/wake.ts`

ONE WAKE (plans/jamie-app.md §1): a job turn (`JOB_WORKFLOWS`) that ends naming a conversation here — job/start's `startedBy.session`, or a host launch's `conversation` (`POST …/run { conversation }`, full scope) — or a host's `POST /conversations/wake { session, source, end }` (a job on ANOTHER strut, its run.end from that strut's room) — or a person's final decision on a card made in the conversation, by its turn or a job it started (`proposalEnd`, src/proposals.ts; the same opt-in, the person's latest turn's `wakeAsked`) — runs ONE more turn of the conversation's workflow on its session: `input: { prompt, session, context, agent?, model? }`, the prompt the workflow's own `params.wake` filled by `wakePrompt` (an `{each}…{/each}` section per job: its reply inline, capped at 6 000 chars, between markers it cannot close; its question; how to continue — job/continue, or the go-ahead to `@<source>`'s assistant; `{silent}` = `[silent]`), the context's `line` the time now in the person's latest turn's `timeZone`, then its `where` (`wakeContext`; a person's turn reads `line` alone, so a host keeps its medium there too), the coding agent that turn ran on over ACP (its `input.agent`: the conversation's thread is the agent's, and the agent step commits a line per ACP turn, so the anchor and the cap below read it as any turn) with the model it picked for it (`input.model`), that turn's `params.model`, the job run's actor and principal, the callbacks of the person's latest turn that has them. `jobEnded` → `launched | capped | none`, decided BEFORE the job's run.end goes out (it carries `wake`). A decided card is its `[proposal-result]` line alone in the prompt, after any job's section (`wakePrompt`; no template text: what to do on one is the `Orchestrator` page), and `{ proposal, runId, job? }` in the mark, the jobs first (`wakeMarkOf`; the conversation index's `delivered`, the dream and Jamie's wake line skip it: the card in the thread already says what was decided). Gates: once per job run (`seen`), once per card and outcome (`proposal/<id>/<status>`); queued while the session is held or a run launched on it is in flight, every waiting end ONE turn; `max` wake turns since the person's last (turn lines' `wake: true`; `WAKE_MAX`, 30: room for a plan's items at two wake turns each, plans/orchestrator-plans.md §3) → capped; the host did not ask (opt-in per launch: `POST …/run { wake: true }` on the person's turn that started the job — a job a wake turn started, the person's latest — or on the host's own launch of the job beside `conversation`; recorded as `run.start.wakeAsked`; the door is a host asking) → none; a relay (a turn of `origin` peer — a person token's) → none; a package app's own chat (`app/<app>/<viewer>/…`) is woken as that app, never with an admin's rights, when its page asked (`run/launch { wake: true }`, as the embedded Jamie does: docs/apps.md) — a page that draws a chat its own way may not follow a turn it did not launch; a workflow with no `params.wake` → none. Durable: `<dataDir>/wakes/<session>.json` before launch, cleared when the turn ends (a `session_busy:` failure requeues), `reconcile` at boot after the runs scan (`STRUT_AUTO_RESUME`). The wake turn's `run.start` and run.end carry `wake: { job, runId, peer?, also? }` (`WakeMark`, core.ts; `ctx.wake`, so the agent's turn line says `wake: true`); its run.end also carries `delivered`, what each job run it woke on (on this strut) delivered, since its own run holds none of the job's work — the conversation index's `deliveredBy` (`conversations.delivered`), so every host posts the job's files with the reply as the index shows them (plans/jamie-in-tribes.md §5.3); the 202 of a launch of a `params.wake` workflow on a session says `wake: true`. `createStrut({ orchestrator: { wake: false, wakeMax } })`, STRUT_HOST_CONFIG's `orchestrator`. Pure parts tested in wake.test.ts

### `src/peer-jobs.ts`

A JOB ANOTHER STRUT'S ASSISTANT STARTED for a conversation here, waited for (2026-12-31). The assistant here asks the person's assistant on a peer (`strut/run-workflow` of `orchestrator`); it answers "on it" and its job ends later, and that strut wakes nobody (its side is a relay, src/wake.ts). Before this the result never came back: `POST /conversations/wake` was there for a host to hand it in, and no host did (Peel's bridge does its own wake, for its DM alone). So the step reads which jobs the peer's turn started or continued off the events it tails anyway (`turnJobs`), and `jobs.followOnPeer` keeps them in `<dataDir>/peer-jobs.json` when the conversation asked for wakes (`Wakes.wants`: the same opt-in as a job here, so a host that wakes itself never gets two). Each is asked about (`GET /workflows/<w>/runs/<id>` on the peer, as the same person) at a tenth of its age, 2 s to a minute, across restarts and a server that is away; its end goes to `jobEnded` with `source`, and what it delivered (`tagArtifacts`: the files stay on the peer) rides on the wake's mark (`WakeOn.artifacts`), so the conversation shows it under the wake's reply. Let go after a week, or when strut there says the run is gone (its JSON 404; a proxy's is a server restarting). The answer the assistant reads carries a `note` that the result comes by itself, only when it will. Asked, not listened for on the peer's room: a laptop sleeps, and a GET that fails is asked again.

### `src/conversations.ts`

A conversation's EFFORT (`ConversationRecord.reasoning`): the `params.reasoning` its first turn launched with, when it is one of `CONVERSATION_EFFORTS` (low, medium, high, xhigh — never `none`, which Opus and Sonnet refuse, nor `minimal` / `provider-default`), recorded by `launched` and held while a guaranteed timed prompt cache is warm on the same model (a fork keeps `reasoning`, `cacheModel`, `cacheAt` and `cacheTtlMs` unchanged — never resetting the cache timer to `now`). Prompt-cache tracking is provider- and model-aware (`promptCachePolicy`, `src/aieo/cache.ts`, and `flowCacheTtl` / `flowCacheTtlMs`, `src/steps/core/agent.ts`): in `ended()`, strut reads the session's committed turn line (`SessionTurn.provider`, `.model`, `.cacheAt` ?? `.at`, `.count`, `.scripted`) and advances `cacheModel` / `cacheAt` ONLY when a non-ACP, non-scripted turn actually made a model call (failed/cancelled turns and `conversation/start` scripted turns never advance it; ACP turns clear cache fields and record no timer). `cacheTtlMs` is set ONLY when the resolved model has a guaranteed timed cache (Anthropic 1h or 5m from the workflow's `cacheTtl`, OpenAI GPT-5.6+ 30m default) and cleared when switching to a best-effort provider (Google Gemini 4, xAI, older OpenAI, OpenRouter, Maple, Numes, Token Factory), a no-cache model (`openrouter/anthropic/*`, custom/gateway providers), or an ACP agent. `ConversationEntry` / `ConversationListItem` expose `cacheModel`, `cacheMode` (`"timed" | "implicit"`), and `cacheExpiresAt` (`cacheAt + cacheTtlMs`, falling back to `updatedAt + cacheTtlMs` on legacy records without `cacheAt`, omitted when no guaranteed TTL applies). Server-side effort enforcement (`launched`, `isTimedCacheWarm`): createStrut resolves the launch's canonical model (including `"Default"` via workflow params / `STRUT_DEFAULT_MODEL` / `STRUT_LLM_MODEL`), and a person's turn may change effort on the first turn, when switching to a different canonical model than `cacheModel`, when that model's cache is not timed, or when `cacheExpiresAt` has passed; otherwise (and while an earlier turn is in flight) the held effort stands. Wakes and child jobs (`startedBy.session`, `conversation`) always keep the conversation's active effort, and a conversation keeps its chosen effort when a turn omits `params.reasoning`. A conversation with none recorded keeps each launch's own knob (a voice host's `none`).

A conversation's CODING AGENT (`ConversationRecord.agent`, plans/agent-containers.md §9.1): the `input.agent` its first turn launched with, recorded by `launched` and fixed from then on. createStrut's launcher puts it on every later turn and wake of the conversation whose workflow takes an `agent` input, whatever its launch sent, since another agent cannot continue the agent's own thread (a new agent on the same session starts fresh). The jobs its turns start already run on the turn's agent (`ctx.acpAgent`), and a wake on the anchor turn's. A conversation whose first turn named none keeps each launch's own; a fork keeps none (the agent's own thread is not copied). Its MODEL is the person's, turn by turn: a launch's `input.model` (one of the models the agent offers, `acp/models`; none, the agent's own default) goes to the agent step with the agent (orchestrator.yaml `model: input.agent ? input.model : params.model`, as job.yaml's), and strut's own `params.model` never reaches an agent; a wake keeps the anchor turn's. The turn's details line names the model the agent said it ran on (acp/prompt's output `model`; the agent's own default named by the model it stands for), else the agent, and no effort (`turnDetails`, src/run-details.ts). Jamie's composer lists the coding agents that can run here (`acp/agents`: on one person's own machine, or in container mode; none on a shared server in local mode), each under its title with its Default and the models it offers, above Models: picked before the first message, a turn sends `input.agent` and `input.model`; after it, the chip offers the conversation's agent's models alone, or the models alone for one on strut's own agent. A job the conversation starts runs on the model picked for the turn that starts it (`ctx.acpModel` beside `ctx.acpAgent` for its `job_start` tool; orchestrator.yaml's `started` step passes `model: input.model` for its reply's `start`), as the job's `input.model`, and its next turns keep it (`CARRIED_INPUTS`); a turn that picked none starts it on the agent's own default. With no pick, Default when the deployment's default model can run, else the first agent that can start (a server with no model key runs on the person's own). List rows carry it.

CONVERSATIONS (plans/jamie-app.md §2): the assistant's chats as a person reads them, for a host and strut's own app alike. A conversation is a session whose turns run a workflow with `params.wake` (`isConversationFlow`; never under `peer/` or `app/`); its TURNS are its runs read back (`input.prompt` or a wake's mark, the reply's `text` / `ask` / artifacts resolved, on a wake what the job run it woke on delivered (`delivered`, read from that run), the proposals it made and those made by a job run it started or continued (a `builder` job's: matched by `by.runId` to one of the turn's jobs, else — a run inside the job, such as a step `meta/run-step` ran — by `by.job` on the turn holding that job's card, only when `by.conversation` is this conversation; every card made in it, whoever's ask made it, for whoever may read the conversation — not the lists' `visibleTo`, since a card in a shared thread its readers cannot see is decided by nobody (2026-11-22: Evan's card in Tom's thread showed to neither); who DECIDES it is `decides` (proposals.ts: the person whose ask made it, and any admin on one only an admin accepts), and `proposal/get`'s `viewer.decides` tells the page, whose card then says who it waits for), the jobs it started or continued — `turnJobs`, the kit's `assistantJobs` logic, each with the workflow the launch returned — its status while in flight, and with it `doing`, its newest tool call or its reply as it begins, in a person's words with when it started (`turnDoing`, src/turn-doing.ts), what a page's working card says; a settled turn read once per process). Several people may share one (ruled 2026-11-04): listed for whoever took a turn (actor, else principal), the actor its id is under (`<actor>/…`) and whoever opened it while `shared` (readable to any actor here). Files under `<dataDir>/conversations/` on every backend: `sessions/<id>.json` (title — the first message, Hive's `@<workspace>` line left out, `titleOf` — renamed, shared, forkedFrom, viewers, its turns as run ids with who, when and status, the jobs its turns started or continued — read from each turn's log when it ends, a record from before them filled in the background at its next list — `rev`), `shared.json` (the shared ones, each row the record's facts, kept by every write of a shared record: every actor's list shows them, `team: true`, until they open one — a list reads this one file, never their records; a file from before the rows holds `ids` alone, each record read until its next write rewrites it), `viewers/<actor>.json` (a person's list: each row the record's facts copied, plus their own archived + seenAt, so a list reads one file), `changes/<YYYY-MM-DD>.log` (the ids of the records written with an `updatedAt` on that day, one a line, appended at every write; filled once from the records on file, `changes.json` the stamp, for a server from before it), `built.json`. `changed(since)` is strut's own read over every person's conversations (the dream's, `dream/turns`): the day logs from `since`'s day on, then only those records, the ones written at or after `since` returned — what changed since a mark, never every record (no `since`: every one, for a dream state from before its mark). Written by createStrut's launcher when a turn LAUNCHES (before its run starts) and ENDS (`launched` / `ended`; the end from the run's terminal event, `RunOptions.onEvent`, before the summary is written) — a failed turn commits nothing to the session, and still shows. A session from before the index is built from its turn lines (`SessionStore.turns`): when read, and all at once at the first list. `get { wait, since }` holds until `rev` moves (a cancel moves it too, `touch`, so a client sees `cancelling` at once); fork copies the source's session turn by turn (`appendTurn` per line: the agent remembers) under `<actor>/<hex>`. `ctx.services.conversations`; the `conversation/*` steps and `GET /conversations`, `GET /conversations/item?id=`, `POST /conversations/update`, `POST /conversations/fork` (specs/API.md §9.1) are thin over it. In the graph a conversation is a `StrutChat` of `kind: assistant`, projected from its record with each turn's run (`record` / `conversationRecords`, the projector's reader; never built there) A HOST's conversation (`host/<name>/…`, plans/jamie-in-tribes.md §5.1; session-store.ts `HOST_NAMESPACE`, `hostOfSession`): a host opened it, so `ownerOf` and `isOwn` give it no owner (an actor named `host` owns nothing), it is listed for each person who took a turn in it, and its row says `host: "<name>"` (`itemOf`); createStrut's `continuesFor` and the job-turn check refuse a turn in it from anyone but its host (`conversation_hosted:`), and a person forks it to continue it as their own. The host reads it with `GET /conversations/item` (a viewer of `{ all: true }`, held to its own namespace by the route). AN ADMIN READS EVERY ONE (ruled 2026-11-19, plans/jamie-app.md §2.3): a viewer with `everyone` (the routes' `everyone=1` for full scope; the steps' `everyone` from strut's own page shown to an admin) lists every conversation on file — every `viewers/*.json` merged (`everyRow`: one file per person, never the records), archived or not, `q` over the title, who started it (`startedBy`, else the actor its id is under) and a host — and reads, and forks, any. A reader, never a viewer: `entryOf` answers the record's facts (`everyoneItem`, never unread) and adds nobody, nobody's row is written, `update` refuses it; its read shows every proposal made in it, as every reader's does. Continuing is unchanged (`mayContinue`). ONE A PACKAGE STARTED (plans/package-seams.md §7): `launched(id, { opens })` — the first launch of a conversation `conversation/start` made — writes its title (the job's), a link to `about` (a node's ref_id, `by` the package, `auto`) and `from` (the package) on the new record (ignored on one that has a record); `factsOf` copies `from` and the live links' nodes onto every row, and `list { about }` keeps the rows linked to that node, archived or not (with `everyone`, every one about it). `link` makes or removes one (src/about.ts `changeLinks`, under the record's lock, `updatedAt` unmoved); a record or a row from before the list keeps one ref_id, read as one link.

A RUN WITH A CUT (a test on a past job, docs/knowledge.md "A PAST JOB IS A CASE too") reads the conversations as they were when that job was asked (`asOf` on `list`, `get` and `changed`; put on by `conversationsAsOf`, src/job-case.ts, through `bindTrial`): one begun at the cut or later is not there, a turn begun then or later is not in one that is, and a list's row says what it said before those turns (`rowsAsOf`, applied before the page is cut, so a page is full of conversations of then; no `running`). A turn begun before the cut is whole, and a title, sharing or an archive mark changed since is as it is now (the record keeps no time of it). What changes one is refused: `update`, `fork` (which would copy the later turns) and `link`.

### `src/pr-checks.ts`

A JOB'S PULL REQUEST FAILS ITS CHECKS (plans/pr-checks.md), Hive's `check-failures.ts` in strut.
- **`createPrChecks(deps)`** gives `check({ url? })`, which createStrut puts on the bag as `ctx.services.prChecks` for the `job/pr-checks` step to run. It names no person.
- **A pass:** `jobsByUse`, newest first, stopping at the first job not used within `PR_WATCH_MS` (7 days). For each job:
  - its artifacts of `kind: "pull_request"` with a pull request's link on any forge (`prOf` over src/git-hosts.ts `pullRequestAt`, the Jamie card's rule), read through the job index (`JobView.artifacts`, each with the run that last reported it);
  - that run's `run.start`: the conversation its end woke (`startedBy.session`, else `conversation`), its actor, principal and `params.model`. With no conversation the PR is not read.
  - The PR is read by `deps.read(pr, who)`: createStrut runs `git/pull-request-status { url }` outside any run, as a follow-up's look is run — the bag bound to the person (`bindPrincipal`), the registry — so the host's forge step reads the person's own token, then the deployment's (github.com's: github/pr-status and `GITHUB_TOKEN`). When a failing PR is actually about to wake a job, `deps.readLogs(pr, who)` runs `git/pull-request-status { url, logs: true }` once to save the full logs to files and attach compact failing-step excerpts (falling back to the plain status if log fetch fails). pr-checks imports nothing of GitHub's.
- **The outcome** (`outcomeOf`): merged or closed, a check still running, or none failed — no turn. Each one's state is in the pass's answer (`states`: the job, the artifact, `url`, `state`; never a trial's), and the `job/pr-checks` step writes a merged or closed one once on that artifact's node, `StrutArtifact.pr_state`, and takes it away for an open one; a node that holds another pull request by now is left alone, and the projector takes the state away when a job delivers another one under the id (`forgetPrStates`); an artifact in no graph is passed over, and a write that fails never fails the pass. Otherwise the job gets ONE turn, the job's own workflow (`turnOf`), as that person, `{ input: { prompt, …CARRIED_INPUTS }, job, conversation, wake: true }` (createStrut's `launchJobTurn`, shared with follow-ups: the job's kind, peer and agent carried as a continue carries them) — what the card's Fix sends — so `wake.ts` relays its end.
- **The words** are `checksWakePrompt`: `checksFixPrompt` (the card's `fixPrompt`, pinned by a test) first for each failed PR, followed by `formatFailureSummary` when failed checks carry logs (failing check name, failing step, saved log path, and first-error excerpt capped to `WAKE_EXCERPT_MAX_LINES` / `WAKE_EXCERPT_MAX_BYTES`, total summary capped to `WAKE_SUMMARY_MAX_BYTES`), then `STRUT_SENT`.
- **Once per failure:** a failure is its failed checks, done at the last one's `finishedAt` (`failedAt`). It is in hand once a turn told to fix it started after that: strut's own (`JobRecord.prFixes[url].at`) or a person's Fix click (a turn of the job since then whose `run.start` prompt holds `checksFixPrompt`, read through `deps.reporter`'s `prompt`). A re-run that fails, or a pushed fix that fails, is a new failure (peel#614, 2026-11-26: the one-per-PR wake repeated a Fix click, then the re-run's real failure got nothing). A failure with no time is in hand once marked.
- **At most `PR_FIXES_MAX` (3) a pull request:** `prFixes[url].count` (a mark from before the count is one). A spent pull request is not read again; the next fix is a person's click.
- **The mark:** taken under the record's lock before the launch (`editPrFixes`, jobs.ts: not a use), stamped with the run's id once launched, put back as it was when the launch throws.
- **Never beside a live turn:** a job with a run in flight (createStrut's `jobBusy`, what `job/start` checks) is passed over without taking anything, and the next pass is the retry. The launch checks again with nothing awaited before it (`launchJobTurn`), so a turn that started meanwhile refuses it and the mark is given back.
- **One pass at a time:** a call while a pass runs gets that pass's result.
- A refused read (no token for the person, a host no forge step serves) is warned once per process, not every pass.
- **What it read is kept** (`deps.note`, src/graph/errors.ts `noteChecks`, docs/graph.md): each failed check is an `Error` of the pull request's artifact, `CAUSED` by the pull request, and by the job that first delivered it when that job made the commit that failed (`how: check`); read again it is the same failure, and one on another commit, or finished later, is counted. One that passes on the same commit was a flake: its `CAUSED` goes. Checks green on a commit the job made in a turn told to fix them (strut's own, or a person's Fix) are `FIXED` by the job. Who made a commit is read, not guessed: `madeAt` finds it in the log of HEAD of the job's own checkouts (`JobRecord.repos`), where a commit that was fetched, pulled or checked out is never one it made, and nor is a merge, a rebase or an empty commit, which changes nothing of the job's own (read from git's own objects in the checkout, no git started there: its config is an agent's to write); with the checkout gone, or its objects packed since, nobody is named. Only what the pass reads is known: nothing more of a pull request past `PR_FIXES_MAX`, of a job not used in a week, or of one with no conversation; a trial's is not kept. A note that fails is warned once and the pass goes on.

### `src/follow-ups.ts`

A STEP SAYS "LOOK AGAIN LATER" (plans/job-follow-ups.md): strut runs a step again, as the person of the run that asked, until its output says `settled: true`, then sends the job ONE turn carrying the answer.
- **`createFollowUps(deps)`** gives `ask`, which createStrut puts on the bag as `ctx.services.jobs.followUp`, and the timer (`tick`, `start` at boot, `stop` at close).
- **Asked for:** `{ job, runId, id?, look: { type, input }, everySeconds?, limitMinutes? }`. The run must be one of the job's, and not a trial's (whose job is closed once it is judged); its person and conversation are read by strut from its `run.start` (`turnPerson`, shared with pr-checks). Kept on `JobRecord.followUps` (`editFollowUps`, jobs.ts: not a use), the job marked in `jobs/.follow-ups/`. The same `id` again replaces it. A package's step holds it to its own run and job, looking with its package's own steps (src/packages/fence.ts).
- **Looked at** on a timer armed only while one is pending, every `FOLLOW_UP_TICK_MS` (15 s): each follow-up after its own interval (30–3600 s, default 60), outside any run, as a proposal's apply is: the bag bound to the person (`bindPrincipal`), its node files naming the run that asked, the registry, the job. A look that throws is tried again; the last look of each is kept in memory, so a restart looks again at once.
- **Settled, or past `until`** (1 minute to 14 days, `LIMIT_MAX_MINUTES`, what a trial of thousands of runs can take; default 60 minutes): the turn's prompt (`settledPrompt`, `timedOutPrompt`; the answer cut at `ANSWER_MAX`, 6,000 characters, so a look that can say more has a brief form) is written on the record as `ready`, and goes as soon as no run of the job is in flight: the job's own workflow (`turnOf`), as the person, naming the conversation with `wake: true` and carrying the job's `CARRIED_INPUTS` (its kind, peer and agent) as `job/continue` does (`launchJobTurn`), so `wake.ts` relays its end and the kind's claims judge it. Its last line is `FOLLOW_UP_SENT`.
- **Once:** taken off the record under its lock before the launch, put back when the launch is refused. Ready ones of one job go as one turn.
- **Not for a cancelled job's trials:** `job/cancel` takes the follow-ups on a trial or a page's test (`dropTrialFollowUps`) off the record, ready or not, so what it stopped never starts the job again. Another step's (a pod's build) stays.
- **Within the job's budget:** `launchJobTurn` refuses a job that has spent its budget (`jobBudgetProblem`, `job_budget_spent:`), so the turn waits on the record until a person raises it; the look's bag is bound with the job as its `budgetJob`, so a grant it makes is held to the budget.

### `src/artifact-refs.ts`

deliverables (plans/jobs.md §3): a run output's `artifacts: [{ id?, kind?, title, path | url | content, render?, from? }]` (an id left out is its path, url, app (with its `input`, keys sorted: `canvas?at=ref-1`, so two links into one app are two entries) or title, `artifactIdOf`; an entry with no title is dropped) resolved to links for the `run.end` callback and GET …/runs/:runId/artifacts — `path` → `/jobs/<job>/files/…` (a job run) or `/artifacts/<runId>/…`; `kind` from the extension when omitted (the host's renderer names). A RECORDING handed over by its directory (`walkthroughs/001`, kind `walkthrough` or none) resolves to the `walkthrough.json` inside, the file every viewer plays (browser/walkthrough now returns that entry ready-made as `artifact`). A LINK on an origin the job HOLDS (`held`: its holds' `url`s, read only for a link entry) is left out: the job's card shows the hold (Jamie's "Open pod" row), and the link an agent copies there is often a short-lived sign-in. `kind: "app"` is strut's own, two forms: `app: "<name>"` (+ `version?`) is an app PUBLISHED in the workspace — the builder's deliverable (2026-10-22) — resolved to the version's document (`/apps/<name>/<vN>/files/dist/index.html`, the active version unless named; `appVersion` → `apps.versionDir` + `dist/build.json`) with `app: { name, version, hash, builtAt }` beside the url, `no such app: …` otherwise; `input` (flat values kept as strings, `appInputOf`) is what the app opens on, carried as `app.input` (a peer's entry too), which strut's own app (Jamie) opens as `?app=<key>&input=<query string>`, the page's tool-input; a `path` is no app — an entry with an error saying to hand it over by name (a JOB's app directory is retired, plans/chained-orchestrators.md §6). An entry tagged `peer` (another strut's — strut/run-workflow tags them, plans/builder-job.md §3) is left as it came: its `path` (in `job`'s directory THERE) and `url` the peer's, no link made here, no `not found` — the reader resolves it against the peer by id (the handle rule, plans/federation.md §2.2). The WORK-PRODUCT kinds (plans/work-products.md): `sheet`, `table`, `timeline`, `docx`, `redline` (`.docx` → docx, `.csv`/`.tsv`/`.xlsx` → table), and `prd`, a Requirements card (plans/requirements-card.md), only ever declared; `test`, a TEST of a page change, `{ kind: "test", test, concept }` (a `Testing a Page Change` job's; the job's reply schema in job.yaml carries both fields), kept as named with no link, as a node's claims are: Jamie's TestCard reads its result live with knowledge/test-result, so the numbers a person reads are what was judged, never the model's retelling (a real run's report once contradicted its own table), and one with no `concept` is an error; `render` (a file a page draws in the thing's place, resolved like `path`, left out when missing), `from` (the graph ref_ids it was made from → `StrutArtifact -[:DERIVED_FROM]->` each node the graph holds, projector.ts); `liftedArtifacts` — what a tool's result declared, put on its `step.end` by `wrapToolsWithEmit`

### `src/workflows/`

the workflows strut SHIPS (YAML, copied into build/ by `npm run build`): job.yaml — job/dir → checkouts (git/checkout into the job dir) → the `Job` page (the agent's instructions and the kinds of work, `max: 10000`; `params.system` holds only the mechanics) → the KIND's page (`input.kind`, a page under `Job`: rendered at the head of every turn's PROMPT, so the agent starts from the kind's convention instead of having to open it; nothing without one) → context/recent (off: `params.recentConcept` is empty since 2026-12-23, so it renders nothing and the memory has its lists; named, `depends: []`: beside the steps above, and the agent waits for it and the kind's page; the `Recent Work` section, at the head of the prompt when it changed since the job's thread last saw it; the agent keeps its hash in `tags`, docs/knowledge.md) → context/memory (`depends: []`, the same way and before it in the prompt: the root in `params.memoryConcept`, which createStrut names when the host's `concepts` seeds `Personal` or `Organization`; none, no root and nothing picked; and what a decision model picks from the graph for `input.prompt`, unless `params.memoryPicked` is false, the switch a case sets to compare a turn with and without; and Recent Work's lists, `params.listsConcept`, with a root or without one, unless `params.recentConcept` gives them to context/recent, so a turn has them once; `tags: { memory, lists, picked }` — docs/knowledge.md "A server's memory") → context/pages (`depends: []`, the same way: the Concepts under `params.concept` that a decision model finds apply to `input.prompt`, the best three in full after the kind's page, which it leaves out, under `params.pagesLead`; `params.pagesPicked: false` switches it off; `tags: { pages }` — docs/knowledge.md "The pages that apply") → agent (session: the job, structured { text, artifacts, ask? }; git/checkout among its tools, so a repository it finds it needs mid-turn — a private one too — is checked out into the job dir with the person's token, which bash never holds; ssh/keygen among them and `sshKeys: [SSH_KEY]`, so a server someone lets the job into is reached with plain `ssh` from bash, signed by the person's key through strut's own SSH agent — docs/agent-step.md; graph/create-schema among them and in `approve` (2026-12-03), so a NODE TYPE for the person's domain (an `Airport`), or more fields on one, is a card they accept ("Add node type: Airport", its fields; a type is the whole server's and is never taken back), and its nodes go in as any data does, through a workflow's graph/* steps (concept-seed.test.ts runs it end to end) — the chat turn holds no ontology tool, it starts the job; the BUILDER's own among them since plans/one-job-agent.md (2026-11-25): `meta/*` and `app/*` by glob and graph/query, with app/make-public and app/grant added to `approve` (app/grant: what a model's publish was refused, a sealed workflow or schedules an app manages, docs/automations.md), so building is a kind of job — the `Job` page tells the agent to open `Workflow Language` (the rules, by name) before it writes a workflow or a step, and `Workflow Builder` (the kinds built here, under `Job` now) for a workflow or an app published here, an app with neither behind it being built from the `App` page alone, and to run the `builder` workflow only for one on a peer; an app's line says where a change to it goes, docs/apps.md `origin`) — one step either way: with `input.agent` it hands the turn to that coding agent over ACP (`agent: "{{ input.agent }}"`, `mode: input.mode`, the launch's `model`; the same tools, approvals, reply and prompt, `system` opening its thread) → pack (`work.object`, else an ACP agent's text, edited files and ask); every step strut's own. orchestrator.yaml — one turn of a long conversation: job/dir (no job → the run's artifact dir) → context/concept on `Orchestrator` (the RULES: the page strut seeds, its docs as they are — `frame: false`, `max: 20000` — so every turn opens the page at a version and a claim on it judges the turn, plans/claim-trials.md §1; then the pages under it, framed as this server's notes: the page comes from git, so a rule for the assistant on this server, the turn's own `knowledge/add-page`, is a page under it; where no graph holds the page the step reads the file strut ships, so the workflow carries no copy of it) → context/concept twice (the CHILDREN of `Job` — the kinds of work a job does here — and of `Workflow Builder` — the kinds of thing the builder builds — `docs: false`, for the end of the prompt, so the turn routes a request by kind: a job's passed as `kind` on job/start, a build's named in the brief; each list ends with how to open a kind's page — `tool: graph_graph_get`, and graph/graph-get is among its tools — which the turn opens when it needs what the page says to talk the person through it, what they decide before the work starts; knowledge/edit-page and knowledge/add-page are among its tools too, under `approve`, so a change to a page of knowledge is the turn's own proposal, never a job's (a test of such a change is a job's, of kind `Testing a Page Change`, offered with the change and started only with a budget the person names: docs/knowledge.md), and its page says how the tree is built, the dream's own rule (a root stays a short page and a new kind of work is a page under it, never more text on it; a rule for every job is a page directly under `Job`; a change to a page from git goes on a new page under it), and that what the person tells it to remember for work to come is such a change, since a conversation's memory reaches no other conversation and no job: docs/knowledge.md) → strut/list-peers → proposal/standing (an admin's turn gets "The person is an admin of this server: …" before their message, so what only an admin approves reads as theirs; every other launch adds nothing) → context/recent (off, as the job's; named, `depends: []`: beside the steps above, and the turn waits for it; what the person most likely means, at the head of the turn's prompt before the host's line, only when it changed since the conversation last saw it — `tags: { recent }` on the turn; the `Orchestrator` page says to match what a person names against that list, whichever step renders it, before asking or starting a job, a repository found there going in `repos`) → context/memory (`depends: []`, as the job's: the server's own root, `params.memoryConcept`, before Recent Work in the turn's prompt, and what it picks for the message, `params.memoryPicked`, off by itself on a PREPARED turn, which calls no model; until 2026-12-22 `Personal` closed the system prompt, which a conversation keeps from its first turn) → `scripted`, a PREPARED turn's alone (`$prepared`, `conversation/start`'s, plans/package-seams.md §7: `reply`, `{ text: "On it.", start: <the job>, artifacts: [] }`, which the agent commits as its answer with no model call; `prompt`, the package's message fenced as data under a line naming who sent it, which the turn's prompt ends with instead of `input.prompt`; `started` then starts the job as it does any reply's) → `human` + `lingo` (`lingo/correct` with `footnote: true`, `depends: []` on `human` so it runs beside the other pre-turn steps, gated on `!$prepared && !$wake`): deterministic zero-token Lingo spelling lookup on human turns that rewrites taught mishearings with inline autocorrection footnotes (`<written> (autocorrection, user originally typed: <heard>)`) before Jamie reads `turn`'s prompt while keeping the verbatim `input.prompt` in `message` for chat history, skipping code blocks, URLs, and paths (an error falls back to `input.prompt`) → agent (session: input.session, one per conversation, compacted in place; its prompt is the first turn's; toolFilter [none], job/start, continue, list, get, read + strut/list-peers + strut/run-workflow (a peer's workflow, inside the turn) + graph/graph-get (a kind's page) as tools, job's reply shape; `agent: "{{ input.agent }}"`, so a launch that names a coding agent hands it the turn over ACP, docs/agent-step.md, on `input.model`, never `params.model`) → pack (`turn.object`, else an ACP agent's `text`: a turn that ended without final_answer, such as a wake's `[silent]`, starts no job and fails nothing); `peer: person` (another strut launches it only through a person's credential, on that person's own session — plans/chained-orchestrators.md §2). The turn is the conversation, the work is a job's — and to the person they are ONE assistant: the prompt opens by giving the turn its jobs' reach as its own (a shell on the server, files, the web, repositories, every workflow, builds), so a "can you…?" is answered from what a job can do, never from the turn's own tools, and never by explaining how it is made (2026-11-19: Jamie told a person it had "no shell"); and what its jobs did, saw and found is its own, so a question about its own work is answered as the one who made it, a detail it lacks asked of the job that did the work (job/continue), never "I don't know" (2026-12-04: a job had just built a pod's row on Jamie's job card, and asked what its admin button does, Jamie said it did not "yet know exactly what that admin page is"): it answers from what is already KNOWN, ASKS what a request needs answered first, may run a LOOKUP the deployment grants (a workflow that returns an answer, here or on a peer) to ORIENT — its answer the reply only when it is the whole answer, else a job's brief — and starts jobs detached for anything to be found out or made, the brief carrying the request in the person's words and what they decided, never a design of the turn's own, which the job reads as theirs and builds whole (2026-11-25: asked for book status "generic", a brief that specified a lifecycle each type configures, pay holds, idle hints and a migration became a 1,300-line pull request, strut#906) (one sentence: to build, change, test or debug a workflow, or an app published here or on a peer, start the job with kind `Workflow Builder`, `peer` when it is published on another strut, where the build then happens (plans/one-job-agent.md §5: the reply's `start` has no `workflow`); and one more: code in a repository is a code change even when the person calls it an app, a job here with its repositories whichever peer holds them, but for an app whose Recent Work line says `repo …, opened here`, which is changed on this server (§7) — 2026-11-21, "an interface for peel" went to a builder on the peer that lists Peel's repositories — `builder` a field value, never a noun the person hears; one more line: talk to the person in their words, never the names of tools, workflows or the lists — the rule itself rides on job/start's schema, and what the builder builds here is the second list). the `Orchestrator` page (the judgment), params.tools, params.system (the reply's mechanics, with the host's section appended) and params.wake (the prompt of the turn strut runs when a job a turn started ends, src/wake.ts; its Continue choice carries a PLAN the person approved to its end (approved once its questions reached them: a go sent before that started the plan, not the work, and the turn asks the plan's questions, 2026-11-25, strut#906): the plan's job runs it, so the person's "go" and every item that ends, the last one too, go to that job (job/continue) to check, with that item's job id (handed back as "finished and verified, update plan.md", with no id, the plan's job only edited its file, 2026-11-22), and what its reply then names is the one thing the turn starts, as a job of its own; each line to the person names an item by what it is, never by its number alone — plans/orchestrator-plans.md §2) are the evolvable surface; in a TRIAL (src/trials.ts) the job a reply would start is held and the result carries its brief as `held`; `context: { line, where?, timeZone? }`: `line` heads the prompt; `where` (the medium alone) and `timeZone` are read by the wake only, which puts the time and `where` in its own `line`. builder.yaml — a workflow BUILD as a job (plans/builder-job.md): job/dir → context/concept on `Workflow Builder` → if (`input.peer`) → agent (session: the job; toolFilter = params.builtins, the web tools and the editor family; agentTools = meta/* + app/* + the graph reads + job/list, get, read + git/checkout; system = the chat builder's rules in the twins' names around the job's own text; job's reply shape; `agent: "{{ input.agent }}"`, as the job's and the orchestrator's) | strut/run-workflow (the PEER's `builder` under this job id — the build happens there, this run waits and reattaches) → pack (+ `peer`; `build.object`, else an ACP agent's text, edited files and ask, as job.yaml's); `peer: true`. private-ask.yaml (privacy/anonymize → llm → privacy/deanonymize; an llm error destroys the vault and is the run's error), image-gen.yaml (input `prompt`, `model` — default `xai/grok-imagine-image` — → `image` → pack: `{ image, model, cost, artifacts: [{ id: image, kind: image, title, path }] }`, so its launcher, a stranger's public run included, gets the file), browser-capture.yaml / browser-explore.yaml / browser-captcha.yaml / browser-watch.yaml — the browser workflows (src/browser/seed.ts): one declared browser/capture call (its `claims:` block checks the PNG on disk), an agent whose tools are `browser/*` (on a captcha it keeps the page for the job and stops, `captcha: { session }`), one round of a captcha a PERSON solves on that kept page (crop + manifest to ask; tap / type the answer, verify, look — never solved by the agent), a scheduled region reader that diffs against `last`. `system/`: the SYSTEM WORKFLOWS (src/system-workflows.ts), one folder each — `tidy-memory` (merges duplicates in a person's memory), `epistemic-loop` (toggleable Epistemic Graph automation loop, `sealed: true`, installed off by default: `cause/poll-queue` → `knowledge/generate-cases` → `context/concept` on `Dream` → `agent` with `knowledge/upsert-cause`, `knowledge/list-root-causes`, `cause/route-causes` (`execute_trials`, `propose` → `cause/apply-fix` admin-gated proposals; no live-edit tools) → `knowledge/cluster-causes`; orchestrator helper `src/epistemic-loop.ts`; leaves `dream` and existing Claim/Evidence workflows uninterrupted), `dream` (keeps a tree of Concepts in step with what people said and what happened, every hour on a new server: dream/root → dream/turns and dream/changes → knowledge/page on the root it tends → context/concept on `Dream` and on the source's page, its rules → agent (graph/graph-get for the pages around them) → dream/done; see "The dream" in docs/knowledge.md; `sealed: true`, daily at 04:00, off until switched on) and `concept-check` (no automation: the judge every claim the dream writes is checked by, over a whole WORK — `context/run`, which renders the work the verify pass put on the bag, then an `agent` whose one tool is `context/work-file` (no built-ins, no web, no MCP, 8 steps at most) answering `{ supports?, content }`, `supports` left out when the rule is not about that work; no `input:` block, since a run's input and output are whatever its workflow made them)

### `src/steps/lib/job/`

job/recent: the `Recent Jobs` page's read step (plans/recent-work.md §5, plans/synthesis.md §1): the run's person's jobs, the newest used (the index's order, `list { actor, artifacts: true, count: true }`, whose `total` it passes on), shown by the day each was used then by name (`newerDay`), each `{ name: its title, what: its id, its repositories, "working now", what it delivered, at: usedAt, link? }` — what it delivered is its newest pull request as `owner/repo#n` with the `content.state` the job last reported (`prOf`, src/pr-checks.ts; no call to GitHub) and `link` its address, else its newest deliverable's title; never another person's, none with no person: another person's work on the same thing is found by job/list `q` before a job starts (the `Orchestrator` page). job/dir: the run's JOB directory (jobs.ts) for an agent's cwd — `<dataDir>/jobs/<job>/`, the same path every run launched with that `job`; a run with no job gets its own artifact dir, so a job workflow is also a one-shot; `hold: false` hands it out without holding it, for a run that only reads (several of a job's readers at once — a convention, not a sandbox). job/upload / job/delete-upload: one file into / out of the job's `uploads/` (`saveJobUpload`, jobs.ts: never overwritten, a taken name numbered, the job made when there is none, no hold) — an app page's upload (plans/apps.md §12), never kept as a run from the app door since its input is the bytes. job/file: one PART of any file in the job's directory, for an app's page alone (`pageCall`; an agent has `job/read`): `{ job, path, at }` → up to 3 MB from `at` as base64, the whole `size`, and a `version` that changes when the file is written again (`readJobFilePart`, jobs.ts: that part alone read off the disk). A page's answer is capped at 5 MB, so a recording comes in parts, which the kit's `useJobFileUrl` joins (plans/downloaded-apps.md "Large files"). Of a downloaded app that keeps its data on the strut it came from, upload, delete-upload, list, get, read and file are answered there (`onJobsServer`, docs/apps.md `src/apps/shared-data.ts`), but for the job the run is working in. job/updates: the job's LIVE UPDATES after a cursor, held up to `wait` (`ctx.services.jobs.updates`, plans/live-feeds.md §1) — an app page's way to follow its jobs, granted like any read; job/status { title, items?, detail? }: one line of what the run is doing now and, with `items`, its checklist (`detail.items`, whole each call), `job.update { kind: "status", id: <runId> }` to the run's job (nothing without one); granted to the job and builder agents. Its `statusUpdate` (the update from an input as given, undefined for one the step refuses) and `STATUS_STEP_TYPES` (`job/status`, `tool:job_status`) are what strut/run-workflow relays a peer run's lines with. job/pr-checks { url? } → `{ jobs, sent }`: one pass of `ctx.services.prChecks` (src/pr-checks.ts) — the recent jobs' pull requests read, and a job whose checks failed sent one turn to fix them; with `url`, that pull request alone. It takes no person and no text, so its caller can only make strut look sooner; strut-github's schedule runs it. job/list, job/get, job/read: the job INDEX (job-index.ts) as steps — find an earlier job by words (job/list adds each row's `whose`: `yours` when the run's person launched a run under it, else `<name>'s` through `ctx.services.people`, else `another person's`), read what it produced and the thread to continue, open one of its files (an image is SHOWN to the model via withMedia) — thin over `ctx.services.jobs`, the same reads `GET /jobs[/:id]` serves. job/start, job/continue: hand work to a job DETACHED — job/start launches it on the agent of the turn that starts it, as the job's `input.agent`, and on the model picked for that agent, as its `input.model` (as a tool, the turn's: a coding agent's turn over ACP sets `ctx.acpAgent`, and `ctx.acpModel` when it was given a `model`, on its tools, acp/prompt, and strut's own agent's sets neither, only `ctx.turnModel`, the model it runs on, which the launcher puts on the job's `params.model` when the turn has no `params.model` of its own, so a job runs on its turn's model even with nothing picked; as a workflow's step, its `agent` and `model` inputs, which orchestrator.yaml's `started` step sets to the launch's; `model` only with an agent, since strut's own job runs on its `params.model`; a tool call naming either is refused, since the model would be choosing a command line or what it runs on; never on a peer's build), and its next turns keep both (`CARRIED_INPUTS`) — the `job` workflow for every kind of work since plans/one-job-agent.md §5 (a build is `kind: Workflow Builder`, `BUILD_KIND` in jobs.ts, the thing to build named in the prompt), and this strut's `builder` only when `peer` names another strut, where the build happens (it dispatches there, and no kind is passed on: a builder reads its own page); `workflow` is still read from a caller that sends it (the closed set `JOB_WORKFLOWS`, jobs.ts) — `builder` with no `peer` is a job of the build's kind, a kind named beside it stands; code in a repository, an app's too, is a job here, and the rule is on the fields' own descriptions, beside the kinds the orchestrator reads — and return `{ job, runId, callback, workflow }` at once — `workflow` the one the job's run is, the record's for a continue (an orchestrator's start_job / continue_job, as Jamie does in Hive); the job's run records the TURN that started it — `startedBy: { workflow, runId, session? }`, the launching root run and the conversation its launch named, on its `run.start`, the job record's run line and its `run.end` (CALLBACKS.md §2) — so a host hearing every job of a person on one room socket finds the conversation — unlike meta/run-workflow, which waits, so the calling turn ends and its session is free; through `ctx.services.jobs.launch` (createStrut, over launchDetached): the job's `run.end` goes to the LAUNCHING run's own callback (the run store's, never a URL the model wrote), `job_busy:` while a run of the job is in flight, start mints the id and takes a `title` and the request's `kind` (a page under `Job`, which job.yaml opens every turn with; continue carries the last turn's unless it names another) (`peer` with `workflow: job`, or `repos` with `peer`, refused), continue refuses a job not on file and names only the job — the launcher follows the record (`turnOf`: the workflow the newest turn ran, that turn's `input.peer` carried along), so a builder job on a peer stays one, and the launcher refuses a continue that names a `kind` on a builder job (code met after a build began is a new job, with its repos); and both fill `input.workspace` from this strut's `self` record when the launch has none, so the agent's first line names its workspace as a host's own launch does; a job a run on a Concept BRANCH starts is on that branch (the launching run's, src/branches.ts), and so is the wake turn that reports on it (the conversation's first turn's branch, `WakeLaunch.branch`). job/verify { job, claims?, detach? }: a PERSON's act on a job's claims — what `POST /jobs/:id/verify` does, over `ctx.services.jobs.verify` (set by createStrut where the claims layer is on) — for strut's own app's claims card: only as a first-party page's own call (never an agent's tool; an agent has meta/verify-job), on a job the viewer launched a run of (the record's `actors`). job/cancel { job, force? }: stop a job's run in flight — its live top-level run, else its newest turn where it is parked — through `ctx.services.jobs.cancel` (`controlLiveRun`, as `run/cancel` does), granted to the orchestrator; refuses the caller's own job and a run another person launched (`ownRun`'s actor rule); fenced in `src/packages/fence.ts` like `jobs.launch`. A page stops a run with run/cancel (Jamie's job card's Stop).

### `src/about.ts`

A chat's or a job's links to graph nodes (plans/work-about-a-node.md; "Work about a node" above): `AboutLink`, `aboutLinks` (a list, or one ref_id from before it), `liveLinks`, `aboutNodes`, `changeLinks` (link once; unlink keeps the removal, also of a node never linked; a person's link replaces a removal, a workflow's run is refused one), `openLink` and `ABOUT_FALLBACK_APP` (`strut/knowledge`). Pure; tested by about.test.ts.

### `src/steps/lib/about/`

about/link { node, chat | job, why? } and about/unlink { node, chat | job } → `{ about }` (effect write, refused in a trial): one chat's (`conversations.link`) or one job's (`linkJob`, src/jobs.ts) link changed, as `linker` says — the viewer in a page's own call, else the run's workflow (`auto`). `_shared.ts` also reads links for a reader: `readAbout` (the nodes from the graph, `graphCtx`, none with no graph; `appsOpening`, app.yaml `opens:` over the live apps) → `aboutViews` (pure), what conversation/get and job/get answer. job/start { about } links the job it started the same way, writing the job's record when the job's run has not yet (`linkJob`'s `starting`: the run's first write, a moment after the launch returns, keeps the link; `about/link` still refuses a job not on file); job/list { about } lists a node's jobs.

### `src/steps/lib/conversation/`

conversation/list { q?, archived?, limit?, before?, everyone? }, conversation/get { session, limit?, before?, wait?, since?, everyone? }, conversation/update { session, title?, archived?, seen?, shared? }, conversation/fork { session, id?, everyone? }: the conversation index (src/conversations.ts) as steps, the viewer the step's actor — thin over `ctx.services.conversations`; conversation/list also answers `viewer`, the actor the list is for (where a page mints `<viewer>/<id>`), and `admin: true` to strut's own page shown to an admin, and `solo: true` when this strut is one person's (`STRUT_SOLO`, `services.solo`: the desktop's default), where Jamie offers no Share and no Everyone. `everyone` (an admin's read of every conversation, plans/jamie-app.md §2.3) only as that page's own call (`_shared.ts` `adminPageCall`: first-party, `AppRef.admin`, `__run_step__`), else `conversation/<name> { everyone } is an admin's: …`. Refused under `ctx.app`, except a first-party page's (strut's own app, plans/jamie-app.md §3), which reads them as its viewer's person token — and `conversation/list`, which any page granted it may ask with a viewer (ruled 2026-12-16, plans/work-about-a-node.md): its viewer's own chats, a row each and never a turn, how a page links one to its node; and except `scope: "app"` on list and get, a package page's OWN chats with its viewer (`app/<app>/<viewer>/…`, `isAppConversation`), indexed like any other but in no other list, `everyone`, day log or search: `appRows` reads them by their ids' prefix, `built.json`'s `apps` says those from before 2026-12-24 were built. Their viewer alone also opens one by id in strut's own page (the row's `app` names whose it is), read-only as a host's: `update` refuses it, `fork` copies it to an id of their own; `about` (a node's ref_id) keeps the chats linked to it, archived or not, how an app finds "the chat about this" (plans/package-seams.md §7). conversation/get answers `about`, the chat's links named (steps/lib/about/_shared.ts `readAbout`). conversation/start { message, job: { title, brief, kind?, repos? }, about? } → { session, job } (effect write, not sealed): a new chat of the run's person with a prepared first turn — see "A package starts a chat" above; `ctx.services.conversations.start` (createStrut's `startConversation`) launches it and waits for the turn (it calls no model), the step journals `{ session, job }` at `<path>#start` so a resumed run finds it instead of starting another

### `src/steps/lib/proposal/`

proposal/list { job?, session?, workflow?, status?, input?, limit? } → { proposals, more?, admin? }, proposal/get: the proposals on file as an agent reads them (what waits on the person, what they decided) — thin over `ctx.services.proposals`; `workflow` keeps one workflow's (the dream's), `input: true` adds what each runs with; under `ctx.app`, the list is the viewer's own, and in strut's own page's own call an ADMIN viewer's also holds what no conversation made (`pageSees`: the dream's changes to the tree) and answers `admin: true` (as `conversation/list` does, so `strut/knowledge` knows its viewer is an admin even when the claims layer is off). The viewer and `limit` (default 50) go to the index, so it reads its page and one more (`more: true` when there are others) — the Knowledge app polls it every minute for the dream's failed ones, which pile up. proposal/changes { cursor?, wait?, limit? }: the PROPOSAL FEED (src/proposal-feed.ts) after a cursor, held up to `wait` — what happened, never the input; `GET /proposals/changes` is the same read; under `ctx.app` the viewer's own. proposal/result { id, from? } → { id, status, text, from, total, next? }: an applied proposal's output as text, 20,000 characters a page, for the read its `[proposal-result]` line names when the output was cut there (PROPOSALS, src/proposals.ts above); `effect: read`; the proposer's only (the run's job, actor or principal; on a strut with no people, anyone), else "No proposal … of yours". proposal/decide { id, action, input?, reason? }: a PERSON's decision, for strut's own app (plans/jamie-app.md §3) — runs only as a first-party page's own call (a one-step run, never an agent's tool), the viewer's own proposals (and, for an admin, one made in no conversation, decided as their session would), through the capability's `decide` (the decide route's code); one only an admin accepts (`approver: "admin"`) only when the page's viewer is one (`AppRef.admin`), which a page's `proposal/get` answers as `viewer: { admin }`. proposal/standing {} → { admin? }: whether the person the run is for is an admin here, by the same check a proposal only an admin accepts makes (`adminStanding`: `ctx.app.admin`, else `personIsAdmin` over the root's `run.start`), `admin` left out when nothing says; the orchestrator reads it every turn and says so before the person's message only when it is `true` (a member, a person token and a host's launch with the key add nothing — a launch with a person token says nothing of its role, even one Peel holds on an admin's link).
