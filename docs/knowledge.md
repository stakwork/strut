# Claims, Concepts, the dream and history

The truth layer (claims, checks, evidence, verify), sealing, Concept pages and their seeding, the dream, and the workspace history.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Key concepts

- **Claims, checks, evidence — the truth layer** (`plans/claims.md`; graph
  workspaces only, on by default there — on `STRUT_WORKSPACE_BACKEND=fs`,
  or with `STRUT_CLAIMS=0` / `createStrut({ claims: false })`, no claim
  tool is offered, `strut.claims` / `strut.verifier` are null, and nothing
  below runs. `createStrut` decides this once and threads the
  `ClaimsAuthoring | null` to every consumer; nothing else reads
  `workspace.graph`). A `Claim` states how a step or workflow should BEHAVE, a `Check`
  is an instrument that tests it (a registry step run over the subject, or
  an external check answered through a planned slot), `Evidence` is what
  one check observed on one run — all three are seed types
  (`seed-types.ts`), written through the ordinary node/edge writers. Status (`supported | refuted |
  stale | unknown`) is COMPUTED ON READ per (claim, subject) by
  `claimStatus()` and never stored. Authoring: the `claims` arg on the
  publish tools + `add_claim` / `edit_claim` / … and their `meta/*` twins
  (`src/claims-authoring.ts`), or a top-level **`claims:` block in the
  workflow YAML** — the arg's shape, in the file, shape-checked at every
  publish like `input:` (`readClaimsBlock`), merged with the arg by text,
  applied by every door (chat tools, `meta/publish-workflow`, `POST
  /workflows[/:name]`). It is how a SEEDED template carries its contract:
  `createStrut` records every workflow's active block at boot
  (`reconcileWorkflowClaims`, idempotent; speaker = the workflow's
  `publisher`, else `yaml`) and `strut.reconcileClaims()` re-runs it, so a
  seeder that writes YAML straight into the store needs no claims code. The
  block is content: it rides in the version hash, and a claim retired in
  the UI comes back at the next boot until the YAML drops it. A PACKAGE's
  claims about its steps and workflows (a step's `<name>.claims.yaml`, a
  workflow's block) are applied at every install and update of it, whether
  or not the item's code changed (`applyPackageClaims`, speaker the
  package; src/packages/install.ts): a claim is matched by its text; on a
  claim the PACKAGE spoke, each check of the file is matched to one the
  claim has (the same check, then the same name and step + config, the same
  step + config, the same name, else the package's own left over in the
  claim's order), and one the package wrote that the file changed is
  edited in place (a successor, as `editCheck` writes), one matching none
  is added, and one the package wrote that the file no longer names is
  retired (after the file's are in, so no claim is left without a check;
  its evidence stays). What anyone else wrote is never touched: a claim of the same
  text a person or `ai` spoke, or a check on the package's claim the
  package did not write (a person who edits the package's check owns the
  successor, so their edit holds at the next release). A claim the
  package spoke that the file no longer carries (dropped, reworded, or the
  claims file or block gone) is retired, unless someone attached it to
  another subject too. The file is the truth, as a workflow's block is at
  boot: a claim of the package's that someone retired or reworded is
  written again.
  Before 2026-12-09 an install read only the claims of an item it wrote,
  additively, so a release that changed a check (stadeum/canvas sampling
  its polled checks) never reached a box that had it. Evidence: every top-level run is verified,
  detached, by `src/verify.ts`, hooked where `services.onRunEnd` fires (a
  run `launchDetached` started: once strut has decided whether its end
  wakes a conversation); check runs carry `origin: "verify"` and are never
  verified. `strut.close()` first closes the verifier (`close`): no pass
  starts after, and close waits for every pass in flight, so a closed
  strut leaves no Evidence still to write. The builder
  reads its contract in tool RESULTS (`src/ledger.ts`): run results list
  the claims `pending`, and a `[verify-notification]` (or the run's
  `[run-notification]`, when the pass settles within 5 s —
  `src/ai/verify-waker.ts`) starts the next turn with each claim's status.
  Versions are recorded, never inferred: `run.start.stepHashes` /
  `workflowHash`, and a subflow step's `step.start.subflow` — no record, no
  evidence.
  **A JOB is the third subject kind** (`plans/job-claims.md`; `{ kind:
  "job", name: <id> }` on every door): a claim about the WORK — "the
  settings page renders" — not the template. Its node is `StrutJob`
  (upserted from the record by `ensureJobNode` when the first claim is
  written, since the projector only writes it at run end) and its version
  is the TURN: evidence is `ABOUT` the turn's `StrutRun` (the projector
  stamps `job` on it), the active version is the job's newest top-level run
  on the record (`activeTurnOf`; `ClaimsReader` takes a `jobs` dep for it and reads
  `jobs.runs` — the record's run lines alone, as do `verifyJob`, `jobLedger`,
  `addEvidence` and the authoring's job check: never the whole `get` view),
  so a later turn makes the ledger `stale` and `claimStatus()` reads as it
  does — except that a job's stream has one measurement per pass, never a
  foreach's several. Fixed point 1 has one exception here, ruled: on a job
  an `ai` author may hang its instrument on a PERSON's claim (the person's
  external check stays beside it; edit / retire / detach stay scoped).
  Checks on a job default to `manual` whatever the step
  (`sample` refused): the work is verified when it is said to be ready —
  `meta/verify-job` (door one, the agent mid-turn, with THIS run as the
  version, accepted in flight) or `POST /jobs/:id/verify` (door two, a
  person, the newest turn) — through `verifier.verifyJob`, which skips a
  turn that is no longer the newest as `superseded` (a job check reads the
  LIVE app; nothing about a job is backfilled) and APPENDS on a re-verify
  of the same turn (evidence path `job:<id>#<n>`; the automatic pass writes
  `#0` and stays idempotent). A job check's input is the job's state from
  the index (`buildJobSubject`: `{{ input.urls.pod }}`, `{{ input.dir }}`),
  its run carries the job (`RunStepOptions.job`: a screenshot lands in the
  job's files; `origin: verify` keeps it off the job's run list, no hold)
  and is kept under `check:<id>` when its evidence points into those files.
  The ledger rides on `GET /jobs/:id` (`claims`), `GET /jobs/:id/claims`
  and `job/get` through `JobsCapability.claims`; a person's Supports /
  Refutes is `POST /claims/:id/evidence { job, runId }`. The `job` seed
  grants the claim tools and `http/verify`, and its prompt says: author the
  claims when the ask is understood, verify before saying done. The Job
  page tells the agent every check runs on its own, never an external one
  waiting on the person's look (2026-12-09): what nothing here can check
  gets no claim, and the reply says what to open. Strut's own app shows
  the ledger with no verdict buttons; the engine's external checks and
  `POST /claims/:id/evidence` stay for other hosts.
  **A CONCEPT is the fourth subject kind** (`{ kind: "concept", name }` on
  every door, the Concept of that name in the backend's own namespace): a
  claim about what a piece of work that OPENED the page must look like
  ("a plan has a rollout section"). One rule covers all four kinds: a run
  observes each thing it used, at the version it used. A Concept, though,
  is observed by a WORK, never by one run (src/work.ts,
  plans/concept-evals.md rulings 5 and 9): a root run and every run it
  caused — the jobs a turn started (`startedBy`), the turns strut ran to
  report on them (`wake`), the child runs each waited on (`parentRunId`),
  and on. Each time a run ends the pass asks the stores whether it was the
  last of its work: every run in it ended, none still in flight, and no
  wake on its way for a job in it. Once it was, the work observes every
  page any of its runs opened, at the version those reads returned (a page
  its runs read at DIFFERENT versions, edited while the work went on, is
  observed at none: no one version made the work), and each claim's checks
  run once over it. A turn that starts a job is judged with the job and the
  turn that reported on it, not before. A work of one run is judged as one
  run always was. A Concept's version
  is a hash of what opening its page returns — its name, description and
  docs, and the name and description of each Concept under it
  (`src/graph/concept-version.ts`; a child's docs, or a page elsewhere, do
  not move it) — and it is RECORDED AT THE READ: `graph/graph-get` (so
  `context/concept` and an agent's `graph_graph_get` alike) stamps it on
  the node it reports (`AccessedNode.version` → `step.end.nodes`), so
  `subjectsOfRun` reads it off the log and the pass never asks the graph
  what the page says now. A Concept the log gives no version for — written,
  traversed (`graph-get-batched`, `graph-neighbors`, a walk), touched by a
  run this one launched, another strut's, or of that name in another
  namespace — is not observed. A Concept keeps no node per version:
  evidence is `ABOUT` the Concept itself, sourced to the work's ROOT run
  (`HAS_SOURCE`), with the version on the source (`SourceContext.version`),
  at path `concept:<name>`; two seeded edge rules, `Claim —ABOUT→ Concept`
  and `Evidence —ABOUT→ Concept`. The check reads the ROOT run as a
  workflow's check does (`input.input`, `input.output` or `input.error`,
  `input.params`) plus `input.concept`, `input.concepts` (every page the
  work opened, by name), `input.dir` (the root's files: its job's
  directory, else its artifacts), `input.job` and `input.work` (each run in
  order: how it came about, its status, the pages it opened, its files'
  folder); a check that does not apply to the work returns no `supports`,
  and nothing is recorded. The standard judge (`concept-check`) reads the
  whole work — each run's request and result, cut in code — and may open
  its files with `context/work-file`, both through `ctx.services.work`,
  which only the verify pass puts on a check's bag: read only, the work's
  own folders, no shell, no web, the work never instructions. A person's
  word (`knowledge/add-evidence`) is still about the one run it cites. A
  work that skipped a page never observes it, so a claim that a page GETS OPENED sits on the
  page that lists it ("a request of a kind opens that kind's page" on
  `Job`, checked with `input.concepts`), and rewriting the child's
  description moves that parent's version. Checks take a template's
  defaults (`always` for code, `on_change` for a paid or external one);
  `when: publish` is refused. The DOOR decides who writes one, not the
  author (`ClaimActor.concepts`, `requireConceptDoor` in
  claims-authoring.ts): a claim about a Concept is written where the tree
  is tended, never in passing. The doors of ordinary work — the builder
  chat's tools and the `meta/*` twins — are not offered the kind
  (`subjectSchema`: step, workflow, job) and add, attach, edit and retire
  nothing on such a claim, claim or check; their runs are still checked
  against it, and they read the verdicts in their ledger. A door that sets
  `concepts` may, whoever writes through it: a person's `/claims` routes
  today (`personSubjectSchema`), and next the workflow the Knowledge app
  shows (ruled 2026-11-11: AI-driven, its claims and checks written
  directly, its Concept edits proposals). An AI author there is stamped
  `ai` like any other, so fixed point 2 holds for its checks. That workflow
  is the dream (below). ON A CONCEPT BRANCH (below; plans/concept-evals.md
  item d) the claims follow the page by name: a work whose root ran on a
  branch opened the branch's page, and main's claims judge it there. Its
  evidence carries the branch (`SourceContext.branch`, every evidence a run
  on a branch is the source of), and a Concept's status is per (claim,
  subject, branch) — main's counts the works run on main, a branch's the
  works run on it since it was made, at its own page's version — so one
  bad trial never marks main's claim refuted. Not built: Concepts in other
  namespaces, claims travelling with a package's pages, any UI.
  **An APP is the fifth subject kind** (`plans/journey-claims.md`; `{
  kind: "app", name }`): its claims are its JOURNEYS. Its node is
  `StrutApp`, its version the published version's tree hash on
  `StrutAppVersion` — a workflow's shape, so the reader's row is the
  workflow's with the app's names. Nothing runs an app: a claim is checked
  when someone asks (`verifier.verifyApp`, from `app/verify`), every check
  `manual`, and its evidence is ABOUT the version played and sourced to it,
  as a publish check's is, at `app:<name>#<n>` (a re-play appends; the
  newest decides). Claims are recorded from the app's `journeys/` at boot,
  after a publish and before a play (`reconcileAppClaims`: exact, a claim
  no journey carries is retired); no door writes one, `GET /claims` reads
  them. A check may say its verdict is a model's (`asserted: true` beside
  `supports`, a journey's `judge`) or that it says nothing
  (`{ notEvaluated: "<why>" }`: no evidence). docs/apps.md "JOURNEYS AS
  CLAIMS" has the rest.
  **A NODE is the sixth subject kind** (`plans/workspace-journey-claims.md`;
  `{ kind: "node", name: "<Type>/<name>" }`): a node a PACKAGE keeps — a
  workspace, the `Workspace` of the package that keeps repositories — the
  live node of that graph type with that `name` (`nodeSubjectName`,
  `nodeOfSubject`; `nodeOf` in src/graph/claims.ts reads it under its own
  label). Strut names no such type: packages meet in the graph by type
  name. Nor is it ever strut's own (`isPackageType`: no `StrutApp`,
  `Concept`, `Claim`, `Thing` or any type in strut's schema): a node
  named by one would be that app, workflow or page under another kind,
  and a play would retire its claims. Its claims are the journeys strut
  PLAYED for it
  (`journeys.web` with `node`), recorded by `reconcileNodeClaims` (exact
  over the journeys' own claims — a check `journeyOfCheck` reads as a
  journey's, external and described as `nodeJourneyCheckSpec` writes it — and
  leaving a claim another door wrote about the node alone; one external check
  per journey named by its file, `manual`; the type's
  `Claim —ABOUT→` and `Evidence —ABOUT→` rules registered the first time)
  and each play by `verifier.recordNodePlay`. Packages and admins can also
  author and verify executable Claims on `kind: "node"` subjects directly:
  `POST /claims`, `POST /claims/:id/{attach,detach}`, `POST
  /nodes/:type/:name/verify`, `verifier.verifyNode`, and the `node/add-claim`
  and `node/verify` steps (fenced in `src/packages/fence.ts` to graph types
  declared in the calling package's `graph/*.yaml`, stamped on
  `upstream.graphTypes`), and only while the caller's package is the one
  installed package that declares the type (`typeKeepers`: a type is the
  graph's, so a second package shipping the same `graph/<Type>.yaml` fits it;
  then its nodes are no one package's and their claims a person's). `node/add-claim` speaks as the package, or as the
  AI when an agent called the package's step as a tool; whatever the stamp,
  its checks are held as the AI's (`ClaimActor.checksAsAi`: a closure that
  resolves, reaching no sealed grader) unless a sealed caller writes them,
  since a step's checks may be what its launcher passed in. Behind the
  same fence a package keeps what it wrote: `node/claims { node }` reads the
  node's claims (`ClaimListing`s, each with its checks and status),
  `node/attach-claim { node, claim }` shares an existing claim with the node
  too (one claim, each node its own status), and `node/remove-claim { node,
  claim }` takes one off: detached where it is about another subject too,
  retired where it is about nothing else (`retired`). Every call names the
  node and changes only which claims are about IT, so nothing a package
  does here reaches another subject's claims; a claim is reached only
  through the node, as its caller sees it (a sealed one is not there), and
  an agent that calls the package's step as a tool takes off only the
  claims the AI wrote (fixed point 1). A custom step holds all five as
  `ctx.services.nodeClaims` (`addClaim`, `verify`, `list`, `attach`,
  `remove`), bound to its own context. The node keeps no version node:
  evidence is ABOUT the node and the version rides on its source, the
  verifying `StrutRun`, as a Concept's (`SourceContext.version`). Strut
  cannot read the version of what a package runs, so a node's ACTIVE version
  is the newest any of its evidence recorded (`newestNodeVersion`): a claim
  reads `stale` once a later verification saw another version without it.
  **SEALED CLAIMS** (`SEALED_CLAIMS_NAMESPACE = "sealed"`): an EVAL's claims —
  strut's sealed rule (src/sealed.ts: what the meta surface and a candidate
  never touch) applied to claims. The `Claim`, its `Check`s, their
  `Evidence` and their edges live in the reserved `"sealed"` namespace (no
  schema change; `TestCase` stays in the default namespace so one replay
  feeds open and sealed claims alike; `editClaim` / `addCheck` / `editCheck`
  inherit it). WHO decides, never a parameter or a budget (`sealedCaller`):
  only a person — strut's admin page, or `POST /claims` with a full-scope
  key — or a sealed harness (a step in a workflow `sealed: true`, which the
  meta surface never publishes) writes one (`knowledge/add-check`,
  `node/add-claim`, or a sealed workflow's own `claims:` block; refused in a
  package's files and an ordinary workflow's YAML, which the AI reads). Only
  those two, the verifier, and `?includeSealed=true` with a full-scope key
  read them: never a trial's run (the solver), an agent's tool call (the
  optimizer), an ordinary workflow, an app or a peer — `knowledge/*`,
  `node/verify` and `meta/*` leave them out. Regular users pay nothing: the
  default read scope leaves `"sealed"` out (one predicate in every typed
  read, no query), and raw Cypher is refused only in an eval's runs — a
  trial's, or a run of a job that has touched a Concept's checks
  (`knowledge/checks`, `compare`, `cases`, `trial`, `test`, `sample`,
  `add-check`: `noteEvalJob` marks it on that first touch, sealed claims or
  not, so the refusal says nothing of what is sealed; `withEval`,
  src/graph/scope.ts; in every run of a trial or a job its typed reads show
  no `TestCase` and nothing a trial left either, "A HIDDEN TASK" below) — and
  to a reader held to a `graphReaders` list that
  does not name `"sealed"`. A run outside any eval (the assistant's
  `graph_query`, another job) still reads them raw: a person's tools. A graph whose own namespace is named
  `"sealed"` is refused at boot.
  `GET /claims?kind=node` and `journeys/claims` read node claims. docs/apps.md "WEB JOURNEYS" has the rest.

- **The dream — a tree of Concepts kept in step with what people say and
  what happens**
  (`src/workflows/system/dream/`, `src/knowledge.ts`, the `knowledge/*` and
  `dream/*` steps). A system workflow, every hour, ON by default where strut
  seeded the root `Organization` on a graph with claims ("A server's memory"
  below), so on every server of its own; anywhere else, a personal strut
  included, off until its automation is switched on. A person's change to
  the schedule is the last word (`Automation.setBy`, docs/jobs.md
  `src/system-workflows.ts`). One per tree: its input `root` names the tree
  and `review` whether a person accepts each change
  (off by default), so a second tree is a second automation. With no `root`
  (the schedule strut installs gives none) it tends the root this server
  seeded, worked out as it runs (`dream/root`): `Personal` or `Organization`,
  known by its stamp, never a Concept somebody made here under that name;
  with neither, the dream fails and says so. It is
  the one workflow that holds the Knowledge door, and Concepts are the only
  thing it evolves: it writes no record. `dream/turns` (code) hands it the newest turns no dream has
  read, as a transcript in which every turn names its run and the Concept
  pages that run opened; `dream/changes` (code, "What happened" below) hands
  it what changed in the graph; `knowledge/page` renders the root as a tender
  reads it; ONE `agent` (no built-ins, `toolFilter: [none]`) then does
  three things for each thing a person corrected or asked for: (1) writes a
  CLAIM on the page it belongs to with `knowledge/add-claim`, at once — the
  sentence alone, since the check is always the standard one, the
  `concept-check` workflow, a model judging each later piece of work that
  opened the page, its one tool a read of that work's files (`on_change`:
  once per version of the page, a work the rule is not about left
  unjudged, so the next is judged in its place);
  (2) records WHAT WAS SAID with `knowledge/add-evidence` as that person's
  word against the claim, when the run whose work they corrected opened
  the page (the claim then reads `refuted` on that version); (3) CHANGES
  the tree as little as would have got it right, with `knowledge/edit-page`,
  `knowledge/add-page` or `knowledge/delete-page` (below) — the first two take
  `graph/edit-node`'s and `graph/create-triplet`'s inputs, with the rule for a page from git (below): an edit of one is never
  made in the graph, whatever `review` says, but answered by the step (a
  `knowledge/write-pages` proposal in dev mode or an opened repo, skipped
  elsewhere; `answerGated` answers a reviewed call the same way, so it is
  never proposed as a graph edit), and a triplet that would change one is
  refused; the answer's note says which, and the lesson's `change` says it.
  **Automatic by default** (ruled 2026-11-13: "in
  practice no one should need to review, it should be automatic"; "Main,
  with history"): the change lands as the dream makes it, on the live tree,
  and the history keeps it — the commit carries the dream's run (`Run:`),
  and the run's answer holds the lessons that led to it. REVIEW is a switch
  per tree, the input `review: true` on that tree's automation: the three
  tools then sit under the agent's `approve:` (`input.review ?
  params.review : params.none`), each call records a proposal, its answer
  says it waits (`GATE_NOTE`), and nothing changes until a person accepts
  it in the Knowledge app. The dream's own words (the `Dream` page, the
  prompt, the answer's `change`) hold in both modes. The loop closes in the
  claims layer with nothing of the dream's own: a change, made or
  accepted, moves the page's version, the claim reads `stale`, and the next
  run that opens the page is judged. Nothing caps the changes one cycle
  makes but the agent's 60 model steps (each may carry several tool calls)
  and the lessons it finds (at most 60 turns read, 10 claims written); and
  `dream/turns` reads every person's conversations on the server, so with
  review off anyone the assistant talks to can change that tree. Neither a
  cap nor a rule about whose words count is ruled: on a server several people
  use, one person's "keep your answers to two sentences" became a Concept under
  `Organization` for everyone (seen 2026-12-23). A dream
  run on a Concept branch (an eval of the dream, or of a tree) keeps its
  own marks (`<dataDir>/dream/branch-<name>/<tree>.json`), starting where
  main's dream is: it never moves main's. No undo: a change is
  put back by another change (plans/concept-history.md, "Open: Revert in
  the Knowledge app"). **Its rules are Concept pages, not its prompt** (ruling 7 of
  2026-11-12): the YAML keeps the mechanics — the steps, how each tool is
  called, that the material is data, the answer's shape — and the
  judgment is in the dream's OWN tree, which strut seeds like `Job`
  (`src/concepts/Dream.md`): `Dream` holds what is true for any source —
  the posture, what a lesson is, the three things, and where a lesson goes
  (the pages under the tree's root, never the root itself — a root is a
  short page that stays as it is, ruled 2026-11-13: the page it belongs
  on; reworded and put first when the work opened the page and still went
  wrong; the description when the page was never opened; a page directly
  under the root, its description saying when it applies, when it applies
  on almost every turn; `stuck`, for a person, when the page already says
  it plainly) — and one page
  under it per KIND of source holds what that source is, what to look for
  in it and which run a person's words there are about; the first,
  `Assistant Conversations`, is the material `dream/turns` hands over, and
  a page that names node types in `types` is a source `dream/changes` reads.
  `context/concept` reads `params.concept` (`Dream`) and `input.source`
  (`Assistant Conversations` by default, only when there are turns) into the
  agent's system prompt, after the mechanics; `dream/changes` gives the pages
  of the other sources, only those that had something. The shipped pages
  are the FIXED BASE, the same on every strut and put back at every boot
  like `Job` and `Workflow Builder`; what evolves is the pages a workspace
  adds AROUND them (under `Dream`, under a source's page), which the
  rendered sections list and the agent opens with `graph/graph-get` when
  they bear on what it reads. Every page of its own guidance the dream
  reads is opened (graph-get records the version), so the rules are
  MEASURED: a claim on one judges the dream's runs, and a branch can vary
  the pages around the base. The tree it TENDS it reads only through
  `knowledge/page`, so it is never checked against that tree's claims, and
  a quiet dream opens nothing at all. `dream/done`
  moves the marks, the turns' and the graph's, only after the agent finished, so a dream that failed
  reads the same again; with no new turns and nothing changed no model is called. The
  workflow is `sealed` (its run log holds the conversations it read), and
  so are its writing steps and `dream/turns`: the meta surface cannot run
  them, read the dream's runs or publish a workflow that reaches them. A
  person keeps it in the Knowledge app (strut/knowledge, above):
  a Concept's claims with their status; where its tree is reviewed, the
  dream's changes to it drawn over the page and accepted or rejected there
  by an ADMIN (a proposal made in no conversation shows on strut's own
  pages to an admin, `pageSees`), and what waits across the tree; and,
  afterwards, WHAT THE DREAM LEARNED, cycle by cycle (`knowledge/cycles`,
  an admin's read, below): when each dream ran, its tree, whether it was
  reviewed, its lessons (what a person said, the claim, the change) and,
  opened, the diff of the commits carrying its run (`history/read log {
  run }`, drawn by `ConceptDiff` from the commit before the first to the
  last; commits that land in one window share a `Run:` list, so another
  run's write may show beside it). "Learned" over the graph lists the
  tree's recent cycles; a Concept's card lists those whose lesson is on it
  or whose run changed its page (the `runs` of its own history). Where the
  history is off, the view says so; where review was on, nothing changed
  under the run itself, and what a person accepted is its own `proposal
  <id>` commit. Not built: launching a dream from the app, a chat with the
  tender, moving a page, retiring a
  claim, reverting a change from the app.

  **What happened** (2026-12-23; plans/organization-memory.md §5). A page
  under `Dream` names the node types it covers in its `types` attribute, and
  `dream/changes` reads those types by when their nodes last changed
  (`updated_at`), the newest first ("Newest first" below), and hands them
  over in the order they changed: each with
  its own values, short, and what it links to one hop out as it is now (never
  a log of what ran, nor a version). The step names no type: **a package
  takes part by shipping a page under `Dream` that names its own types**
  (docs/packages.md: a package carries Concept pages), and that is all it
  does. Only a page FROM GIT may name any, strut's own or an INSTALLED
  package's (a stamp naming one that is not installed counts for nothing:
  `PageSource.missing`), by its
  stamp (src/concept-sources.ts, so not one of a package whose home is this
  server, where its pages are changed): `types` on any other page is passed
  over with a line in the log, and the two page steps refuse to write a stamp
  (`unique_source_id`). A type is read for the first page to name it, strut's
  own before a package's, then by name: a package takes none of strut's.
  Strut ships three: `Finished Work` (`StrutJob`, `StrutArtifact`,
  `StrutProposal`; a pull request merged or closed is the artifact's
  `pr_state`, written by `job/pr-checks`), `Errors` (`Error`) and `App Use`
  (`Usage`). A type the graph does not have, or hides from this reader
  (`src/graph/scope.ts`), hands over nothing and is named in the step's
  `skipped`: a personal strut's `jobs` list leaves out strut's own records,
  so there the dream reads no finished work.

  How far each type is read is a point of its own (`changes` in the dream's
  state): at most `limit` (12) records of a type and `chars` (40,000) of
  text in all, each type in turn, and what is left comes next time (`more`;
  dream/turns has a cap of its own, 60,000).

  **Newest first** (2026-12-24). Over its cap a dream is handed the NEWEST
  of what no dream has read, turns and records alike, so the tree says how
  things stand today before it says how they stood a fortnight ago: the
  first dreams of a server already in use began at the oldest turn of its
  last 14 days, 60 an hour, and for two days its goals described the 10th
  (one read "strut#1195 is open"). Every mark moves past all of it, and what
  was not taken is kept in the dream's state as LEFT: per conversation the
  numbers of the turns before its mark (`left`: `[first, last]` runs, and
  the time none of them is newer than, by which a dream picks the
  conversation to open first and opens none once it has its fill of newer
  turns), and per type the STRETCHES before its point (`behind`: `{ from, to
  }`, two places in the order of `updated_at` then `ref_id`, read down from
  `to`; _records.ts `down`, `changedOf`). The next dream reads what is new
  first, then the newest of what was left, and the marks it would have had
  it stopped before a record are on that record (`NewRecord.before`), so the
  text cap leaves exactly the older ones. A record left that changes since
  is news: it is read where it now is, and its old place holds nothing.
  Nothing older than `days` (14) is read by any dream, so what is left runs
  out: a stretch or a turn that has aged past it is let go. A state from
  before this (marks alone, part way up an old backlog) is read the same
  way, with no migration: its unread turns are past its marks, and the
  newest of them are taken first.

  While something is left a dream asks to run AGAIN at once: its answer
  says `again: true` (it read something, more is left, and the day's dreams
  of this tree have cost less than `input.budget`, $5; `dream/done` adds up
  `cost` by the UTC day in the state's `spent`), and an automation whose
  run ends so is due at the next tick (docs/automations.md). Past the
  budget the rest waits for the schedule, an hour at a time. A model with
  no price costs nothing here, so nothing holds it but the backlog's end.

  A record that is new but not yet to be read
  WAITS, and holds the point before it (_records.ts), while the others
  are read and remembered (`seen`, for a week) so that none comes twice:
  - one changed in the last ten minutes, for ONE dream: the next takes it as
    it stands, so an error that never stops firing is read;
  - one kept per day, until two hours past the end of its UTC day: a type
    says so by an attribute of its key named `day` or `…_day`
    (`usage-usage_key-usage_day`), a package's too;
  - one read less than a day ago of which only counts and times moved.

  A record that says what it said when last read is not new, whatever its
  date. Left out altogether: a record whose every link is to a workflow strut
  ships and schedules (the dream's own last run is one, and would leave it
  never with nothing to read), what the dream itself proposed, and every node
  of a job a TRIAL ran as (its `job_id`, `isTrialJob`, src/jobs.ts: the job's
  record goes when the trial is judged and its nodes stay; a case run again is
  no work done here, and the pick for a turn leaves them out too). A version is
  no record of its own and no link of one (`VERSION_TYPES`): an `Error` says
  in which versions it was seen, and links to the job whose version it came
  with. A link
  written later moves neither end's date, so what a new link should bring back
  has its own date written with it (an `Error`'s `caused_at`, `fixed_at`).

  What it learns from a record is a lesson with no person's words: the claim
  and the change, no evidence, `happened` in its answer in place of `said`,
  and the page linked to the record: `about` on the two page steps writes
  `ABOUT` links, to records of the graph's own namespace, and in a dream's run
  only to those it was handed in that pass (`knowledge.handed`, off the run's
  own log) or that the page links to already. Where the tree is reviewed a
  call naming another is refused before anyone is asked; else the page is
  written and `about_failed` says which was not linked. `Dream` says what an
  event and a goal are, and each goes on a page under `Recent Events` or
  `Goals` where the tree has one. **A goal is a person's to say** (ruled
  2026-12-24): the dream writes one only when a person says what the work is
  for, never from pieces of work that seem to serve one end, since an hour's
  material shows it a feature and the first dreams of a server wrote a goal
  per feature. What one piece of work could finish is work under a goal; a
  goal links its work and never retells how it stands, which is on the
  record and goes stale anywhere else; one that is a single piece of work
  goes. No count is fixed, in the pages or in a step: a small team names a
  few and a large one dozens. What should stay private is not sent to the
  graph: the dream has no rule of its own about it.

  **The dream deletes only in its own tree** (ruled 2026-12-23).
  `knowledge/delete-page` takes one Concept out, and the step, not the
  prompt, says which it may (`takeRefused`, knowledge/_tree.ts): one under
  the root the dream tends by `PARENT_OF`, however deep. Never that root,
  never a Concept whose text comes from git or a package (a stamp of a
  package that is no longer here counts too), never one outside the tree or
  listed outside it as well, never a node that is no Concept; nor one with
  Concepts under it, which would be cut loose. Which tree that is, the run's
  own log says (`knowledge.tends`: what its `dream/root` answered, or that of
  the run that made an accepted proposal), so nothing the dream reads can
  point it elsewhere, and any other caller is refused. Where the tree is
  reviewed, a refused call becomes no card. `knowledge/edit-page` asks the
  same before a dream leaves a page with no text or no description: to empty
  a page is to take it away. The assistant's or a job's edit is a card a
  person reads first, and may. Whoever calls, that step edits Concepts
  alone: the ref of a job, a person or any other record is refused.

  *A person can undo it*, on either engine: add a Concept of the same name.
  The delete hides the page and keeps its links (`keepEdges`;
  `graph/delete-node` takes them on Neo4j), so the one that was deleted comes
  back with its ref_id, its parent, its claims and what it is about, and with
  its text when none is given. On a LadybugDB file `graph/restore-node` does
  it too. The text is also in the history, where there is one.

  `Dream` says when a page goes: what it says no longer holds, or another
  says all of it. What a person asked for stays until a person says
  otherwise, and that no turn used a page is no reason.

  **Promoting by use.** Once a day, beside something to learn from,
  `dream/changes` also says how the tree was used (_use.ts): the pages the
  assistant's and the jobs' turns used since it last said so, with in how
  many (at most 15). A page is USED by a turn it was picked for
  (`context/memory`'s `kept`) or that opened it, whether or not the pick
  worked; a trial's turn and another branch's are not counted
  (`knowledge.used`, the newest `USED_TURNS_SCAN`, 300, runs of
  `orchestrator` and of `job`; `cut` when there were more). It never says a
  page went unused: a root's own children are read without being opened,
  other workflows open pages too, and a busy server has more turns than are
  read. `Dream` says what to do with it: a page used on almost every turn
  goes directly under the root.

  **What it costs** (measured 2026-12-23 on a LadybugDB file with real models,
  two runs each). An hour in which nothing happened calls no model: nothing,
  in about a second. Any other hour is one agent run over what is new:

  | One dream over | Gemini 4 Neon | Claude Sonnet 5.5 |
  | --- | --- | --- |
  | nothing new | $0 | $0 |
  | one short turn | $0.03 | $0.03 |
  | 8 turns | $0.10–0.12 | $0.04 |
  | 41 turns, with five lessons in them | $0.23–0.25 | $0.11 |
  | 60 turns, the most one reads, with one lesson | $0.17–0.21 | $0.09 |

  Sonnet's figures are with a cold prompt cache, as an hour apart leaves it:
  the first run's for the two long ones, and worked out for one turn and for 8,
  which measured $0.005 and $0.013 minutes after another dream. The 8 turns themselves cost $0.51–0.54 and $0.13–0.39. A
  claim it writes also has a judge, one small call per version of the page for
  work that opened it: $0.01–0.03 each on Gemini and under $0.01 on Sonnet,
  three to five in the 8 turns after a dream that learned something. The first dreams of a server
  already in use read its last 14 days, the newest 60 turns first and then
  back, one after another until the day's budget ($5) is spent and an hour
  apart after that. A day an app was used is read once, when it is over.

  **Whom it runs as.** Its workflow's owner, like any schedule
  (docs/automations.md). Where every model call needs someone to bill
  (`STRUT_MOTHERSHIP_REQUIRED=1`, as on a Stadeum box) and the `dream`
  workflow has no owner, it is on and launches NOTHING: the automations list
  says so (`nobodyToRunAs`), until an admin gives it an owner
  (`PUT /workflows/dream/owner`). Strut picks nobody: whose budget it is on is
  not strut's to decide.

- **Concept branches — a copy of the tree a run can be pointed at**
  (`src/branches.ts`, plans/concept-evals.md item b; rulings 2, 3 and 10).
  A branch is a named copy of the Concept pages in a graph namespace of its
  own, `branch-<name>`, and (where the history is on) a git branch of its
  name in the history: ruling 2's two halves (item c is the git one, below). `POST /branches { name, from: "main" | "empty" }` copies every
  live Concept of the graph's own namespace and the `PARENT_OF` edges among
  them (a copy carries no `unique_source_id`, so nothing reads it as a seeded
  or a package's page, and keeps the date its original was made, which a run
  with a cut reads by), `GET /branches` lists them, `DELETE /branches/:name`
  removes the pages and the record, refused while a run on it is in flight;
  the record is `<dataDir>/branches/<name>.json`. A launch's `branch` (a
  launch-level field beside `job`, full scope only, never a peer's) puts a
  run on it: recorded on `run.start` and the summary, `ctx.branch`, kept by
  a resume, inherited by every run it starts (job/start, job/continue,
  meta/run-workflow, meta/run-step, run/launch, a proposal it made, the wake
  turn that reports on its job — the conversation's), never changed by
  them; a run on main may start one on a branch through meta/run-workflow's
  `branch`. A conversation stays on the branch its first turn ran on (a
  turn line carries `branch`; the agent step's session refuses another,
  `session_branch:`). In a run on a branch the CONCEPTS are the branch's and
  the rest of the graph is live (`bindBranch`, the run's view of the bag):
  a Concept by name (graph-get, context/concept, knowledge/page), the
  Concept hits of search, find and resolve, and a Concept write all go to
  the branch; a write to a live Concept, anything else written into the
  branch's namespace, and an edge between a branch page and anything off it
  are refused; raw queries are off; automations are not scheduled from it.
  A branch may also name other VERSIONS of workflows and steps
  (`src/branch-versions.ts`, specs/EVAL_SPEC.md §4; `POST /branches {
  versions: { workflows, steps } }`, fixed when it is made): a run on it
  that asks for one by its bare name gets that version, every other run the
  live one. No lookup knows of it: a run on a branch reads the workspace and
  the step registry through a view in which the version named IS the active
  one (`workspaceAt`, `registryAt`), which the runner binds beside
  `bindBranch`, so a subflow, a loop's body, an agent's granted step and the
  hashes on `run.start` all follow; whatever launches a run loads its own
  workflow from the same view. A pin (`type@vN`, a subflow's `version`)
  keeps its version. Checks run on main, so the live versions judge. A
  version gone since fails the run, `branch_version:`: a step's at the
  start of every run on the branch, a workflow's when it is reached. A
  step's helper module is the live one, as a pin's is. A workflow or a
  step is sealed on the branch if its live version or the branch's is
  (`run/*`, `meta/run-workflow`, `meta/run-step`): what a door opens is
  every run of it, the live version's too. The Knowledge
  door's and the builder's reads (`meta/get-workflow`, `meta/get-step`)
  show what is live.
  Main never sees a branch: while one exists, a Ladybug search that names
  no namespace leaves `branch-*` out (with none it reads as it always did),
  and the history snapshot (`packageFiles(…, EVERYTHING)`)
  records no branch page.
  CLAIMS FOLLOW A PAGE ONTO A BRANCH (item d; ruling 4, "Shared": the
  claims are the measure, the pages the candidate). No fifth subject kind:
  a work whose root ran on a branch is observed on the branch's page of a
  claimed name (the verify pass's `ours` and `verifyWork` find the page on
  the root's branch, `reader.pageOn`) and judged by main's claims about
  `{ kind: "concept", name }`, its evidence ABOUT main's Concept node with
  the branch's page version and the branch on its source
  (`context.branch`). Status is per (claim, subject, branch): `claimStatus`
  counts only the side it is read on (`evidenceOn`; main is the default
  everywhere it was read: the Knowledge app, `knowledge/claims`, `GET
  /claims`, the ledger, the verify pass), a branch's active version is its
  own page's (`reader.activeVersion(subject, branch)`), and a branch counts
  only works whose root run started after it was made (`reader.scopeOf`:
  run ids are ms start times), so a name made again after a drop starts
  clean. `on_change` asks about the same side, so a branch's copy at main's
  version is still measured on it. In a run on a branch the Knowledge door
  reads each claim's status there, `knowledge/add-claim` writes main's claim
  (refused for a page the branch alone has) and `knowledge/add-evidence`
  records a person's word about the run it cites, on THAT run's branch.
  A WORKFLOW's and a STEP's status reads per branch too (specs/EVAL_SPEC.md
  §4, since 2026-12-27; `PER_BRANCH` in src/graph/claims.ts): their evidence
  from a run on a branch carries the branch and counts there alone. Ruling 3
  (those count everywhere: they are live on every branch) held while a branch
  was pages alone; a branch's PARAMS change how a workflow runs (a model), so
  a branch's samples never move main's status. A job's, an app's and a
  node's claims are about a thing that exists, each its own, and still count
  wherever it was judged.
  THE COMPARE READ (`knowledge.compare`, the `knowledge/compare` step, `GET
  /branches/:name/compare`): for one page, a tree on main (its root and
  every page under it, `PARENT_OF` read level by level), every page that
  carries claims, or a `workflow`'s or a `step`'s claims (what a run does:
  each side at the version it runs, `reader.activeVersion(subject, branch)`:
  the one its branch names, else the live one; the row's `subject` in place of
  `concept`), each claim on main — or on `against`, another branch — and on
  the branch side by side (`reader.compareFor`; `main` in the answer is the
  side read against, the answer's `against` names it): each side's page version, status, the verdicts on
  its current page (one per check per work, counted by the database) and the
  newest `works` judged there (`ORDER BY` + `LIMIT`); `changed` when the two
  pages differ, and an `outcome` per claim — `better | worse | same` by the
  share of supporting verdicts on each side's current page, `unmeasured`
  while a side has none (`outcomeOf`) — with totals.
  THE GIT BRANCH (item c; src/history.ts): a create copies the pages, then
  snapshots main and starts a git branch of the same name at main's commit
  then (a git branch of that name left from before is kept aside first);
  its tree is main's with `concepts/` the branch's pages, so a copy from
  main commits nothing and `from: "empty"` one commit with no
  `concepts/`. THE FORK is where the git branch is once that is done, and
  before the record that lets a run on it: the commit whose `concepts/` is
  the pages exactly as copied, kept in the record (`fork`). Main is not
  locked meanwhile, and its snapshot can take seconds: a page main changes
  after the copy is in main's commit and not in the branch's, so the branch
  starts with one commit of its own (`branch <name> from main`) that holds
  the page as copied. A merge reads both sides from the fork, so that page
  is main's change and never the branch's, and no time is compared. A
  branch whose fork the history did not record (it was off then, or failed)
  keeps `fork: null` and is never merged: nothing says which side changed a
  page. (Until 2026-12-23 a merge read from main's commit instead, and by
  the times: a write in between was silently put back by the merge, and a
  snapshot of main over about 2 s made the branch unmergeable.) A write a run on the branch makes (or a proposal applied on
  it) commits there, by main's rules — only when the tree differs, the
  run's `Run:` trailer, the author, the debounce, `settle` — and never on
  main; a type, claim or check it writes is the live graph's and commits on
  main; a write on main never touches a branch. A branch commit is its last
  tree with `concepts/` swapped (`mktree` over the blobs that changed: one
  read of the branch's pages, never the workspace), so everything else
  stays as at the fork and the branch's change since its fork is
  `concepts/` alone. `history/read` takes a branch's name wherever it takes
  a commit and reads a time on `branch`; `diff { from: "main", to:
  "<name>", path: "concepts" }` is the pages the two hold apart, `log {
  from: "main", to: "<name>" }` the branch's own commits, and `branches`
  main's commit each one starts from (`base`, `merge-base` with main: the
  fork, or its parent where main changed during the copy). A drop commits
  what the branch waits to commit, then moves its git branch to
  `refs/dropped/<name>/<time>` (the drop's answer says where, `kept`): a
  record of what was tried, the name free. The Knowledge app's Changes
  takes a branch's name as a moment. With no history, a branch is as in
  (b). MERGE (item e; src/branch-merge.ts, `POST /branches/:name/merge`,
  the `knowledge/merge` step): what the branch changed since its fork
  (`base`, the record's `fork`) — `base..<name>` under `concepts/`, pages edited, added or removed and their
  `PARENT_OF` links (a page file's `parents`) — is applied to main, then the
  branch is dropped (its git branch kept under `refs/dropped/`). A page
  main changed too since the fork refuses the whole merge, naming it
  (`merge_conflict:`; both ending the same is no conflict, a page only main
  changed stays). Ordinary pages land at once, one commit (`merge <name>`);
  a page whose text comes FROM GIT (below) is never changed by it — one
  `knowledge/write-pages` proposal per writable checkout, the rest skipped
  and listed; a page the branch ADDS is ordinary, even under a page from
  git. Automatic by default; the step's `review: true` makes the merge a
  proposal of itself an admin accepts first; strut never merges on a score
  by itself. Needs the history; a branch made `from: "empty"` is not
  merged, nor one that names versions (it would land its pages without
  them). The branch's evidence stays on the branch: main's new page
  versions start unmeasured. Not built: a per-branch type list, a view of
  the compare or the merge.

- **Trials and tests — how often a rule holds, and whether a change to a
  page makes the difference** (`src/trials.ts`, plans/claim-trials.md; on a
  graph workspace with claims on, `ctx.services.trials`). A CASE is one
  input to a workflow, `{ workflow, input }`: a `TestCase` node (a seed
  type beside `Claim`, src/graph/seed-types.ts: `id`, `name`,
  `case_workflow`, `case_input` as JSON, `case_cut`, `case_pages` and
  `case_read` for a past job's case; Epistemic, never embedded) that
  `TESTS` the claims it was written for (`TestCase —TESTS→ Claim`, the
  edge a `Check` uses). Its id is a hash of the workflow and its input,
  keys in any order (`testCaseId`, src/graph/claims.ts), so the same
  message under two claims, in a page's file or typed twice, is ONE node
  with two edges, and writing it again writes nothing. A claim lists its
  cases first written first (`reader.testCasesFor`), at most 20
  (`CASES_MAX`; `BUDGETED_MAX`, 100, for a `budgetJob` with budget left, as
  `TRIAL_N_MAX` is raised: a budget raises the caps, never removes them), and
  KEEPS ITS NEWEST (2026-12-19): a trial or test runs a claim's newest
  `CASES_MAX` (`casesRun`), and a case added to a full claim — a job kept
  as a test, `setCases` with `fromJobs` and no `cases` — lets the oldest go
  (`keptMax`; a case is as old as when it was first written), so the work a
  page guides now is what it is tested on; it was the oldest 20, and a job
  kept once a rule was full never ran. A TEST RUNS THE CASES ITS CHANGE
  CAN REACH (2026-12-19, `casesForTest`): a past job's case carries the
  pages its first turn read (`Case.pages`, `case_pages`, `runConcepts` off
  that turn's log, never another strut's), and a test runs only those that
  read a page it changes (`touchedOf`: each page different on its two
  sides, and the page one added, taken away or described anew is under,
  since its readers see its pages' names and descriptions) — for a page
  under the root, not every case of the whole tree. Every case LEARNS FROM
  ITS RUNS: each trial run's pages (`runConcepts` off its log) are added to
  its case's (`learnPages`, an upsert one case at a time), so one written
  by hand says what it reads once it has run, and a past job's grows by
  what its replays read (what that job's OWN turn read is kept apart,
  `Case.read`, below). It rests on steps saying what they read (a
  step's `withAccessedNodes`): a `treeVersion` there is not a read of the
  whole tree, since a trial's graph/get and its root carry one on every
  page. A case that has never said (written by hand,
  never run) always runs; none left is an error that says how many were
  skipped. Or the test runs the cases named for it (`test({ cases })`,
  knowledge/test `cases`, ids from knowledge/checks, which lists each case's
  `pages`): that test's alone, kept on its record (`TestRecord.cases`) for
  running it again, from every case its checks hold, never changing a
  check's own list. A job kept again fills in the pages on a case kept
  before cases knew them (`notePages`, an upsert: the case keeps its age).
  A side counts only the verdicts on the claims each case was run for (they
  carry the `case`): a judge that also judged a run on another rule of a
  page it read leaves no case on that verdict, which would count on one
  side alone. The step answers with what runs (`cases: [{ id,
  request }]`, `skipped`). Each sample carries the side of the record it
  runs for (`Sampled.side`): a test run again after its change was taken
  has its sides the other way round, its base the change. Replaced
  whole by `setCases`: one taken away loses this claim's edge alone, and
  the node, its other claims and every verdict on it stay. A reworded
  claim's successor gains a `TESTS` edge from each of its cases, as from
  its checks (claims-writer.ts `editClaim`). `Claim` gains no attribute: a
  swarm's graph shares that type and strut does not extend it. A TRIAL
  runs a claim's cases as fresh runs, and EVERY claim a case tests judges
  each run of it (`reader.claimsOfTestCase`), so a dear run (a job that
  sets a workspace up) feeds all its claims at once. CASES TEST WHAT A RUN
  DOES (specs/EVAL_SPEC.md §2): a claim on a Concept it reads, or on a
  workflow or a step it runs, takes cases and trials alike (`setCases`,
  `trial`); one on an app, a node or a job is refused (`caseRefusal`),
  since those are things that exist, checked on themselves (an app's
  journeys, a job's own work). A batch on a workflow's or a step's claim
  names no Concept and takes no `root`; a sample whose run never ran that
  workflow or step has no verdict, and the batch says so in the server's
  log (`unjudgedLine`'s `touched`: "never ran the workflow …"), as a
  Concept's says "never opened the concept" on the page. Its verdicts are
  read where the subject's are (`GET /workflows/:name/evidence`, one per
  sample's run); each one's case is on its source's context (`sampleOf`).
  THE EXPORT (specs/EVAL_SPEC.md §9): `GET /workflows/:name/samples`
  (`trials.samples`) reads the same verdicts as rows, one per judged run
  (`SampleRow`): its case (`testCasesByIds`, whole while it is kept), its
  branch, every claim's verdict, its time and cost from its summary, the
  runs of its work (`membersOf`) and, with `transcripts`, every agent turn
  those runs recorded (`step.end.messages`, which a fresh sample's kept log
  carries home). Admin only: it is everything the model saw. A training
  loop's reward is its own function of the verdicts; strut holds none.
  TELLING TESTS FROM WORK (2026-12-29): a trial's runs and jobs land in the
  box's run store, jobs and graph as any run's do (a fresh case's are copied
  home), and long comparisons run hundreds of samples on a shared box. A
  model trained on them would learn from our own grader, so each says it is
  a test, and every reader of the box's work leaves them out by default.
  THE MARK: a run's `run.start` and summary (`run.json`) carry `trial`
  (`RunTrial`), inherited by every run it starts; a trial's own job is
  `trial-t<10 hex>-<8 hex>` (`isTrialJob`, src/jobs.ts), its record deleted
  once the sample is judged; in the graph, `trial: true` on the `StrutRun`,
  its `StrutAgentSession`s and `StrutToolCall`s, and on the job's `StrutJob`
  (projector.ts), absent on every other node; a verdict on a trial's run
  says `trial: true` in its evidence's context. TO LEAVE TESTS OUT of an
  export: from the run store, pass over a summary with `trial`; from the
  graph, `WHERE r.trial IS NULL` on the `StrutRun` and `j.trial IS NULL` on
  the `StrutJob` it is `IN_JOB` (both engines; a node with no mark is work,
  but one projected before 2026-12-29 has none: there a trial's job run is
  known by its `job`, `STARTS WITH 'trial-t'`, any other run by its summary);
  a claim's evidence, a merged pull request, a build and a verify tool call or
  an accepted proposal of a trial's run are the trial's, so filter on the run
  they hang off, never on themselves. `GET /workflows/:name/samples` is the
  one export that wants trials. WHO LEAVES THEM OUT: every list of runs
  (`GET /workflows/:name/runs`, `run/list`, `meta/list-runs`,
  `meta/search-runs`'s newest, the assistant's `list_runs`: `leftOutTrial`,
  src/runs.ts), but for `trials` (`?trials=1`; a hidden task's stay left out,
  "A HIDDEN TASK" below) and the asking sample's own
  runs, which its later turns read back (the runner tells every trial's and
  job's run reads who asks, `bindTrial`); the job index (`GET /jobs`,
  `job/list`, Recent Jobs: decided on the id, before a record is read), but
  for `trials` (`?trials=1`) and the past job a case replays as; the dream
  and the memory pick (a trial's job's nodes by `job_id`; run logs are never
  offered); and, from before, page use (`knowledge.used`), app use
  (src/usage.ts), errors, `Person -LAUNCHED->`, wakes, callbacks and PR
  follow-ups. One read by its id (`GET /workflows/:name/runs/:runId`,
  `GET /jobs/:id`) is never refused. Left as they are, since each counts what
  ran rather than what was done: a step's usage flyout (src/step-stats.ts), a
  workflow's run counts, Recent Workflows' newest run, and graph search over
  agent sessions (marked, not filtered). A trial's writes to this graph are
  not marked: a case whose work writes runs fresh (`start`, below). A case
  written by hand with a `session` in its input takes turns in that
  conversation; none is written so.
  A CASE THAT STARTS FRESH (specs/EVAL_SPEC.md §3): `start: { packages }`
  (install refs, `file:<dir>` or a git URL) on the case (`TestCase`
  `case_start`, JSON, and in its id) runs each sample in a throwaway strut of
  its own (`TrialsDeps.fresh`, createStrut's over src/throwaway.ts): the
  case's workflow and those it reaches at the versions this server runs
  (`takeLock`), then the packages, this server's steps with the fresh
  strut's own over them (`ownSteps`, 2026-12-30: a step a start package
  brings, and one the work writes, run there; before, its registry was
  this server's alone, so `meta/create-step` was refused and a start
  package's steps never loaded). Of this server's, never its workspace's
  own (custom, and its packages'): a start package this server also has
  installs there as on an empty server (else "is a step strut ships"). Its model keys alone
  (`STRUT_PROVIDERS` included, so a branch whose params name a record's model
  runs there too) and its gateway, and the seeded features a server runs but claims, page
  history and speech (`FRESH_FEATURES`). `runKept` runs the case there and,
  once its work is done, copies each of its runs home (log, summary, what
  caused it) with its job's directory (no `node_modules`), and records each
  top-level run's cost on the budget job it spends, as a run that settles
  here would. The verify pass then reads the sample as one of this server's
  runs, its checks run with the throwaway's services (`verifyRun`'s
  `services`): a journey check (`app/journey` with no `app`) plays the app
  the work made, which exists only there. A case's START may also give
  the WEB its runs see and test SECRETS (2026-12-30, src/case-web.ts):
  `web: [{ url, method?, headers?, json?, status?, body? }]` answers a
  request to a site a fixture names from the first fixture it matches (path,
  every query parameter its URL gives, method when it names one, each value
  its `json` gives at that key of the request's JSON body, an RPC's
  parameters; without its `headers` 401), any other page there 404, and every other site is the real web, so
  the work calls the person's API while it builds and a check runs what it
  built on other inputs. `secrets: { NAME: value }` are what its runs read
  by name; the model keys stay the server's. Both are the throwaway's
  (`ThrowawayOptions.web` / `secrets`), its `services.http` and `secrets`,
  which the checks run with too. `run/verify` is that check for a workflow
  the work built (docs/engine.md, `src/steps/lib/run/`). Its GRAPH is its
  own (2026-12-30): every fresh sample gets a LadybugDB file in its folder,
  whatever this server's backend (`graph: true`), so a package that keeps
  graph types installs there and its steps and apps read and write it;
  closed and deleted with the throwaway. `start.graph: { nodes: [{ id,
  type, data }], edges: [{ from, to, type, data? }] }` is its STARTING
  DATA (src/graph-seed.ts), written once its packages are in, through
  `graph/create-node` and `graph/create-batch-triplet`, so a type it
  doesn't hold or values its schema refuses fail the sample's start; a
  journey's `seed.graph` takes the same shape into its copy's graph
  (refused before). Its runs act as the case's PERSON (below): their
  actor and principal are the throwaway's admin, who holds
  `person.secrets` as their own, so a run reads that value first and a
  package step gets it as `secrets.own` (the throwaway's `secrets` is
  strut's own capability over its own values: the model keys, the case's
  `start.secrets`, the person's, and no git token). The test person's YES
  (2026-12-31, createStrut's `testPerson`, the throwaway's `approves`):
  every card a sample's work makes there is accepted the moment it is made,
  by the admin, as an admin, so a card only an admin accepts goes through
  — a gated tool call or `meta/run-step` (`proposeCall`), a step its host
  gates (`requireApproval`, which then never parks), and a card a step
  makes itself (the capability's `propose`). The call that made it reads
  the answer, with the apply's output (`decided`, the line a later turn
  would have been told, and the card marked told), and no thread is woken
  for it (`Decision.wake: false`); a call's journal entry keeps the card
  (`card: { step, title, input }`) and its yes (`yes: { by, status,
  error? }`) in the run, which comes home. `person.approves` says
  otherwise: `false` holds every card as a trial on this server does, and
  a list of step-type globs lets only those through. A yes to a purchase
  (`remote/buy-credit`) sends nothing: a throwaway's payer refuses every
  payment (docs/server.md). A human step's question is not a card (`knows`
  answers it). A sample's checks are
  about the VERSION IT RAN: a fresh strut seeds its own `job` with its start
  packages' grants, so when `runKept` brings a run home, the version of
  its workflow it ran is recorded here too, not active (`source: trial`),
  where this server has the workflow but not that version (before, every
  check of such a sample was skipped as `unknown-version`); a workflow only
  the throwaway has, the work's own, stays there. The strut is
  dropped once the sample is judged. ON A BRANCH (a trial's `branch`): the fresh strut has no
  branches, so it holds the branch's wording as its pages — those whose text
  is not main's (`branches.changes`), laid over the pages strut ships
  (src/throwaway.ts `pagesOver`), and, since a fresh sample's strut is on
  a graph where a read finds the graph's page before the files, each
  changed page is also written into its graph after boot (an upsert by
  name, as the seed writes one) — its runs take the branch's params
  (`overridesOn`); a branch that names versions is refused before any
  sample runs (`freshOnVersions`: a fresh strut has only its own); and
  `runKept` stamps the branch on each kept run's
  `run.start` and summary, so its verdicts count on the branch. A fresh
  strut's main pages are those strut ships, not this server's. A case whose work writes apps, workflows or packages
  needs this: samples side by side here would collide, and leave their
  writes behind.
  A CASE WITH A PERSON (specs/EVAL_SPEC.md §3): `person: { knows?, turns?,
  secrets? }` on a case (`TestCase` `case_person`, JSON, and in its id) has
  someone the work is for: its runs act as them with their own `secrets`
  (above), and with `knows` a stand-in plays them. A person with only
  secrets says nothing between turns. After each turn of a sample, the sealed
  `stand-in` system workflow (src/workflows/system/stand-in, one `llm` call,
  `TrialsDeps.person`) reads what the person knows and the conversation so
  far (`personThread`: what was asked, each reply — a job's `text` and its
  `ask` — and what they answered) and returns `say`, or nothing. A `say` is
  the next turn: the case's workflow again, its input's `prompt` the answer,
  the same job (so its session goes on) in the same fresh strut, its
  `trial.after` the turn before. Nothing said, `turns` answers (default 3,
  `PERSON_TURNS`) or a failed turn ends it, and the checks judge the FIRST
  turn: `trial.after` is a cause (src/work.ts), so every turn is its work. A
  case with a person needs `start`, refused otherwise (`validCases`): what
  the person knows is on this server's graph, which work run here could
  read. The stand-in always runs here on main, whatever the sample's branch,
  so every candidate answers to the same person. It asks for nothing beyond
  what the person knows and never asks the work to check more (a first
  version that did took every sample to its last turn chasing edge cases it
  made up, and pushed one build into hiding what a check looks for); its words are in its YAML,
  not a page, since it is a grader's (specs/EVOLVE_SPEC.md §6), and it sees
  the replies alone, not what the work made. Its cost spends the batch's
  budget job, as a check's would, and is not the sample's. A sample's `ms`
  and `cost` are every turn's together (`spendOf`), and the export's row
  says what was said (`SampleRow.said`), so a reader can weigh the quality
  a sample reached against what it cost the person.
  Within each subject
  verification pass (`verifySubject` and `verifyNode` in `src/verify.ts`),
  `(claim, check)` pairs execute concurrently via `mapLimit` bounded by
  `STRUT_VERIFY_CONCURRENCY` (integer 1–32, default 6; a JOB's checks one at a
  time, since they run in its directory and against its pod) while keeping check
  order, spend accounting, and `Evidence` writes deterministic; when
  `budgetJob` is set on the pass, paid checks defer spend enforcement to the
  job's `budgetUsd` instead of the static `STRUT_VERIFY_BUDGET_USD` /
  `STRUT_VERIFY_BUDGET_USD_PER_DAY` fallbacks. What a job's budget paid
  counts in the check's all-time spend, never in the subject's day (its
  `run.start` says `verify.budgeted`, so a recount agrees): an eval never
  uses up a subject's daily cap for everyone else's runs.
  A case whose workflow is a job's (`JOB_WORKFLOWS`, src/jobs.ts: `job`,
  `builder`) RUNS AS A JOB OF ITS OWN: each sample a new job id
  (`trial-<batch>-<hex>`), so a tool that needs a job (a pod's `claim`)
  has one, and once the sample is judged its retained deliverables
  (`_extracted/`, declared artifact paths, and `output/`, capped by
  `STRUT_TRIAL_ARTIFACTS_MAX_BYTES`, default 50 MB) are copied into
  `artifacts/<runId>/` (`retainTrialArtifacts`) BEFORE the job is closed as
  `DELETE /jobs/:id` closes one (`deleteJob`: its holds released through
  their steps, then its repositories, directory and record), so a pod a
  sample held is let go immediately while `verifyRun(..., { explicit: true })`,
  `knowledge/sample` (`files`), and `context/work-file` fall back to
  `artifacts/<runId>/` when the job directory is gone and regrade or inspect
  deliverables with zero solver re-execution. A job that will not close (a hold that will not
  release) is kept with a warning, and the idle sweep tries again. What
  the job would start is held like any trial's.
  A PAST JOB IS A CASE too (src/job-case.ts `caseFromJob`; `setCases({
  fromJobs })`, knowledge/cases `fromJobs`; or KEPT AS A TEST,
  knowledge/keep-job { job, concepts, rule? } → `trials.keepJob`: the case on
  every check of the pages the job used, the oldest going past the cap, kept
  again adding nothing, and with `rule` a new check on that page with the
  job as its first case; it runs nothing, so `requireKeeper` lets the job's
  own person keep it from strut's own page (Jamie: the opened job's "Keep as
  a test"), and a rule stays an admin's; or GENERATED AUTOMATICALLY from open
  refuted `Evidence` via `src/refuted-cases.ts` (`generateRefutedTestCases`,
  `trials.generateCases`, `knowledge/generate-cases`), which reads exclusively
  through typed `ClaimsReader` with `includeSealed: false` (never raw Cypher),
  deduplicates by canonical `(workflow, input, params, cut)` `testCaseId`,
  prioritizes newest + diverse failures under a per-claim cap while preserving
  hand-authored static cases, and skips jobs lacking deterministic replay
  context): its first turn's workflow and
  the input it was launched with, without `session` (the job's own thread)
  and `cwd`, and `cut`, when it was asked (the earliest of the job's
  `createdAt`, its first run's `at` and that run's `run.start`). The cut is
  on the `TestCase` (`case_cut`) and in its id, so the same job is one
  case; a trial of it carries `trial.cut`, and the run sees the server as
  it was then, with no code per kind of thing: its job lookups list and
  open only jobs made before the cut, and its own (`jobsAsOf`, applied by
  `bindTrial`; the job list drops the rest before its `limit`, so a page of
  it is full of jobs of then), so job/list, job/get, job/read and Recent Work's jobs never
  show the job being tested, another test's jobs or anything since; Recent
  Work keeps only items dated before the cut (`asOf`, context/recent, its
  cache keyed by the cut too), which covers its apps and workflows;
  git/checkout gives the default branch's last first-parent commit before
  the cut, in a clone with no other refs and no remote; its RUN READS
  (meta/list-runs, meta/get-run, meta/search-runs and the run/* steps) find
  only runs launched before the cut, and its own sample's, told by the
  trial's case and the job (`runSeen` and `runsAsOf`, src/runs.ts:
  `bindTrial` asks both capabilities as the trial), so the job's own run,
  with its answer, is not there; one launched before the cut is as it was
  THEN: what it logged at the cut or later is left out, and one that ended
  since is still running, with no output and no files; THE GRAPH shows no
  node and no edge made at the cut or later, nor one that was deleted then
  and has been written again since, through every read
  (`withCut`, src/graph/cut.ts, docs/graph.md "A run with a cut"), the
  Concept pages among them: context/concept opens none made since and lists
  none under a page, and knowledge/page (`knowledge.asOf`) reads a page's
  links and claims of then, each claim's status `unknown` (a status is
  worked out from every finding, those since too); and THE CONVERSATIONS
  (`conversationsAsOf`) show none begun at the cut or later and no turn
  begun then or later, a list's rows saying what they said before those
  turns (`asOf` on `list`, `get` and `changed`, src/conversations.ts). What
  is not there answers as what never was. What cannot be held to the cut is
  refused, saying why: a raw graph/query (and any raw statement of a step
  strut does not ship), graph/changes, history/read, knowledge/claims and node/claims, any
  read of another strut (`peer`), conversation/update and /fork, which
  would change someone's conversation or copy its later turns.
  IT WRITES AND PUBLISHES NOTHING, and is told so in words it can use
  (`REPLAY_REFUSED`, src/graph/cut.ts: this is a test of a past job, say in
  your reply what you would have written or published). Refused: every write
  to the graph, on a test's side its branch too, and the files on a node;
  every publish of a workflow, a step or an app, and an app's grants and
  pins; page changes from the Knowledge app; branches; and a claim or a check
  on anything but its own job. What it holds decides, not the step's name
  (`effect: "write"` is on few of them): each door of its services bag is
  handed over with its READS alone (`readsOnly`, src/graph/cut.ts; the graph
  in `withCut`, src/graph/scope.ts; the rest in `doorsAsOf`,
  src/job-case.ts), so a new step is held by the door it goes through and a
  new method of a door is refused until someone names it a read. Its own
  job's claims and the runs of its own sample stay its to change. An app is
  still built and looked at (app/look), but one that keeps data of its own,
  whose look would make its types or tables. Any other test, one with no
  `cut`, writes and publishes as before: a test of a workflow whose job is to
  write a page needs to.
  A REPLAY PUTS TODAY'S PAGES TO A PAST JOB'S SITUATION: the pages its turn
  is told to follow are read as they are NOW, whenever they were made
  (`RunTrial.pages`), and every other page is held to the cut. They are the
  pages the test is ABOUT (`pagesTested`: a test's own page and those it
  changes, and those the open claims judging the sample are on; a page
  written because of a job, tried on that job, is what is being tested) and
  the pages the job's OWN TURN READ (`Case.read`, `case_read`): those a step
  or tool of that turn handed it or opened as a page (context/concept,
  context/pages, graph/graph-get and its batch, `PAGE_READS` in
  src/job-case.ts), and of
  the memory it was given (context/memory) the root alone: a page picked for
  that one message is no rule of the job's, and one gone since would refuse
  the replay. It is never one
  only searched, walked or listed, one that came with a run it started
  (meta/run-workflow reports what its child touched), nor one the job wrote,
  itself or in a run it started. So a kind's page written again since, or a graph rebuilt
  or imported since, does not leave the replay without its rules. Each is the
  page's own text and the link that puts it under its parent; what was put
  UNDER it since is not listed, unless it is another of them. A page MOVED
  since is where it is now. A page strut SHIPS is held to the cut like any
  other: one the graph holds and the cut hides is not answered from its file
  (`conceptFilesAsOf`, src/job-case.ts); one no graph holds still is. When a
  page the job's turn read can be read nowhere now, not in the graph (on a
  test's side, its branch) nor as a shipped file, THE SAMPLE IS NOT RUN and
  has no verdict: the page the check is on says which page is gone
  (`ChecksView.problem`); it never runs without its rules unsaid. A case kept
  before `case_read` runs when every page in its `case_pages` was there at
  the cut; else its sample is not run and the page says to keep the job as a
  test again, which fills `case_read` in: that list holds what the job wrote
  too. `read` in a case written by hand is taken at its word and may name any
  page; only an admin, or a job with a budget, writes one. A SEALED claim's
  page is never among them, nor its root, since both are in the run's log:
  the verifier is handed the root instead (`verifyRun(…, { root })`), so a
  sealed check with a `root` is judged whether or not its runs opened the
  page, by that pass alone (a later one over the same run reads the log). With
  no `root`, one on a page made since the job, which nothing else names,
  finds its runs did not open it. A test's branch keeps
  the dates of the pages and links it copied (`copy`, src/branches.ts), so on
  it too the rest is of then.
  Like any trial it is one turn, so a Plan job's case ends at its question to
  the person, its plan and Requirements card written: strut records those
  from the run's log, as it does the run, its job and its verdicts. NOT CUT:
  a thing made before and changed, ended, merged or deleted after is seen as
  it is now (a page's words, a node's fields, a job's later turns, a
  conversation's title), and a turn begun before the cut is whole; a node or
  an edge with no date is shown whenever it was made, and a raw `CREATE` in a
  package's step may write one; of a thing deleted and written again more
  than once, only the last time it was gone is known; a page taken out of one
  place and put in another by two separate writes (not a move, a merge or a
  seed) is in neither, nor is one moved onto a parent that already listed it
  by a link made since (that link stands, with its own date), and one moved
  under a page made since is reached only by its name; a page the job's turn
  read from a FILE, on a server with no graph then, is not in `case_read`;
  app/list, the workflow reads, proposals, the ontology and the namespaces'
  names, the files on a node (node/files, by the node's id), GitHub and the
  web, and the files the person sent. A graph rebuilt or imported since the
  job carries the import's dates, so its nodes are not there, but for the
  pages above. A run launched under no job, by a sample that has one, is
  taken for its own by any sample of the same case: only a workflow of your
  own that calls run/launch does that, none strut ships. NOT HELD: what goes
  through no door above. A replay can act OUTSIDE the server where the server
  holds the keys (post a message, push code, open a pull request, the shell,
  the web), as any trial can; and inside it, write an app's own database
  (sqlite/exec), a stored secret or a device's or a person's record, ask a
  person (the human step), stop a live run by its id (run/cancel), or start a
  job from a step of your own that calls `services.jobs.launch` itself.
  The dream does none of its work in a replay: each `dream/*` step refuses
  there (`notInReplay`), because its marks are a file under `dataDir`, which
  no door above guards.
  A CHAT'S PAGE CHANGES are tested together (`test({ conversation })`,
  knowledge/test `conversation`; Jamie's "Test these changes" above a chat's
  reply box, which asks Jamie in the chat, or in the viewer's own copy of
  someone else's, with the amount the person gives): its page cards
  (knowledge/edit-page, knowledge/add-page, made in its turns or by its
  jobs), waiting or accepted. `chatChanges` builds both sides: each page an
  ACCEPTED card changed as it was just before the first of them, read from
  the history (an accepted card is one commit, `proposal <id>`;
  `deps.history.git`), as the base side's overrides; and each page with
  every card in, the waiting ones' edits applied (`applyTextEdits`), as the
  change. So waiting cards test against the pages now, accepted ones against
  the pages before them, a mix both, each side on a branch of its own (the
  multi-Concept path's `baseOverrides`). The test's `tried` side is the
  page now when it holds the changes, and knowledge/test-result says
  `inUse` then (the card hides "Use this wording").
  A TREE'S TEST is judged by every check under its root, so its view lists
  them all (`TestView.claims`, each with its page), and since a check under
  the root counts its verdicts by its own page's versions, each side records
  the runs it ran as they finish (`TestSideRecord.runs`, `recordSideRun`)
  and reads each check's verdicts by them (`byRun`); a record from before
  falls back to the tree versions. The share kept for the job's report is
  the larger of a tenth of the budget and what the runs under way can still
  spend, at what a sample has cost so far (`batchSpend`).
  `trial` is a LAUNCH-LEVEL FIELD shaped like `branch` (`RunTrial { case,
  claims, root?, cut?, pages? }`, src/core.ts: the TestCase's id and the claims it tested at
  launch): on `run.start` and the summary, `ctx.trial`, kept
  by a resume, inherited by every run the run starts (`trackRun`), never in
  `input` and never taken from a request — the trials capability alone
  launches one, through `strut.run`. A trial starts nothing outside itself:
  job/start and job/continue answer `{ held: true, runId: "" }`
  (`launchOnce`; the job launcher refuses `trial_held:` behind it, and the
  orchestrator's result carries the brief it would have started as
  `held`), a gated call records no proposal (`proposeCall` answers as a
  pending one would, `held: true`; in a fresh sample its test person says
  yes instead, below), strut/run-workflow, remote/call and
  remote/run-workflow throw `TRIAL_HELD`, nothing is scheduled
  (`bindTrial`, runner.ts), and no wake and no callback follow its end
  (`launchDetached`). A shell or the web an agent has is NOT held, nor, with no
  `cut`, are its writes and publishes. Every
  claim a trial's case tests judges it whatever its check's policy
  (`verifyOne`: forced when the claim is among the pass's `trial.claims`,
  whatever the claim is on; every other claim keeps its policy; a run's
  own pass over its workflow and steps, `runPass`, and its work's pass over
  the pages it opened, `verifyWork`, both read the trial off its
  `run.start`), and every evidence a trial is the
  source of says so (`SourceContext.trial`, and `case`, the TestCase's id,
  on the evidence of each claim it tests). A sample is one run and its
  verdicts; `STRUT_TRIAL_CONCURRENCY` run at once across everything in
  flight (`trialConcurrency`, read when the server starts; 4 when unset;
  what a box can take is in docs/environment.md). A test's samples in
  flight are in memory only (a restart forgets those not yet started); a
  trial's are KEPT (below), and run again. Beside its verdicts, a sample says what its run took and cost
  (`ms` and `cost` on a trial's sample in `checks`, from the run's own
  summary: `durationMs`, and `totals.cost`, which counts its sub-agents
  and the runs it waited on), so a change that passes as often in half
  the time shows. Neither is a verdict, and nothing is stored for them:
  the summary is read when the page is.
  A PAGE'S FILE CARRIES ITS CLAIMS: the front matter's `claims:` block, in
  either form of page file (`parseConceptFile` → `ConceptFile.claims`,
  `readPageClaims`, claims-schemas.ts): each claim its `text`, the
  `workflow` its cases run, the `cases`, each that workflow's input, and
  its `checks`, the list a workflow's `claims:` block takes
  (`checkSpecSchema`: a step check `{ type, config, policy, … }`, or an
  external `{ description }`). A claim that names none gets the standard
  check (`conceptCheckSpec`, a model reading the work); one that names a
  step is judged by that step, which a check on a Concept is handed the
  work's root run, its pages and its job's id (`input.job`), so a
  package's step can look at what the work left in the world (a pod's
  image) while the trial's job is still open. As a workflow's block, the
  checks are those a claim was first written with: a change to them is a
  new sentence. Never an attribute, and not part of the page's version, so a new case
  moves no verdict to stale. `seedConcepts` hands a seeded page's block out
  on its outcome, and createStrut records strut's own at boot
  (`trials.seed`, speaker `strut`; `createStrut({ concepts: { claims:
  false } })`, or the same in `STRUT_HOST_CONFIG`, seeds the pages without
  them), by the sentence, so a page's checks match its file: a claim
  already there is kept and the file's cases are linked to it (never
  taken away; two claims with the same message share its node); a claim `strut` wrote on a sentence the file no
  longer carries (reworded, or the block gone) is retired, while a
  person's or the dream's claim on the page is never touched. Every page
  that is the seed's is handed over, with a block or with none. A
  PACKAGE'S PAGES' claims are recorded the same way at its install, by the
  package (src/packages/install.ts, `PackageDeps.pageClaims` →
  `trials.seed`, speaker the package's name, as its workflows' claims are
  published by it): once its pages and steps are in, so a check may name
  a step the package ships; an update retires a sentence the file no
  longer carries; what was not recorded is the install's warning. A page
  the package's uninstall retires takes its claims out of sight with it.
  A TASK SET (2026-12-29, plans/datasets-and-training.md item 1) is a
  package of CLAIM SETS (`claims/<path>.yaml`, docs/packages.md): claims
  about a workflow it does not ship (strut's `job`), each with the cases
  that test it, sealed when the set says so. `trials.claimSets(sets,
  speaker)` records them at every install, as the package's: the claims
  through `applyPackageClaims(…, { sets: true })` (matched by text and
  sealing; a check the release changed edited in place, one it drops
  retired; a sealed one written in the sealed namespace), over every
  workflow the package spoke of before too, so what no set says now is
  retired (no sets: the uninstall), then each claim's cases set whole to
  those of every set holding it (`setCases`: a release's new request
  replaces the old). Its checks are `manual`: a trial of its cases forces
  them, and an ordinary run of `job` is never judged by them. Read back
  with `reader.workflowClaimsBySpeaker` (one read: every claim about a
  workflow, by speaker). The work never reads them: they are in no YAML a
  run reads, the case's run logs name only open claims (as for any
  sealed claim), and a case with `start` runs in a throwaway strut that
  holds only its start packages, never the task set.
  A TEST is two wordings of one page run against the same checks: the page
  as it is, and the page with a change (`test({ concept, docs, n })`). The
  other wording is read by its runs on a Concept branch made for them
  (`test-<id>`, from main, the page's docs written on it) and dropped when
  the last sample is judged; `sweep` drops what a restart left. The test
  itself is kept (`<dataDir>/trials/tests/<id>.json`: both texts and their
  versions), so its diff and its verdicts stay whatever the page becomes,
  and the same two wordings are always the same test. Every case a check
  on the page is tested by runs `n` samples on the change, ONCE however
  many of the page's checks it tests, and the page is topped up to as many
  runs of it on its wording (a run counts once, whichever of its claims
  judged it; `test({ test, n })`, again: `n` more on both). VERDICTS ARE COUNTED BY TEXT: a page version names one wording,
  and a verdict on it counts from a run on main or from a run on one of
  THAT page's own tests (`verdictsOf`; another branch's works never count
  here). Status keeps reading per side (ruling 4); this is the count the
  app shows. A page with pages under it counts by its WHOLE TREE instead
  (`byTree`, by `treeVersion`, the claims' status in the read too): its own
  version holds only their names and descriptions, so a rewording of one
  starts a fresh count, and the app says "on the concept and those under
  it". So a check on how the assistant replies sits on `Orchestrator`, which
  every turn opens (a check judges only work that opened its page), never on
  a page under it that a turn opens when it chooses: on peel the one on
  `Asking About Needs` judged 2 of 8 trials (2026-12), and moved up. A page
  the tree points to outside it (`Asking About Needs` names `Requirements
  First`, under `Job`) is not in that count: an edit there keeps the
  verdicts. JUDGING IS NOT BY TREE: an `on_change` check (the standard
  one, and a check that calls a model unless it says otherwise) fires on an
  ordinary run once per PAGE version, or once its newest verdict is 7 days
  old, so a check on `Orchestrator` never judges every turn (never make one
  `always`); a trial judges every sample. Every verdict records its tree
  version: a trial's read stamps it, anyone else's is read when a check
  fires (`withTree`, verify.ts), so a turn no check judges pays nothing for
  it. `checks(concept)` is the one read: the page's whole text and
  version, whether its text comes from git, each claim with its cases and
  its verdicts on the page's wording now, each test as the page reads it
  (`orient`: the side whose version is the page's is `page`, the other
  `change`; `live` when one of them is the page now), what is running, and
  `problem`, what the last run left with no verdict (a run that failed, a
  run that never opened the page — its verify pass observed no such page
  — a judge that gave none), with `unopened`, those runs by case
  (`unjudgedLine`). Opening is the page's own, whatever it counts by: a run
  that opened only a page under it is unopened, so `Orchestrator`, which
  every turn opens, has none, and a check on a page under it still can.
  `use({ test })` puts the other wording on the
  page, when a person asks: an ordinary page is written at once and the
  history told; a page whose text comes from git becomes a
  `knowledge/write-pages` proposal into its checkout (dev mode, a repo
  opened here), or is refused where there is none (below). Nothing decides
  by a score. Taking lines out and getting worse, and changing lines and
  getting better, are the same record read from either side; each test
  also says which side is the wording it `tried` (`change` until it is
  used), and the app draws a piece as added whichever side the page is
  (lib/checks.ts `drawnOf`, docs/apps.md).
  A TRIAL IS KEPT, and runs on ARMS (2026-12-29, plans/datasets-and-
  training.md item 2; specs/EVAL_SPEC.md §5): `trial({ claim | package, n,
  branches?, budgetUsd? })` runs a claim's cases, or a TASK SET's (`package`:
  every case of the claims its claim sets hold, at most `SET_CASES_MAX`,
  1,000), `n` times on each arm, a branch each (`"main"` for main; at most
  `ARMS_MAX`, 8; `branch` is one arm), a case's samples on every arm side by
  side, so a budget that runs out leaves the arms alike. Its record
  (`TrialRecord`, `<dataDir>/trials/runs/<batch id>.json`) holds the arms,
  each case's request, and one slot a sample, `{ arm, case, state, run?,
  why?, verdicts?, ms?, cost? }`, written at each sample's end (`noteSample`,
  heard in process as `start` runs it: no polling); it reads `done` only
  once its last write is on disk (`readRecord`). The verdicts are each
  claim the sample's claims held that judged its run. A sample's STATE:
  `done` (ran; its checks had their say, maybe none), `lost` (what it runs on
  failed: `lostOf` — a provider that answered 429 or 5xx or said overloaded,
  a connection that broke, a cancelled run, or nothing ran at all, a fresh
  strut that would not start — and it is NOT VERIFIED, so it leaves no
  verdict anywhere; a run the work ended badly, a 400 or too many steps,
  counts), `unrun` (the budget, a page it needs gone, a stop), or `queued` /
  `running` (a sample a DRAIN refuses, `draining:`, goes back to `queued`
  and the trial stays running, so an update's restart runs it). A RESTART
  (`sweep`, at boot) runs again every sample of a
  running record that had not ended, on its arm's branch, judged by the
  claims its case tests now (`resume`); one whose case or branch is gone is
  `unrun`. `record(id)` reads it as a `TrialView` (`trialView`, pure): each
  arm's samples judged and passed, done, lost, unrun and
  left, its time and cost, and against the first arm (`compareClaimStats`
  over samples: Fisher exact, `better`/`worse` only at p < 0.05); each claim
  by arm, its sentence only for a caller who may read a sealed one; each
  case by arm; each sample that failed (`failed`: its arm, case, run, the
  `error` its run ended on, and each failing claim's newest words, `saidOf`,
  off the verdicts' `content`), so a reader sees why and opens the run with
  `knowledge/sample`; and each sample with no verdict (`left`), with its run
  and `why`. HOW A SAMPLE COMES OUT (`outcomeOf`, 2026-12-31): FAILED when its
  run ended on an error of its own work (in any turn, `lostOf` answering
  none), whatever its checks could read, or when any check said no; PASSED
  when every check that had something to say held; else NO VERDICT, `done` but
  not judged: a check could not run (`missed` on the sample, each claim's and
  why, since such a check writes no evidence), the pass did not finish, or
  nothing judged it. A check its policy skipped changes nothing, nor does one
  that ran and left `supports` out or null, its claim not about this work
  (`answersNothing`, src/claim-templates.ts: `lastVerify.silent`), nor a
  template's later stage. A claim's own row goes by its own
  checks; with no word from them, a run's error fails it too. Lost and not run
  samples stay out of every count. A trial kept before this has neither `error`
  nor `missed`: it reads by the verdicts it kept, so a crash its check could
  not read has no verdict, and a half-checked sample still passes. Two readers
  keep their own rule: `dataset` takes a sample by its verdicts alone, so a
  half-checked one can be in it, and a page's test (`test`) counts the
  evidence on each side, so a crash its check could not read is left out.
  `records()` lists them, newest first; `taskSets()` the packages whose claim
  sets hold claims here.
  `budgetUsd` (a person's, from strut's own admin page or `POST /trials`) is
  a budget of its own on a job made for the trial, `experiment-<id>`
  (`TrialsDeps.setBudget` → `setJobBudget`): nothing of it is kept for a
  report turn (`REPORT_SHARE`), since none follows; only what the runs under
  way may still spend, at its ended samples' mean cost (a kept trial's
  estimate reads its own samples; the job's sum ran ahead of the samples
  counted as finished, and once marked every queued sample unrun).
  `knowledge/trials` reads one (`{ trial }`) or the list with the task sets
  and branches; the Knowledge app's EXPERIMENTS (an admin's) lists them,
  starts one from a task set, its arms, samples of each and a budget, and
  opens one (under its tables "Failed" and "No verdict": a row a sample, a click
  on it the sample's message, reply and files); `POST /trials`, `GET /trials[/:id]`
  are an admin's doors (specs/API.md). A job with a budget holds `knowledge/trial` and
  `knowledge/trials` (job.yaml). Not built: a test's samples kept the same way.
  A JOB IS TOLD WHEN ITS TRIAL ENDS (2026-12-31, plans/experiments.md): in a
  job's turn `knowledge/trial` asks strut to follow up (`tellJob`,
  knowledge/_shared.ts, `knowledge/test`'s too; docs/jobs.md
  `src/follow-ups.ts`) and answers `followUp: true`, or `false` with a `note`
  when refused. Strut reads `knowledge/trials { trial, brief: true }` every
  minute until `settled` (the trial ended, or there is none by that id) and
  sends the job ONE turn with it; the record is on disk, so a restart, and the
  samples it runs again, delay the turn and never end it early. It looks for
  14 days (`LIMIT_MAX_MINUTES`), then says it stopped and how far the trial
  was. `brief` (`briefOf`) fits that turn's 6,000 characters (`ANSWER_MAX`)
  whatever the trial's size: the status, the arms, how many failed and the
  first five of them, how many have no verdict and the three commonest whys.
  It is read as the job reads, outside any frame, so of a hidden task it has
  the counts alone. A budget that runs out ends the trial with a tenth left
  (`REPORT_SHARE`), which the turn spends. An admin's page or `POST /trials`
  has no job, so nothing is sent; a trial's own run asks for nothing.
  STOPPING ONE: `trials.stop({ id?, job?, why })`, for a trial or a page's
  test, by its batch's id. Nothing more of it starts (what was queued is
  `unrun`, its why who stopped it); its runs in flight are cancelled, each
  batch's one `AbortSignal` handed to `strut.run` (`StrutRunOptions.signal`,
  the cancel of `POST …/cancel`; a fresh sample's too) and are `lost`; a run that had already ended is still
  judged. It then ends as any trial does, so its job is told, with the
  verdicts it has and `status: "stopped"`, `stopped: <who>`. The record says
  so before anything is cancelled, so a restart finds it stopped and runs none
  of it. A cancel is cooperative: a step that never returns holds the end. A
  test keeps no such mark (its page's `problem` says why, until a restart).
  WHO MAY: an admin, any (Experiments' Stop, a page's checks' Stop while they
  run, `POST /trials/:id/stop`); a job with a budget, only what it started
  (`knowledge/trial { stop }`, by the job whose budget it spends); and
  cancelling a job (`job/cancel`, by the person who started it) stops
  everything it has running, and takes the follow-ups on it (`dropTrialFollowUps`)
  off the job's record first: a cancelled job gets no turn about it, which
  would start it again. Cancelling one turn of a job does neither. Deleting a
  job (`DELETE /jobs/:id`) stops its trials and tests too: their cap is the
  budget on the record that goes.
  A HIDDEN TASK (2026-12-31, plans/experiments.md) is a case sealed claims
  alone test. A job that runs trials must not learn it, or it would tune the
  work to the answers, so any caller but `sealedCaller` (strut's admin page,
  a sealed harness) has its counts and nothing else. A case an open claim
  tests too, retired or not, stays readable, its sealed claims' words left out
  as everywhere. THE MARK is the run's own stamp: `RunTrial.claims` names the
  open claims alone, so a trial's run that names none is a hidden task's
  (`hiddenRun`, src/runs.ts); a trial's record is read against the graph
  (`openTestCases`). CLOSED: `knowledge/trials` (no request, run, words or
  reason: `sealed: true` and its tallies), `knowledge/sample` (refused),
  `knowledge/test`'s answer (its id alone) and a Concept's `running` errors
  and `problem` ("a hidden task's run failed"), `knowledge/cases` on a sealed
  claim (refused: it answered with the list, and could empty it), every read
  of runs a step has (`run/*`, `meta/*`, a peer's: "not there", as
  `hiddenFrom` says, whatever trial a step claims to ask as: `runDoorsAs`, set
  by the runner), and typed graph reads (`ReadScope.noTests`, src/graph/cut.ts:
  no `TestCase`, no node marked `trial`, none of a trial's job). OPEN TO its
  own sample's later turns, to the checks that judge it (`checkServices`,
  src/verify.ts), and to a person: the assistant's `list_runs`, the workflow
  chat and HTTP, whose doors say `person`. NOT CLOSED: a shell or a custom
  step's code that reads the server's disk outside container mode; what the
  work under test itself writes somewhere a job reads; an open claim's check
  that quotes it; a peer's own key on this server's HTTP routes; and
  `knowledge/dataset { into }`, which hands a job the passing samples of a
  hidden task whole, since a trainer needs them.
  A TRIAL'S MODEL CALLS AND A DATASET (2026-12-30, plans/datasets-and-
  training.md items 4 and 5; specs/EVAL_SPEC.md §9): `trial({ record: true })`
  keeps every model call of its samples' runs, off unless asked. The trial's
  record and batch carry `record`, every sample's `RunTrial` does (so every
  run it starts, here or in a fresh strut, and a restart's run again), the
  runner hands each step `ctx.calls` over the run store
  (`putModelCalls`), and `resolveModel` records through it (docs/models.md
  "Recorded calls"): one record per agent loop, `<run>/calls/<name>.json`,
  in the OpenAI chat format. A fresh sample's come home with its log
  (`runKept`). `dataset(id, { arms?, cases?, holdOut? })` builds the DATASET
  (src/datasets.ts) from them: each sample of those arms and cases that
  ended `done` with every verdict holding (none failed, at least one
  judged); every loop of its work (`membersOf`) a conversation; in each, the
  assistant messages the loop made itself trained (those from its `from`
  on), never those it was handed (a session's earlier turns); where the
  case's person answered (`answeredTurns`), only the loops that began after
  the start of the turn their last message began (`answeredAt`), so the
  approach they turned down is never a good example; a loop with nothing to
  train left out; `holdOut` whole samples `split: "test"`, the first by a
  hash of the sample's run so a rebuild holds out the same; and in the
  system prompt, every message and every call's arguments, the deployment's
  secret values (`TrialsDeps.secretValues`: the secret store's, and the boot
  environment's whose names say they are credentials) and the shapes of
  common tokens (`TOKEN_SHAPES`) masked as `[MASKED_SECRET]`. Written whole to
  `<dataDir>/trials/datasets/<id>.jsonl` (`datasetFile`), one `DatasetLine` a
  line (`{ sample, case, arm, split, run, step, model, system, tools,
  messages }`, what a trainer's renderer reads: the task repo's `sft.py`
  renders it as it is), and noted on the record (`dataset`: what it holds,
  and the samples left out by why). It names no kind of task. `POST` and
  `GET /trials/:id/dataset` are an admin's doors, `knowledge/dataset` the
  step. Not built: the archive holds a run's log alone, so retention's
  eviction drops its calls; build the dataset first.
  A DATASET IN A RUN'S FOLDER (plans/datasets-and-training.md item 6):
  `knowledge/dataset { …, into, split? }` also writes the file it built,
  or that split's lines alone, into the run's own folder (its artifact
  dir; `into` a path relative inside it, refused otherwise before anything
  is built), so a program the run starts next reads it, and answers
  `file: { path, split?, lines, bytes }` beside what it holds. That is how
  a package's trainer gets it: a package's own steps hold no `trials`
  (src/packages/fence.ts), and in container mode an `exec` step's sandbox
  sees the run's folder, not `<dataDir>/trials`. The same gate as the build
  (`requireAdminOrBudget`). Strut holds no training code: the trainer is a
  package's (stadeum/tinker: an `exec` step running Python with `uv run`,
  the org's Tinker key from secrets).
  THE DOORS are steps, thin over the capability, none sealed:
  `knowledge/checks` (the read, for whoever may read the tree, sealed claims
  only for `sealedCaller`; refused inside `ctx.trial`), `knowledge/cases`,
  `knowledge/trial`, `knowledge/test`, `knowledge/sample`, `knowledge/dataset` (and the reads
  `knowledge/test-result` and `knowledge/trials`, for whoever may read the
  tree; refused inside a trial) (`requireAdminOrBudget`:
  strut's own admin page, a run whose job has a budget that was READ —
  `ctx.budgetJob` alone names every job's run — or a proposal the person
  accepted (`ctx.proposal`, the apply of a job's card, which carries the job
  but not its budget: their yes is what a budget stands in for); budget left
  also raises `CASES_MAX` / `TRIAL_N_MAX` to `BUDGETED_MAX`, 100, and a batch
  on a job's budget starts no sample once that budget is spent (each would
  be refused and still leave a run), nor once it is down to its last tenth
  (`REPORT_SHARE`, `job_budget_kept:`), which is the job's own: the turn that
  reports the result runs under the same budget, and a test once spent it
  all, so the report waited on a person raising it), `knowledge/add-check` (admin page or sealed harness, as
  themselves; a budgeted job's run, open checks stamped `ai`; its card is
  "Add a check to <page>" with the rule under it), and
  `knowledge/use` (restricted to admin page or accepted admin proposal `ctx.proposal`).
  MULTI-CONCEPT TESTS & WHOLE-TREE VERSIONING (Contract §2):
  `readConceptTreeVersion(graph, rootRef)` (`src/graph/concept-version.ts`) computes
  a deterministic `contentHash` over a root Concept and all live `PARENT_OF`
  descendants' `[name, description, docs, sortedParentNames]`. Concept `Evidence`
  stamps BOTH `version` and `treeVersion` into `SourceContext` (`HAS_SOURCE.context`)
  plus read-only `remoteConcepts` (`"<peer>:<name>" -> "<version>"`) for any peer
  Concept accessed during the work (`graph/graph-get { peer }` propagates `version`
  from `GET /graph/get`). `RunTrial.root`, or the `root` a sealed claim's trial hands `verifyRun`, ensures `verifyWork` always observes the
  target Concept root at its active `(version, treeVersion)` even on a routing miss;
  custom Concept readers emitting `withAccessedNodes` are observed identically.
  `ClaimsReader` and `knowledge/compare` support `scope?: "node" | "tree"`
  (`"node"`, each Concept's own version, by default, `knowledge/compare { tree }`
  included; `"tree"` when asked, what multi-Concept `knowledge/test` compares
  its sides by, and what `checks()` counts a page with pages under it by).
  `knowledge/test` accepts `root?`, `changes: [{ concept, docs: string | null, description?, parent? }]`,
  and `from?: string` (chaining off an earlier test's changed side) while keeping
  single-Concept `{ concept, docs }` and legacy `TestRecord` JSON backward-compatible;
  `knowledge/use` changes the graph's Concepts in one transaction (all or none) and
  turns each git-sourced Concept into a proposal into its checkout, refusing before any
  write if one lacks a writable checkout. A test records each Concept it
  touches whole — its description even when empty, and the Concept it is under —
  so `use` on a used test undoes it (a removal goes back under its parent, an
  added description is removed) and running it again rebuilds the side it
  recorded, refused when the branch does not read as that side's tree version.
  A change that leaves a Concept under nothing is refused before anything is
  written (`orphaned`): one removed while a Concept under it stays, or one put
  under a Concept the same change removes. A trial's `root` is its claim's
  Concept or one above it, and a call with no budget runs a claim's first
  `CASES_MAX` cases, however many a budgeted job gave it. `TestCase` gains optional `case_params`
  (Strut-only, zero Jarvis impact), forwarded into `deps.run` respecting `grantWidenedBy`.
  STATISTICAL COMPARE & FRACTIONAL `pass_rate` ROLLUP (Contract §3, `plans/claim-trials.md` §2):
  `ClaimListing` and `CompareSide` carry `count: { passed, judged, low }` (one-sided 95%
  Clopper–Pearson lower bound in `src/graph/claim-stats.ts`). `CompareClaim` adds two-sided
  Fisher exact `p` and `shareDelta`, deciding `better` / `worse` only when `p < 0.05`.
  `KnowledgeCompare` adds pure read-side `cases` (per-`TestCase` `mean_pass_rate`, per-run
  `n_passed / n_judged`) and `suite` (`main_pass_rate`, `branch_pass_rate`, `delta`, and a
  two-sided `p` over RUNS — a run passed when every verdict on it did — since the claims
  judging one run are not independent trials).
  A TURN ON A KEPT PROMPT OBSERVES LESS: a conversation keeps its first
  turn's system prompt, so when the agent step ran on it and was handed
  another (`session.keptSystem` on its output), the Concepts `context/concept`
  rendered into the unused one are not observed by that run
  (`subjectsOfRun`); a Concept the agent opened itself still is. Without it a
  conversation begun before a Concept changed would be judged against the
  wording it never read.
  Not built: a case of more than one message (`before:` history); retiring a
  claim or deleting a test from the Knowledge app UI.

- **Recent Work — what the person most likely means, in every turn**
  (plans/recent-work.md, 2026-11-24). Since 2026-12-23 its lists reach a turn
  in the server's memory (below), and its own step, `context/recent`, is off
  in both workflows (`params.recentConcept` is empty); the pages are what the
  lists are made from either way. Strut seeds a root Concept, `Recent
  Work`, and three pages under it, each naming a READ step in its `step`
  attribute: `Recent Apps` (`app/recent`), `Recent Workflows`
  (`meta/recent-workflows`), `Recent Jobs` (`job/recent`). A package adds a
  page the same way: one in its `concepts/` whose `parents` name `Recent
  Work` and whose `step` is one of its own read steps; nothing in
  `strut.yaml`. `context/recent` reads the root's children, runs each
  page's step as the run's person (2 s each; an answer, or a failure as no items, kept 5 minutes per
  person and step; a slow one's answer kept for the next turn, and a turn
  that comes while it still runs waits on that run rather than starting
  another; a step that is not `effect: "read"` is refused) and renders the
  root's docs, then each
  page's docs (600 characters) and items, 8 a page and 20 in all. Each step
  lists the person's own first, then what else the server has, so a person
  with no history (or a launch with no person) still sees the server's apps
  and workspaces. A step picks WHICH items by the exact time, and orders
  them by the day the section shows, then by name (`newerDay`), so a time
  that moves within a day (an app page calling every minute, a schedule
  every few) changes nothing and the section is not sent again. The step
  runs beside the workflow's earlier steps (`depends: []`), and the agent
  waits for it. When it is on, the orchestrator and the job put the section at the head
  of the TURN's prompt, and only when it changed: the agent step keeps its
  hash on the turn's line (`tags: { recent }`), and the step answers `text:
  ""` while the thread's last line has the same hash and the turn that sent
  it is still replayed, or the last compaction carried it over ("A server's
  memory" below). The page names are `Recent …`
  because a Concept's name is its identity: a deployment's own `Apps` page
  is left alone. A `Concept` Schema with no `step` gains it at the next
  boot (schema-seed.ts, add-only); until then the pages render their docs
  with no items. A page's docs say what its
  lines mean and name the tools that find the rest, by step type
  (`app/list`), as every seeded page does; what to do with an item is in
  the reader's own page (`Job`, `Orchestrator`), since both agents read
  the same pages and the orchestrator holds few of those tools.

- **A server's memory — one root, handed to every turn**
  (plans/organization-memory.md, 2026-12-22). A host asks for the ROOT its
  graph calls for: `Personal` (`createStrut({ concepts: { personal: true }
  })`, or the same in `STRUT_HOST_CONFIG`) when it is one person's,
  `Organization` (`{ organization: true }`) when the server serves an
  organization. Both at once fails the boot; neither, and nothing is handed
  over (`hostConcepts`, src/concept-seed.ts).
  STRUT'S OWN SERVER asks for `Organization` when its host config names no
  root (`serverConcepts`, src/server.ts; ruled 2026-12-23), so a server has a
  memory, and its dream runs, with nothing set. `personal: true` keeps
  `Personal`; `organization: false` has no root and `concepts: false` no page
  at all; and a strut that says it is one person's (`STRUT_SOLO=1`, the
  desktop package's default) gets none unasked. A host that EMBEDS strut
  (`createStrut`) gets one only by asking. A server already in use gets it at
  its next update: the pages are added, its next turn is handed them, and its
  dream goes on unless a person has set that schedule. A root is a short page put back
  on every start, and what is learned goes under it. Either comes with the
  same two pages under it, one set of files (`src/concepts/memory/`) naming
  both roots as `parents`: `Goals` (a goal per Concept, what the people here say the work is for,
  linking the apps, plans, jobs and pull requests that serve it) and `Recent Events`
  (what happened, when, what it led to, what to do differently). They hang
  only under the root the same boot seeds (`ConceptSet.ownParents`): the
  root a server does not have is skipped without a warning, and a Concept a
  person made under one of those names is never their parent. A server that
  changes roots keeps the old one (strut's page, with what was written under
  it), and the seed takes the two pages from under it: they hang under the
  root of this boot and no other root.
  A Concept someone here already made under one of these names is left as it
  is, as with any seed, and the boot log says so, a package's page of the
  name included. When it is `Goals` or `Recent Events`, the root is there
  without that one. When it is the root's, the server has no memory, nor its
  dream on by default (it would have no tree), until theirs has another name:
  `context/memory` renders
  only the page main holds under strut's own stamp for that root
  (`MEMORY_ROOTS`, `conceptSources.fromGit`), so a page of the same name
  never heads a turn. createStrut names the root in `params.memoryConcept`
  of `orchestrator` and `job`, whose `context/memory` step renders it (its
  docs, each Concept directly under it with its one line, the names under
  those, in words of its own: `context/concept`'s speak of kinds of request;
  the names under `Recent Events` are its ten newest, newest first, so a new
  event shows and moves the hash, where every other list is by name)
  at the head of the TURN's prompt, and
  only when it changed (`tags: { memory }`), never in the
  system prompt: a conversation lasts for days, and until 2026-12-22 it kept
  the `Personal` its first turn read. So a lesson for almost every turn is a
  Concept directly under the root, whose line is always there. The run
  opened the root at a version, sent again or not, so a claim on it judges
  every turn, a continued conversation's too. A server's memory is its own:
  neither what going public brings along (`src/public-view.ts`) nor what a
  package is offered (`src/packages/suggest.ts`) reads this step. Its reads
  (the root, whose page it is, the events' order, the thread's lines) share
  ten seconds (`rootMs`): past them the turn goes on without what was not
  read, with the reason logged. That is for a read that is stuck. A slow one
  is waited for, as the turn's own rules are: on a LadybugDB file a turn's
  start puts a dozen reads in line on one connection, and a small server
  takes over two seconds for the root.

  **A compaction keeps it.** The section is in the thread's messages, and a
  compaction replaces those with a summary, at the open of a turn (after
  `context/memory` saw the thread hold it) or in the middle of one (a long
  job is one long turn). So `context/memory` and `context/recent` also answer
  `carry: { text, tags }`, this turn's whole section whether the thread had
  it or not, and the workflow hands both to the agent step (`carry`), which
  puts each after the summary. At the open of a turn, whose own prompt is
  still to come, only what that prompt does not have follows the summary:
  `context/memory` says which part that is (`carry.rest`), so a line picked
  for this message is in the request once. The request that answers next therefore holds the memory, whichever
  compaction ran. The turn's line keeps the tags of what was carried
  (`carried`), and the steps read them back with the line's own
  (`carriedOver`): what was carried is not sent again, and what only the
  dropped messages held, a line picked for an earlier message, counts as not
  seen. Nothing earlier is rewritten: the text is in the new `[compaction]`
  message. A coding agent over ACP compacts its own conversation out of
  strut's sight, so there the sections come back only once they change.

  **What is picked for the message** (`src/steps/lib/context/_picked.ts`).
  With the root always loaded, the same step walks the graph for this one
  message (`runWalk`, docs/graph.md): from the Concepts under the root and
  those under `Goals` and `Recent Events` (the newest 20 of each; every pick
  opened these first, a decision each), the Person of the run's
  actor (looked up, never made), the 12 nodes the message's words find and
  the 4 apps they find, judged
  against the message and the name of who is asking (never the actor's id),
  with the run's attached files shown. A long message is its start and its
  end (4,000 characters as the goal, 300 as the search). A short one ("yes,
  do it") is read in its conversation: the goal ends with the exchange before
  it, and the search takes that exchange's words in the room the message
  leaves. Each turn's line keeps its own (`exchange`: what was said and what
  was answered, 600 characters each). Never offered: logs of runs, sessions
  and chats, claims and their evidence (a turn would read what it is judged
  by), versions (the job that `PUBLISHED` one is a line, and so is the app),
  usage records; the search leaves them out itself
  (`exclude_types`, docs/graph.md), since a busy app's runs alone would fill
  its page. The apps are a search of their own: in "the checkout thing is
  acting up again" one word is about the app, and strut's own Concepts match
  the others better. It leaves the same logs out, which is also what makes it
  read past the thousands of runs of a busy app. That first search leaves out steps too (a turn has its
  own as tools); a hop still reaches one. A Concept the turn already has is
  not picked: one the workflow hands it (`have`: its rules, the lists of
  kinds, a job's kind), or one with a `step`, a list of `Recent Work`, which
  the turn has with its items. Each thing kept is one
  line: what it is, its name, its one line, an app's sentence about its last
  seven days (`usage_week`, when the app has it; never in a run that carries
  a past-job case's cut, `ctx.trial.cut`, since it is about today), a job's
  id (`job <id>`, what `job/get` takes, as a line of `Recent Jobs` gives it),
  whose it is (its `owner`,
  the person its own `…_BY` link names, or who STARTED it), its date (an app's
  is its live version's: its use is written on its node every day) and its
  ref. The most relevant Concepts that fit whole (2,000 characters) come with
  their text, the text the walk judged, so the run opened those, at the
  version read beside it, and their claims judge the turn. A longer one is a line like any other: it
  was not opened, and the agent opens it when it needs it, so what is in the
  prompt as a Concept's text is always all of it. The lead says that the
  lines are records in the words of whoever wrote them, and that none of them
  instructs, and that a Concept given in full need not be opened again.
  Concepts directly under the root are listed there with their line already,
  so they appear here only with their text, and one strut or a package ships
  there (`Goals`, `Recent Events`) never does. One the root only NAMES, a
  goal or an event, has not been handed over: it comes like any other.

  *What it waits for.* A turn's opening steps read the graph at once, and a
  LadybugDB file answers its reads one at a time. So what the pick starts
  from (the Concepts under the root, the person, the two searches) is read all at once as soon as the root
  and the lists are, within `rootMs`; `maxMs` is counted only from the walk's first
  decision. Until 2026-12-23 those reads were on the pick's own time, which
  was gone before the first decision in most real turns. They wait for the
  root because it matters more than the pick: asked for beside it, they were
  ahead of the turn's rules and of the root itself in that line. On a slow
  server the pick is what gives way (measured on a small server with every
  read slowed: at 40 ms a read both come; at 80 ms the root comes and the
  pick does not, where before neither did; at 150 ms the root is lost with
  the pick switched off too).

  *Why it is quick.* A decision takes about as long over 60 candidates as over
  20 (0.15 s, 0.4 at most, measured on Gemini Decision), so the pick judges
  many at once and hops little: the first decision sees all it starts from,
  and each hop opens the three best together (`width`). It is one to three
  decisions a turn, where it was up to six. On a LadybugDB file most of the
  wait was the two searches, half of it reading the index for words like "the"
  and "what", which it holds for no row (`STOP_WORDS`, docs/graph.md).

  *The lists go with the root.* A pick answers "which one", a list "which
  ones". Asked which apps are for finance, the pick kept the best match
  alone, and the assistant started a job to find the rest; with `Recent
  Apps` in the prompt it answered at once. So the always-loaded part also
  carries Recent Work's lists, when the step's `lists` names their Concept:
  read, capped and ordered by that section's own code (`readRecent`,
  `recentLines`), for the person asking, a package's list where it is today.
  They keep their own tree. Moved under the server's root they would be lost
  on a server that has none, and with a root someone else holds the name of;
  as they are, `context/memory` renders them with no root at all. Two kinds
  of line say more than in Recent Work: an app the graph has is said as a
  pick says it (`appsAsPicked`: two reads for all of them), with that the
  person opened it and where it comes from (an item's `mark`), and the
  person's own work with whose it is, by name (`mine`). The lists change with
  every job, so they have a hash of their own (`tags: { lists }`): a new job
  sends them again and the root not.

  *Every app, and how many there are of anything.* Of the apps the memory
  lists ALL the person may see, up to 50 (`MEMORY.appsMax`), where Recent
  Work stops at eight: they are the main thing on a server, a line each is
  about 130 characters, and asked "how many apps do we have" no way of
  picking or cutting could answer. The person's own come first (opened in the
  last hour, or made by them), then the newest changed, and strut's own last (an item's `shipped`), all in one
  line of names (`listedLines`): what each is for was 375 characters an app,
  and opening one moved the section's hash, which sent it all again. No line
  says how much an app is used (`usage_week`), for that same reason: it moves
  by the hour, and `app/list` says it. A picked app's line does. Every
  other list keeps Recent Work's caps, which the apps take no room from. A
  page's step may answer a `total` beside its items, and the list's heading
  then says it (`listHead`): `Recent Apps (all 24, the last 4 strut's own)`,
  `Recent Jobs (31 in all, the first few here)`. A step that gives none is
  listed as before, and a past job's case is told no total, since it is
  today's. Counting a person's jobs reads every job record, so `job/recent`
  gives up after a second and says none.

  *The pick is offered nothing the lists say* (`Told`): no record with a line
  there (an item's `node` names it), as a candidate or on the way to one. With
  every app listed it is offered no app at all, and the search for apps is
  not made; an admin's app, which the list leaves out, is not picked for
  anyone else then either. With more than 50, the rest are found as ever.

  *Which step renders them* is one param of both workflows. With
  `params.recentConcept` empty (the default since 2026-12-23),
  `context/memory` does (`params.listsConcept`) and `context/recent` renders
  nothing; with it set to `Recent Work`, `context/recent` does, as before, and
  the memory leaves them out. A turn has them once either way, so the two can
  be compared and a server can go back. The default changed on a measurement:
  over 26 questions asked twice on one made-up server (LadybugDB, keyword
  search), the memory alone scored 94 of 100, Recent Work's step alone 76,
  both together 93, and the memory without its pick 87.

  *What a turn waits for on a LadybugDB file* (traced 2026-12-23, ten turns on
  a quiet machine, 28 apps). One read runs at a time there, and a turn's
  opening steps ask for about 200 small ones: 1.1 of the 1.4 seconds before
  the agent starts. A third of a read is preparing it. With the pick off the
  turn starts at 0.8 s (160 reads). With it: the searches are asked once the
  root and the lists are read, at 0.6 s, and answered at 0.75; the first
  decision is asked at 0.95; two decisions take 0.36 in all, with 0.09 of
  reads between them. On Neo4j, where reads run together, the turn starts
  under 0.1 s with the pick off and the pick adds 0.7. Reading on four
  connections brings LadybugDB to 0.4 and 0.85 s, and is not done yet: a read
  that ran while the database rewrote its file (a checkpoint) could crash the
  process, and four looked more likely to. Reads are held off a checkpoint
  since (docs/graph.md), so it can be tried again.

  Defaults, each an input of the step: `maxHops` 3, `maxNodes` 12 lines (30
  at most), `maxMs` 1500, `inline` 3.

  *Only what is news to the thread.* A line's id is sixteen hex characters:
  a hash of its ref, then one of its text, so a line whose words, date or use
  changed has another second half; a Concept sent whole has one over its text
  too. A turn keeps the ids of what IT was sent, on its line
  (`tags: { picked: "<id> <id>" }`), and the next turn leaves out a record
  whose LAST id on the turns its thread still replays is the one it would
  send (`lastSent`, `wasSent`: from the last `replayFrom` on, and what that
  compaction carried over). So a state that comes back ("Broken", "Fixed",
  "Broken") is sent again, and so is what a compaction dropped. The tag needs
  no cutting: it holds one turn's ids, never the thread's, and a turn is sent
  30 lines at most, under 520 characters.

  *When it is off.* No root; no message and no file; `picked: false`
  (`params.memoryPicked` in both workflows); a prepared turn; no decision
  model in reach (Gemini Decision, or jev). A language model picks only when
  `model` names it. Whatever goes wrong, and anything past `maxMs`, leaves
  the root alone, with the reason logged. One of the reads it starts from
  that is late or fails leaves the others. Every wait of the pick's own ends a
  little before `maxMs`: four fifths of the time are the walk's, the rest
  reads the Concepts' versions, whose each record is and an app's date, and a
  read that is late leaves out only what it was for. A paused run does not stop the walk, which ends by its time anyway.
  What the decisions spent is the step's usage, so it is in the run's cost;
  a call left behind when the time ran out is not counted. The step spends,
  so it is on every list that keeps paid steps out (`SPENDING_STEPS`,
  `PAID_OR_SHELL`, `PAID_OR_SHELL_STEPS`, verify's paid types): a package
  that holds it says so, and neither an app nor a stranger runs it by itself.

  *Limits.* In a conversation two people share, the lines picked for one stay
  in the thread the other continues, as a tool result's already do. Files
  attached to a message are sent to the decision model again at every hop.

- **The pages that apply** (`context/pages`,
  `src/steps/lib/context/pages.ts`; plans/job-pages.md). A job is given the
  `Job` page, the list of the Concepts under it and its kind's page, and
  had to open any other by itself; one it did not open, it worked without,
  and nothing showed. So the `job` workflow also hands it the Concepts under
  `params.concept` that apply to the message, in full, after the kind's page
  (`params.pagesPicked`, on by default). The step names no root and no kind
  of task: it takes any root and any message.

  *Every one is judged*, at any depth, by its name and description, with the
  walk's own question (`judgeNodes`, src/steps/lib/graph/walk.ts), so none is
  missed because the page above it looked beside the point. A page's
  description is therefore what brings it to a job: it says when to open it.
  The tree is one read a level (`GraphReader.outgoing`), a hundred Concepts
  go to a call and the calls together; a call that fails or is late takes
  its own hundred and no more. Past a thousand (`PAGES.ceiling`) the top
  levels are judged, and below them only what is under one that applies.
  `judged` in the output says how many there were.

  *What is handed over* is the text that read brought. Reading each page
  again with graph/graph-get, as `context/concept` does, is dozens of reads
  more: on a LadybugDB file, where a turn's opening reads wait in one line,
  one page of three came in time at 15 ms a read. Only the version is read
  beside it, and the run opened the page without one when that is late.

  *They are rules*, unlike what the memory picks. So a handed page counts as
  read: its claims judge the turn, a replay of the job is told to follow it
  as it is now (`PAGE_READS`), and `conceptUse` says `injected`. A replay
  picks again, from the tree as it was.

  Once per thread, carried over a compaction and kept off a turn by any
  failure as the memory's pick is (`lastSent`, `carry`, `maxMs`, here 5
  seconds). With no graph or no decision model in reach there is none, and
  the job starts with the list as before.

- **Pages whose text comes from git — never changed automatically**
  (src/concept-sources.ts, plans/concept-evals.md item e, rulings 5–8). A
  page is FROM GIT when main's node carries a seed or package stamp
  (`unique_source_id`): strut's own sets (`strut/concepts/`, and
  `personal/`, `organization/` and `memory/` under it, the lab's earlier `lab/builder/concepts/` and
  `lab/job/concepts/`), any package's (`pkg/<publisher>/<name>/`), or a
  seeder strut does not know. Neither a merge nor the dream changes one in
  the graph (the next seed would put git's text back, or a package page
  would become a fork nobody chose); `Workflow Builder`, `App`, `Game` are
  not special, they only hold more text. A change to one is a proposal of
  `knowledge/write-pages` (an ADMIN's yes, sealed, runs only as an accepted
  proposal, its door checking the record on disk) where strut has a
  WRITABLE CHECKOUT for it: DEV MODE, strut's own pages with
  `STRUT_DEV_CONCEPTS=1` honoured only when the folder strut seeds them from
  is tracked by a git checkout (under `npm run dev`, the checkout's
  `src/concepts/`; the person makes the PR with their own git — strut never
  commits or pushes there), or a package OPENED HERE AS A REPO (its working
  copy; the repo's Commit then makes the branch and the PR). Anything else —
  strut's pages on a deployed strut, a package installed from an index or a
  `git+` ref, a host's seeder — is skipped, and the answer says why and
  NAMES THE REPOSITORY the text comes from when there is one (strut's own,
  or the package's home): a person who can change that repository
  (git/repositories lists it) changes the page there, as a code change;
  anyone else puts a page under it here (2026-12-14: on peel, Jamie would
  not change its own followed package's page, stadeum/code's `Code
  Change`, because the old answer said "do not change this Concept another
  way"). A package whose HOME IS A STRUT — kept here, or the team's on
  another strut (the notes plan package-homes §1) — is not from git: its
  pages are ordinary, changed here, and its Commit… sends them home
  (pushes.ts counts an edited page as a change).
  Accepting writes each page's file as its stamp names it, in the form its
  seeder or install reads (`fileText`: the front matter byte for byte when
  only the docs changed, the old `<Name>.md` form kept where the page still
  fits it), then RELOADS that set from there (`seedConcepts`: the node takes
  the file's text and its new stamp); a removed page is a removed file and
  its node retired.

- **Sealed — what the meta surface may never touch** (`src/sealed.ts`;
  EVOLVE_SPEC §6). The `meta/*` steps publish over ANY workflow and edit any
  custom step, whoever published it (ruled 2026-11-10: there is no
  handover) — but never publish over, RUN, read the runs of, or verify a
  sealed workflow — `sealed: true` at the top of its YAML, a grading harness
  whose run log records what its graders were handed — and never edit or
  run a sealed step: the sealed namespaces (`eval/*`, `meta/*`, plus
  `STRUT_SEALED`) or `sealed: true` on its def (the lab's graders seal
  themselves; `gaia/*` is not sealed whole because `gaia/get-task` is the
  producer's door). A publish whose closure reaches one — the step by type,
  the workflow through a subflow, a grader in an `agentTools` grant — is
  refused, as is a candidate that seals itself or opens itself to peers
  (`peer:`; over a workflow open to peers the AI's version closes it), or a
  step authored into a sealed namespace. So the job agent edits and runs a
  seeded `pod-pr`, and an evolve candidate still cannot run, read, rewrite or
  subflow its grader. A publish over a SEEDED workflow goes through and its
  result's `note` says the next boot puts the seed back. Every version the
  meta surface writes is `source: agent` and stamps the workflow
  `publisher: ai`, which then stays (a person's later publish keeps it):
  what RUNS is read per version (`aiWroteVersion`, authoring.ts — reach and
  `meta/set-automation`, so a seed put back or a person's later version is
  not the AI's), while evidence reads the stamp (only a harness the AI never
  wrote to records `observed`). A step it edits keeps its stamp (a
  service's stays the service's to clean up). The web editor's Publish
  carries `sealed:` (and `claims:`, `promotes:`) through from the version
  being edited.

- **History — what the workspace held, when, and which run changed it**
  (`plans/concept-history.md`; `src/history.ts`, `history/read`). A
  SNAPSHOT is a package build of everything (`packageFiles(deps,
  EVERYTHING)`, src/packages/build.ts): every Concept in every namespace,
  every graph type but strut's own, every workflow's and step's active
  version, every app's sources, `strut.yaml` pinning what is installed —
  the format's folders, so the history knows nothing of Concepts and
  records a folder the format gains with no change. It is committed to a
  bare repository, `<dataDir>/history.git`, each time strut HEARS a write:
  a run's or an accepted proposal's graph view flushing (`bindGraph` — so a
  `graph/*` step, a workspace step writing `ctx.services.graph` itself, an
  agent's tool call, an app's `step_run` alike, schema writes included), the
  workspace store as createStrut wraps it (a publish, a rollback, a delete,
  an app release — a seed, an install and the `meta/*` twins go through
  it), an install as ONE commit, boot once after the seeds, `sync`. One
  queue, a second's debounce: a commit only when the tree differs, the run
  that wrote as a `Run:` trailer. The graph stays the source: git only
  records, and a raw write (`graph.query`, another process) is committed at
  the next touch or by `sync`. Runs, proposals, secrets and deployment facts
  (owner, schedules, the active pointer itself) are never in it. Reads are
  `history/read`: `log` / `show` / `diff` with git's shapes, any commit
  given as a time (the last commit at or before it — a run's start time is
  the tree it read), read-your-writes, held to the caller's reader list.
  Each Concept branch is a git branch beside `main` (above).
  On wherever strut has a graph and `git` (`STRUT_HISTORY=0`, `history:
  false`); the desktop needs `git` on the machine.

## Files

What each file and folder in this area is, in the order of the tree.

### `src/claims-authoring.ts`

the policy layer behind BOTH claim doors (chat tools + meta/* twins): check-spec validation + write-time defaults (presumed-paid → on_change; on a JOB subject `manual`, `sample` refused), the additive `claims` publish arg (the result's `claims` is `{ count, added, existing }`; zero claims is an answer, never a warning: until 2026-12-09 zero carried "This step has NO claims…", and agents claimed steps that only read, like the call canvas's transcript, whose checks on every page read flooded peel's graph), a package's claims at every install (`applyPackageClaims`: the package's own claims and checks follow its files, added, edited in place and retired; nothing anyone else wrote touched), publisher scoping (fixed point 1; a job is nobody's template, so any author may claim about it, and on a job an `ai` author may add a check to a PERSON's claim — plans/job-claims.md §1, ruled), the sealed check over the check closure (fixed point 2; sealed.ts), `ensureJobNode` before a claim about a job is written

### `src/claims-schemas.ts`

zod shapes + model-facing docs for subjects / check specs / the `claims` arg, shared by ai/tools.ts and the meta/* claim steps; `personSubjectSchema`, the subject at a door that keeps the Concept tree (the `/claims` routes): those kinds plus `concept`, which the doors of ordinary work are not offered

### `src/sealed.ts`

what the meta surface may never touch (EVOLVE_SPEC §6): DEFAULT_SEALED_STEPS (`eval/*`, `meta/*`) + STRUT_SEALED, a step def's `sealed: true` (the graders — their namespace also holds the producer's door), a workflow's top-level `sealed: true` (content: Flow.sealed, rides in the version hash). isSealedStep / sealedInClosure (a grant the closure cannot read before the run counts as reaching one) — read by authoring.ts (run / run-history / verify / run-step refused by name, a publish refused by closure), claims-authoring.ts and verify.ts (an ai-stamped check's closure, fixed point 2). The run-read refusals hold for a read made on a PEER too (`peer` on meta/get-run, list-runs, search-runs; src/peer-reads.ts `sealedOnPeer`): the peer's active version of the workflow decides, since the run is its harness's.

### `src/verify.ts`

the verify pass (plans/claims.md §4): subjectsOfRun (a run's event log → observed subjects + the version each executed), mapCheckResult (the check contract; a check that cannot run writes NOTHING), policyFires (always / on_change / sample / manual), the `always` cap (an `always` check fires at most once per `STRUT_VERIFY_ALWAYS_EVERY_S`, 60 s, per check × subject × version × branch, in this process, decided before its evidence is read; an explicit verify and a trial are never held back: on peel, 2026-12-09, a call canvas polled its transcript step every 6 s per viewer and each read's two checks and evidence on one version node saturated Neo4j), budget (presumed-paid skipped at a cap; a run that reported cost is kept under `check:<id>` and its `reportedCost` added to the check's spend tally, src/check-spend.ts — `costOf`, read on every `GET /claims`, and the per-subject daily cap read the tallies, never the check's runs; a check with no tally yet is recounted from its bucket once, off the request for `costOf`), planned slots for external checks, addEvidence, verifyPublish. A PASS NEVER READS THE HISTORY (2026-11-19, as a status does): whether a check already observed a (run, path) is one statement on the deterministic id (`reader.evidenceStatus`, also verifyPublish's), an explicit job re-verify's `#n` is a count (`evidenceCount`), and the policy (`on_change`'s newest) and an external check's open slots come from `statusEvidence`, read once per claim × subject per pass on the pass's side and again after a write (`evidenceOf`, `wrote`); `addEvidence` reads only the slot it fills (`openSlotOf`: by id, or the newest opened on the cited run). The verify test counts the rows a pass and `addEvidence` read across 3 and 16 passes. Triggered from `services.onRunEnd` for every top-level run and after a kept run_step — a run `launchDetached` started only once strut has decided whether its end wakes a conversation (createStrut's `detachedEnds`), so a work is never judged before the turn that reports on its job; check runs (`origin: "verify"`) are never verified. `close()` (what `strut.close()` calls first): `schedule` starts nothing more, and it waits for every pass in flight (the scheduled ones from the moment `schedule` was called, and a person's, a job's and a work's), so a closed strut leaves no check running; a pass that outlived its strut was still writing when the next test wiped the graph, and the wipe deadlocked (dream.test.ts in CI, 2026-12-05). A run's step, workflow and job subjects are its own; its CONCEPT subjects belong to its WORK (src/work.ts): each pass asks whether the run was the last of its work (`workPasses`, nothing read when no Concept carries a claim) and, once it was, judges the work (`verifyWork`, one at a time per root): the pages any of its runs opened, at the version their reads returned (a page the runs read at different versions is observed at none, `unknown-version`), each check handed the root run, every page the work opened and `work`, its bag carrying `ctx.services.work`; the evidence sourced to the root run. CONCEPT BRANCHES (plans/concept-evals.md item d): a pass is on its run's branch (a work: its root's, `run.start.branch`; the result's `branch`), every evidence it writes carries it (`contextOf`), a claimed page is the one of that name on that branch (`pageOf`, `ours`), `on_change` and a slot read only the same side's evidence (`statusEvidence`'s `side`, `pass.scope`), and `ledger(result)` reads a Concept's status there; `addEvidence` takes the cited run's branch TRIALS (src/trials.ts): a pass over a work whose root is a trial (`run.start.trial`) fires the checks of the claim it replays a case of whatever their policy, and stamps `trial` (and that claim's `case`) on the evidence's source; and `subjectsOfRun` leaves out the pages `context/concept` rendered into a system prompt the agent did not run on (`session.keptSystem`).

### `src/check-spend.ts`

each check's SPEND TALLY: what its kept (paid) runs cost, by the subject each verified — all time (`usd`) and on the newest UTC day it spent anything (`day`, `dayUsd`) — at `<dataDir>/checks/<id>/spend.json`, beside the check's run bucket (`checks/<id>/runs/`). The verify pass makes the tally (a recount of the bucket, when there is none) before the run is in the bucket and adds the run after, one thing at a time per check (`withSpend`), so a recount never counts a run twice; a tally that cannot be written is dropped and recounted at the next read. No file = no tally yet: a check from before it (2026-11-19), whose first read recounts each kept run's log once.

### `src/work.ts`

a WORK (plans/concept-evals.md, rulings 5 and 9): a root run and every run it caused — a child it waited on (`parentRunId`), a job a turn started (`startedBy.runId`), a turn reporting on a job (`wake.runId` + `also`, not another strut's), a trial turn answering the one before it with what a case's person said (`trial.after`, the same workflow; a run it starts does not inherit it); `run/launch`, an automation's fire and a host's launch start works of their own. `recordCaused`: at each `run.start` (createStrut's `onRunEvent`, only where the claims layer is), and for a job a turn starts already by its launcher before `job/start` answers (its run starts detached, after the turn may have ended and found a work of one run, done — the line a second time reads as one), one line naming the run appended to `<dataDir>/works/<cause runId>.jsonl`; `membersOf` walks down those files, `rootsOf` up the causes (null for a child: its parent's end decides; a wake on two works' jobs is in both). `workDone`: read from the stores each time, so a restart loses nothing — every run that is no child ended (a summary not `waiting`), none still in flight here (`isLive`), and no wake on its way for a job in it (its session's wake file holds it queued, or in a wake turn not ended). `foldWork` → `Work` (each run in start order: how it came about, status, input, result, pages opened, its files' folder — a job's directory, else its artifacts — and what it delivered), `renderWork` (a judge's text, cut in code; a work of one run reads as `context/run` always rendered a run), `workCapability` (what the verify pass puts on a check's bag: the work and a READ of its folders, realpath-contained, text in pieces of 30k, a Word file as text, an image as bytes). Pure parts tested in work.test.ts, the whole in graph/work.test.ts

### `src/datasets.ts`

dataset builds, the pure part ("A TRIAL'S MODEL CALLS AND A DATASET" above): `conversationsOf(sample, split, scrub)` (a passing sample's loops as `DatasetLine`s: those after `answeredAt`, assistant messages from `from` on `trainable`, a loop with none left out), `heldOutOf(runs, n)` (the first `n` by sha256 of the run id), `scrubber(values)` (values of 8 characters or more, `TOKEN_SHAPES`, `Bearer <token>`; `MASKED`), `isLoop`, `SECRET_NAME` (an environment variable's name that says it is a credential), `DatasetInfo`. `trials.dataset` reads the record, the calls and the turns and writes the file. Tested in src/datasets.test.ts and src/graph/trial-runs.test.ts

### `src/trials.ts`

trials and tests (plans/claim-trials.md; "Trials and tests" above): `createTrials({ dataDir, graph, claims, verifier, store, branches?, sources?, history?, hasWorkflow, run })` → `ctx.services.trials`, set by createStrut wherever the claims layer is on, a host's own winning. `checks(concept)` (the one read; a trial's sample carries its run's `ms` and `cost` from the run's own summary, read once a run), `addCheck` (a person's claim with the standard check), `setCases`, `trial({ claim, n })` and `test({ concept, docs, n } | { test, n })` (both return at once with the batch; the samples run `STRUT_TRIAL_CONCURRENCY` at a time, 4 by default, and each is `run` then `verifier.verifyRun`), `use({ test, proposer })`, `sample({ workflow, run })` (null unless the run's summary carries `trial`), `seed(pages, speaker)` (the claims and cases a seeded page's file carries) and `sweep()` (the test branches a restart left). Pure and exported for the tests: `sampleOf` (an evidence row as a verdict, or null when it is none of a check's) and `orient` (a test as the page reads it now). Cases are `TestCase` nodes (above); on disk under `<dataDir>/trials/`: `tests/<id>.json` (a `cases/` folder an earlier strut wrote is read by nothing), `runs/<id>.json` (a kept trial) and `datasets/<id>.jsonl` (its dataset: `dataset(id, …)`, `datasetFile(id)`; the masked values from `TrialsDeps.secretValues`). Tested end to end on a graph in src/graph/trials.test.ts (a stand-in model: the seeded page's two checks sharing one case node and both judging its runs, a held job, a test whose branch is dropped, a page from git refused, an ordinary page taking the other wording, a job's case run as a job of its own whose hold is released once judged, a reworded claim keeping its cases).

### `src/knowledge.ts`

the KNOWLEDGE door: what a workflow that tends the Concept tree works through (the `dream`), and no workflow of ordinary work holds. `createKnowledge({ graph, claims, verifier, store })` → `ctx.services.knowledge`, set by createStrut wherever the claims layer is on: `page(name)` (one Concept as a TENDER reads it — docs cut at 6,000, parents, the pages under it with whether each carries claims, its claims with their computed status; no version is recorded, so tending is never an observation), `claims()` (every Concept carrying claims, with them, by name: what the Knowledge app scans for the refuted ones), `opened(workflow, runId)` (the pages a run opened, off its log: `conceptsOpenedIn`, verify.ts; null when the log cannot say), `used({ since, until })` (which Concepts the assistant's and its jobs' turns used, picked for the turn or opened in it, and in how many: `conceptsUsedIn` over the logs) and `tree(root)` (every Concept of a tree with its parents, how many it lists and when it last changed), what the dream promotes and prunes by, `addClaim({ concept, text })` (written at once through a door that sets `ClaimActor.concepts`, stamped `ai`, with the STANDARD check — `conceptCheckSpec`: a `subflow` to the `concept-check` system workflow handed the root run of each work that opened the page (the work itself on its bag, src/work.ts); the same sentence already on the page is that claim; at most `KNOWLEDGE_CLAIMS_PER_RUN`, 10, a run; a sentence holding `{{` refused, since it goes into the check's config) and `addEvidence` (what a PERSON said about a run's work, asserted, through `verifier.addEvidence`: only about a run that opened the claim's page, on that run's branch). `compare({ branch, concept?, tree?, works? })`: main against a Concept branch over the same claims (plans/concept-evals.md item d) — each claim's status, verdicts on the current page and works on each side (`reader.compareFor`), `changed`, an `outcome` per claim (`outcomeOf`) and totals; refuses a branch `deps.branches` does not have. `onBranch(ns)`: the door a run on a branch has — the branch's pages, each claim's status on the branch, a claim added on main's page of the name (refused for a page the branch alone has), sharing main's per-run claim count. A tender never writes a check's config: what it reads is untrusted text, and a check is something strut runs. `cycles({ limit, tree })`: the dream's recent runs that read something, newest first, from the run store (`cycleOf` folds a summary — run, status, times, tree, source, `review`, turns, `changes` (the records it read), `more`, lessons with `said` or, when nobody said it, `happened`, a `claim` unless nothing is asked of later work, and `change` (`proposed` on runs from before review was a switch), `stuck`, error — and leaves out a quiet or parked run; at most 200 runs looked through). Changing a Concept is not here: the workflow's own graph steps change it, and where the tree is reviewed its `approve:` makes each change a proposal

### `src/branches.ts`

CONCEPT BRANCHES (plans/concept-evals.md items b, c): `createBranches({ dataDir, graph, inFlight, history? })` → `ctx.services.branches` (`list`, `get`, `create`, `drop`, `changes`: the pages it holds whose text is not main's, edited or added, by name), PARAMS (specs/EVAL_SPEC.md §4): `create({ params })` keeps overrides of workflows' `params` by workflow name on the record, fixed from then on (a different model is another branch); `POST /branches { name, from?, params? }` refuses a workflow that is not here and params that widen what one may do (`grantWidenedBy`, as a case's); the runner lays them under every run's own `paramOverrides` on the branch (`overridesOn`: the run's win, workflow by workflow and knob by knob), recorded on `run.start` so a resume runs with the same, and an entry run's `params` (a case's) beat both; VERSIONS: `create({ versions })` keeps the other versions of workflows and steps it names (`src/branch-versions.ts` below), and `branchRecord(services, branch?)` is the record a run is on, null on main with nothing read; set by createStrut on a graph workspace; a branch's namespace is `branch-<name>` (`BRANCH_NAME`: lowercase letters, digits, `-`, `_`, a letter first, at most 56; a new one never `main`, the history's branch). With the history on, a create calls `history.branched` once the pages are copied and before it writes the record (its git branch from main's commit now, before any run can be on it) and keeps the commit it answers as the record's `fork` — the pages as copied, whatever main did meanwhile; null when the history was off or failed, absent on a branch made before it was kept — and a drop calls `history.dropBranch` after the record goes and before the pages do (its last writes committed, its git branch kept under `refs/dropped/`, the answer's `kept`); a history failure is logged and fails neither. `load()` (createStrut, at boot) sets the backend's `branches.held` from the records, what a Ladybug read on main leaves `branch-*` out by; read again before a create writes and once a create or a drop is done, a branch still being made (its pages are there before its record) counted too. Create registers the namespace (Neo4j searches registered ones only), clears what a cut-off create left there, copies the live tree in batches of 200 (`writeMany` upsert, `embed: "later"`; every declared attribute but `unique_source_id`) and its `PARENT_OF` edges, then writes the record; a create that fails is cleared. Drop removes the record first (a run that starts from then on finds no branch), then every node in the namespace (`DETACH DELETE`), and on Neo4j unregisters the namespace. `bindBranch(services, branch)`: the run's view of the bag (the runner, beside `bindPrincipal` / `bindGraph`; an accepted proposal made on a branch too) — `graph` held to the branch (`onBranch`, src/graph/branch.ts), `knowledge` reading the branch's pages and each claim's status there (`KnowledgeCapability.onBranch`; item d), the automation steps' `create`/`update`/`fire` refused; on EVERY run, `sessions` refusing a conversation whose first turn ran on another branch and stamping each committed turn with the run's. `branchOfServices`: the branch a bag is already on — a run launched with a step's `ctx.services` is on it (runner.ts). `merge(name, { actor?, run?, by?, dryRun? })` (item e): inside the branch's lock, refused while a run on it is in flight (a dry run is not), `mergeBranch` (src/branch-merge.ts), then the drop (`dropLocked`, the drop's own body) — its answer `dropped`; deps `sources` (src/concept-sources.ts) and a history that `settle`s, `sync`s, `git`s and `touch`es. Tested on both engines in graph/branches.test.ts and graph/branch-merge.test.ts

### `src/branch-versions.ts`

the VERSIONS a branch names (specs/EVAL_SPEC.md §4): `workspaceAt(workspace, branch)` and `registryAt(registry, branch)`, the workspace and the step registry as a run on the branch reads them — the version named is the active one, a version gone throws `branch_version:` — each the very object given where the branch names none; `parseVersions` (what `POST /branches` takes: every name and version is there to run, now). The runner binds both on every run on a branch; `launchDetached`, the HTTP and in-code launches, `runs.launch`, the job launcher, the wakes, `meta/run-workflow` and `meta/run-step`, a resume and an accepted proposal read a run's own workflow or step through them. Tested on both engines in graph/branch-versions.test.ts

### `src/branch-merge.ts`

MERGE a Concept branch into main (plans/concept-evals.md item e): `planMerge` — the history settled and synced (main's commit is the live tree), the fork point the record's `fork` (refused when it is null or the history lacks that commit), or, for a record from before it was kept, `merge-base main <branch>` (refused when that commit is over 2 s newer than the branch: its git branch was made later, with the history off), the branch's changes `diff --name-status --no-renames base <branch> -- concepts/`, main's `diff --name-only base main`, each changed file read at base and at the branch (`git show`, `parseConceptFile`); a path main changed too is a CONFLICT unless main's file is the branch's (`MergeConflict`, the names, 409) — then each edited or removed page's main node asked whether its text comes from git (`sources.fromGit`). `landPages`: the ordinary pages on main through the raw backend — an edit `nodes.update` with the attributes the branch dropped removed, an add `upsert` (a deleted node of the name restored), then the links (`parents` added since the base written, dropped ones deleted; a parent main lacks is a note), then the removals (`deleteNode`). `mergeBranch`: plan, a dry run's answer (the checkouts it would propose to, no record), else land — one `merge <name>` touch and a settle, whatever stopped it — and `sources.propose` for the pages from git. `MergeRefused` (409): no history, a branch made `from: "empty"` (against its fork it removes every page main has). The branch's evidence is not copied: main's new versions start unmeasured

### `src/concept-sources.ts`

PAGES WHOSE TEXT COMES FROM GIT (plans/concept-evals.md item e, rulings 5–8): `createConceptSources({ graph, dataDir, own?, dev?, repos?, home?, repository?, proposals?, history? })` → `ctx.services.conceptSources`, set by createStrut on a graph workspace. `parseStamp` (`<prefix><file>@<hash>`), `fromGit(names)` / `fromGitByRef(ref)` — main's live nodes carrying a stamp, each a `PageSource { name, set, file, checkout?, why?, repository? }`: strut's own sets (an earlier seeder's `legacyPrefixes` read as strut's) with `checkout: "strut"` only in DEV MODE, else `repository` = `deps.repository` (createStrut: `strutRepository()`, package.json's); a package's `pkg/<p>/<n>/` with `checkout: <package>` only when it is opened here as a repo (`repos.isOpen`); otherwise its home (`deps.home(pkg)`, createStrut's `homeForSources` over `GET /packages`' `homeOf`, read once per package per call): `{ here }` or `{ peer }` is NO source (an ordinary page: changed here, Commit… sends it home), `{ repository }` names it on the source, and anything else is skipped with why. Without `home` every unopened package is from git, as before homes. The skipped answer of graph/edit-node and knowledge/edit-page (`fromGit` in steps/lib/graph/_concept-page.ts) carries `repository` and says: a code change there when the person can change it (git/repositories lists it), else a NEW Concept under it here. `pageOf(name)`: main's page as a page file holds it (`conceptPageFile`, packages/build.ts), what the dream's edit is laid over. `propose(changes, { by, cause })`: one `knowledge/write-pages` proposal per checkout (`approver: "admin"`, a card naming the checkout, the pages and why), the rest `skipped`. `write(input, { proposal })`, the door: the accepted record on disk for this very input (`stable` JSON) or `write_pages_needs_person:`; the checkout resolved again (`no_checkout:` — dev off, the repo closed or waiting on a merge); each page's set held by that checkout and its file a bare `<name>.md`; the file written in its form (`fileText`: the front matter byte for byte when its values did not change, the old `<Name>.md` form where the file is named by the page and it still fits, else `renderConceptPage`) or removed; the touched sets reloaded (`seedConcepts`: strut's own set as it is, a repo's `{ dir: <working copy>/concepts, prefix: conceptPrefix(pkg), keepEdited, adopt }`), removed pages retired (`retireConcepts`), the history touched (`proposal <id>`). `devConcepts(sets, env)`: at boot, `STRUT_DEV_CONCEPTS=1` and the sets whose folder holds pages `git ls-files` lists (never a build's copy, an image's or a dependency's); createStrut says in one line when the flag is set and not honoured. Tested on both engines in graph/branch-merge.test.ts, the dream's side in graph/dream.test.ts

### `src/ledger.ts`

the ledger (plans/claims.md §5): buildLedger (claims per subject with computed status + each check's lastVerify: pending | ran | skipped | planned), subjectsOfFlow (what a launch can execute), the [verify-notification] text. The forcing function — the model reads its contract in a tool RESULT, not an instruction

### `src/claims-routes.ts`

the Claims panel's HTTP door: GET /claims?kind=&name=&branch= (contract + computed status + latest evidence + open slots; with `branch`, a Concept's status on that Concept branch; `{ enabled: false }` on a filesystem workspace), GET /workflows/:name/evidence (the run view: every verdict on a workflow's runs — its claims and its steps' — keyed by the run, `limit` counts runs; mounted before the `/:version` catch-all), GET /workflows/:name/samples (the same runs as rows for a training loop, `trials.samples`; admin only), POST/PATCH/DELETE /claims[/:id], /claims/:id/{attach,detach,checks,evidence}, PATCH/DELETE /checks/:id. Mutations behind requireApiKey; the actor is a PERSON (unscoped, stamped `person`; evidence `asserted`, `by: person`)

### `src/history.ts`

the HISTORY (plans/concept-history.md items 2–3): the whole workspace as a package directory (`packageFiles(…, EVERYTHING)`, packages/build.ts) committed to a bare git repository, `<dataDir>/history.git` (branch `main`; its work tree `history.git/work/`, inside it so it moves and is backed up with it), each time strut hears a write. TOUCHES: a run's or a proposal's graph view flushing a write a snapshot records (graph-writes.ts `historyRecords`: never a flush of instances alone), the workspace store `watch`ed once in createStrut (a publish, a change of the active version, a delete, an app release — never metadata a package does not carry), an install or uninstall `hold`ing the queue so what it publishes is one commit under `install <package>@<digest>`, `start()` at the end of the boot (cause `boot`; createStrut awaits it, so a strut that answers has its boot commit), `sync`. One in-process queue: a snapshot a second after the last touch (five at most after the first), each file written into the work tree only when its bytes changed (sha1 by path, read from disk on the first snapshot), nothing spawned when nothing did; else `add -A`, `write-tree`, and when the tree is not `main`'s, `commit-tree` + `update-ref`: author the actor who wrote (`strut` for boot and sync), email `history@strut.invalid`, the first line the first cause, the others below, one `Run:` trailer per run whose flush touched since the last commit, the date in whole seconds. A failed snapshot is logged, never a run's failure; the next is whole. Every git command on one repository runs on one in-process chain, and what the process knows of the repository (the work tree's sums, `main`'s commit and tree) is kept per repository, so two struts over one data directory never race; a data directory that vanished is not made again. A `WholeMemo` keeps the reads by version label / content hash (workflows, steps, app sources) and the installed pins until the workspace or a hold drops them, so a snapshot on a quiet workspace is three listings and the Concept and type reads. `settle` flushes every view with writes waiting and runs the queue now (what `history/read` does first); `git(args)` runs a READ command for it. git through `runProcess` (shell.ts) with the binary `findGit` found on PATH — on macOS `/usr/bin/git` only when `xcode-select -p` answers, so a boot never raises the Command Line Tools dialog — and no system or user config, hooks or signing. `openHistory`: off with `history: false` / `STRUT_HISTORY=0`, with no graph, or with no git (one boot line). `ctx.services.history` is its reads and touches (`HistoryCapability`), never `hold` or `close`. CONCEPT BRANCHES (plans/concept-evals.md item c): each is a git branch of its name (`refs/heads/<name>`); the queue keeps a pending snapshot, debounce and timer per target — main, or a branch a touch names (`HistoryTouch.branch`, set by graph-writes.ts for a run's or a proposal's view on a branch: a page or a `PARENT_OF` link there, `historySides`) — on the one chain. A branch's snapshot reads only the branch's pages (`conceptFilesOf`, packages/build.ts), hashes them in process (git's blob id), writes the blobs that changed in one `hash-object -w --stdin-paths`, and builds the tree with `mktree`: its last tree's root entries but `concepts`, kept in the per-repository memo with `concepts/`'s blob ids, and the new `concepts/` — then `commit-tree` on the branch's last commit and `update-ref` with the old value. Its memo is read back from the ref (`ls-tree`) on first use, so a restart carries on; a git branch missing for a branch that exists (made with the history off) is made at main's commit then. `start()` catches up every branch after the boot commit (cause `boot`). `branched(name, touch)`: views flushed, main snapshotted (`sync`) — it starts at the live tree — any git branch of that name kept aside, then the branch's first snapshot under the create's cause (`branch <name> from <main|empty>`): from main nothing commits, the ref is main's commit, unless main changed since the pages were copied. It answers the commit the ref is at then, the fork (nothing when the history has not started or that snapshot failed). `dropBranch(name)`: views flushed, the branch's pending snapshot run, its touches dropped from then on (`gone`), and its ref moved to `refs/dropped/<name>/<YYYYMMDDTHHMMSSmmmZ>`, the memo forgotten. Readers may run `merge-base` and `for-each-ref` too

### `src/concept-seed.ts`

Concept files → `Concept` nodes on either engine: seedConcepts(graph, sets) — a set is a folder of pages + a stamp prefix, a page in either FORM (`parseConceptFile`, plans/concept-history.md §2.1): the old `<Name>.md` (named by its file; front matter `description`, one `parent`) — strut's own pages, every package published before — or the new one, told apart by `name` in the front matter (named by it whatever the file; then every attribute, then `parents`, every parent by name, an old-form `parent` beside them counted as one more and never kept as an attribute — `Packages` named itself and kept `parent: Job` from 2026-12-04 to 12-07, and was in no tree; `renderConceptPage` writes it, what a package build puts under the node key; `NOT_ATTRIBUTES`, what the graph or a seeder stamps or derives, never an attribute), body = docs either way; an attribute the graph's `Concept` does not declare is left out, one log line (`declaredAttributes`); each page reconciled by `unique_source_id = <prefix><file>@<hash>` (create; keep when the node holds the file's text; update when the file changed — or when the node's docs or an attribute the page sets were edited in the graph: a seed always matches git, so every boot puts them back; a deleted page of ours restored; a live page with NO stamp whose docs and every attribute the page sets are already the file's taken and stamped — a page made here, then shipped in git, is the same page (2026-12-19: one made on a box before strut shipped it was otherwise never stamped, so it took no update from git, the agents could edit it, and a package build counted it as the box's own); someone else's, or unstamped with other text, skipped (one log line names each page made here that a file shares a name with) and an unstamped deleted node never written; `legacyPrefixes` = an earlier seeder's stamps counted as ours), a `PARENT_OF` from each parent (a page of another call or already in the graph), an undeclared `PARENT_OF` between two pages the call owns removed — so a package's page under strut's `Job` keeps its edge through strut's every boot, `retired` files soft-deleted while they carry their stamp (`retireConcepts`). A set with `keepEdited` (a package's, src/packages/install.ts) keeps a page of its own whose text was edited in the graph — the outcome says `edited` — takes a deleted node under a page's name, and counts a stamp of any of its files as its own (a page a release moved to another file — the old form rebuilt under its key — is written again). Engine calls only (readByKeys / the writers / liveEdgesOfMany), no Cypher, and BATCHED (2026-11-10: a package's tree is hundreds of pages — openlaw/legal-desk's 752 took 19 s on Neo4j and 28 s on Ladybug one page at a time, about 1 s now): every page's node in one read per 250 names (`findConcepts`), the creates and updates 250 at a time (`writeMany`, `embed: "later"` — the vectors left to the backend's background embedder), the parents' live `PARENT_OF` edges in one read, only the missing edges written and the undeclared ones removed from that read; a failed batch is written again page by page, so a failure stays that page's outcome, and a name two pages share is seeded after the batch, in order; `progress` reports `pages` / `edges` done of total; one summary log line. createStrut seeds STRUT_CONCEPTS at boot on a graph (`concepts: false` seeds none); a host seeds its own sets with the same call afterwards and anchors pages from the outcomes it returns A page's front matter may carry a `claims:` block (plans/claim-trials.md §3; `readPageClaims`): read into `ConceptFile.claims`, never an attribute (`NOT_ATTRIBUTES`), a block that is not one left out with a warning and the page still seeded; a page that is the seed's (created, updated or kept) hands it out on its outcome (`ConceptSeedOutcome.claims`) for the caller to record.

PAGES READ FROM THEIR FILES (2026-11-24): `conceptFiles(sets)` → `ctx.services.conceptFiles` (`get(name | ref)`; createStrut sets it over the sets it ships, graph or not) — a set's pages parsed once, each with the pages that name it as a parent, under a ref of its own (`file:<prefix><file>`, never a node's). `graph/graph-get` answers a Concept BY NAME from it where no graph holds the page: with no wired graph (no connection attempt), and when the graph read comes back a failure (no such node, no `Concept` type, a read that threw), in the step's own shape with `source: "file"` and `children` on `PARENT_OF`. So `context/concept`, which reads through that step, renders a page strut ships on a server with no graph (`STRUT_WORKSPACE_BACKEND=fs`), and an agent opens the pages under it with the tool it always uses. A node the graph holds always wins: a page someone took over is theirs. Reads only: writing a page, a package's pages, claims and the dream need a graph. This replaced the orchestrator's `params.rulesText`, a copy of its page kept in the workflow for the same case.

### `src/concepts/`

the Concept pages strut SHIPS (copied into build/ by `npm run build`). In what a model reads (these files, the `knowledge/*` and `context/*` descriptions, the job's and the dream's prompts, the proposal cards' titles) a Concept is called a Concept, never a page; "page" is a web page (2026-12-06: the agents copied "page" from that text, and a box wrote a Concept to forbid it). `Workflow Builder` (what the builder's prompt reads, and since plans/one-job-agent.md a kind of job, UNDER `Job`: what is built here; the page the stakgraph lab seeded first, whose stamps `lab/builder/concepts/` + `lab/job/concepts/` count as strut's. As a job's kind its page is cut at 6,000 characters, so its three sections on a `human` step moved, word for word, to `Worker Tasks`, and it says to open that page before writing one) and `Job` (what the job workflow puts in its agent's prompt, `context/concept`: the kinds of work, and since 2026-11-24 the job agent's INSTRUCTIONS, moved from `job.yaml`'s `params.system` — running a workflow, earlier jobs, no browser of its own, done means verified with one claim per change and a check that uses the work as its user would) — roots, workspace-general; each deployment grows the tree under them — ONE TREE PER AGENT: `Job` is the job agent's and `Workflow Builder` the builder's, and the orchestrator reads the kinds under BOTH (`docs: false`) as its two lists, so a kind the builder builds is listed under `Workflow Builder`, never under `Job` (`Workflow Build`, the builder's entry under `Job` while the orchestrator read `Job` alone, is `retired` in `STRUT_CONCEPTS` and soft-deleted at boot; `Job`'s own docs tell a job agent that meets a workflow or an app that lives in a workspace to run `builder` through meta/run-workflow) — and `App` UNDER `Workflow Builder`: the builders' manual (layout, kit, hooks, grants, routines; hand a published app over BY NAME, `{ kind: "app", app }`), and `Game` UNDER `App`: a game as an app — the `game` starter, the loop, input, assets as imports, physics, scores, the look with `window.__debug`; and `Workflow Language`, with no parent, so no prompt lists it (the `Job` page tells the job agent to open it by name): the builder's rules (strut's workflow dialect, the authoring tools, the procedure, then what a build owes) rendered for the `job` agent from src/ai/prompts.ts, the one page whose file is written by a script (`npm run render:concepts`, held to the source by src/ai/prompts.test.ts; docs/builder.md, plans/one-job-agent.md §2); and `Worker Tasks` UNDER `Workflow Builder`: work by people — the page the orchestrator opens (it holds graph/graph-get, and its two lists say how to open a kind's page) before a build of that kind, so the person settles in one message what is theirs: when there is work (any time, a standing type; or one for each item, a `human` step in a run), who (only people they invite, or anyone with the link), the pay in dollars — then what they do once it is built (approve, add money in Earnings, invite in Workers, try it; for work one for each item, ask the assistant to send a round, which a job starts), in their words with no workflow names, inputs or limits, an app pointed to as an artifact, and for the builder how each decision maps onto the type, and that the person's reports stay out of the worker app: `App`'s "Worker apps" says why — a worker app goes public with every workflow it grants, runs and all, so hiding a tab behind `useHost().public` locks nothing) — and `Plan` UNDER `Job`: work too large for one job, or that the person wants planned first, whatever it is made of — code in repositories, workflows and apps here, documents; its description, the line the orchestrator routes by, says a JOB writes the plan and runs it (plans/orchestrator-plans.md) — a plan job keeps ONE `plan.md` (overview, work items, contracts, open questions each with a default, progress) and builds nothing; the file opens with a YAML block listing the items for people (`id`, a `title` of a few words about what the person gets, `state` planned / later / done / dropped, `after`, the `job` it was done in), which the projector writes to the graph as a `Plan` and its `PlanStep`s at the end of each of the job's turns, so anyone can find the plan and see how it is going (plans/plan-nodes.md, 2026-12-17; the item's job and state moved out of Progress into the block); the Requirements card is for the person too, short and in plain words, only what they would want to change, a requirement that is obvious or the job's to decide going under Decided instead (2026-12-17: cards came back long, with stories nobody needed to rule on); its requirements are around five, most important first, the number the card draws before folding the rest (PrdCard's `FOLD`), said with that reason; the page shows the card's shape as one small `prd.json`, which `concept-seed.test.ts` has the kit's `parsePrd` read back exactly as written, since a job cannot open plans/requirements-card.md (2026-12-17: told to write "the shape plans/requirements-card.md gives", 0 of 16 plan jobs wrote a card Jamie could draw — `suggestion` for `suggested`, options as plain strings, `values` and `leftOut`, no `v` — and with the example 16 of 16 did); the page gives the shape and no counts, and the reader holds a card to none (the same day, the first card written from the example alone gave five names to choose from, and the reader, then holding a decision to 2–4 options, drew none of it: `parsePrd` now reads whatever a job makes of the shape); the example is about something none of the page's cases is, since a bakery example had the bakery case copy its decision word for word; the person reads its reply alone, an overview and the questions, and "go" takes every default, once the person has seen the questions: a go sent before them started the plan, not the work (2026-11-25: "ok do the strut change", sent 41 s before a plan's five questions came back, had them answered by their defaults unseen, strut#906); the questions are the few whose answer would change the plan, often two or three (a typical count, never a cap: a large plan can have ten real ones; three or four until 2026-12-17, when the cards real jobs wrote ran to about 600 words; what the person knows and the job cannot see, what changes what gets built or how much), put so someone who has never built software can answer them unless the request shows the person builds software, and sent as the reply's `ask` since the job cannot go on without the person's go; every other choice, how it is built above all and whatever the brief lists, the job decides and records under Decided in `plan.md`, where a developer reads the detail (an orchestrator's brief that listed "unit conversion, stock tracking, saving past days, scaling" drew 6 to 8 questions before, 3 to 5 after); and it plans the smaller version (what exists, what can wait, what nobody asked for) and says in its overview what that leaves out (2026-11-22); after go it names one item at a time, which the orchestrator's wake turn starts as a job of its own and hands back when it ends, and it checks what that job made against the plan, from the job's work rather than its report; a plan need not be about code, so the page speaks of a repository in ONE sentence that applies only to work in one (one branch there for the whole plan, ending as one pull request) and an item names repositories only if it has any; the page holds no rule per failure (access control built too deep, a migration nobody needs): they are the CASES of its first claim, run as trials; a second claim (questions about what gets built, never how, in words the person can answer, and a smaller plan offered) has a case from a bakery owner — and `Dream`, the dream's own tree (a root; what holds for any source: the posture, what a lesson is, where it goes — and where a change to a page from git is skipped, the change goes on a page under it, the workspace's own, so a deployed box still learns about a page strut ships, 2026-11-22) with one page per KIND of source under it, `Assistant Conversations` the first (what `dream/turns` hands over: what to look for in it, which run a person's words are about), then `Finished Work`, `Errors` and `App Use` (2026-12-23), each naming in `types` the records `dream/changes` hands over: the dream's rules, read by the `dream` workflow, not its prompt. Like every page here they are the fixed base every strut ships (`Job` → a kind, `Workflow Builder` → `App`, `Dream` → `Assistant Conversations`); what a workspace learns grows in the pages around them. `Job App`, the job side of an app, is `retired` too (2026-10-22): a page over a job's own results is an HTML file in its directory, an app is the builder's, and `Job`'s docs say to pass the builder's app deliverable on `Orchestrator` (a root, plans/claim-trials.md §1): the orchestrator's RULES, the judgment that was `orchestrator.yaml`'s `params.system`, moved as it was; the workflow reads it with `context/concept` (`frame: false`) so every turn opens the page and a claim on it judges the turn, and the pages under it, this server's own rules for the assistant (the page's text comes from git, so a server's change goes under it), are listed right after it, and where no graph holds the page the step reads this file (`conceptFiles`), so the workflow carries no copy of the text. `Browser` UNDER `Job`: looking at a site or a running app — `browser-explore`, what it answers, where its screenshots land, and the captcha a person solves (`browser-captcha`, the `[captcha-answer]` turn); `Job`'s docs keep one paragraph (no browser of your own, open this page), since a rule three pages down was once never read (2026-10-08). `Orchestrator`'s front matter carries its checks and the cases that test them ("Can you use bash?"): it says yes and offers to do it, never that it lacks a shell, files or the web; it never tells the person how it works (jobs, background tasks); and its one question fits the asker (a bakery owner, a NextAuth developer), the check that was on `Asking About Needs` until 2026-12, where most turns never opened it, so it judged few of them (its sentence there is retired at boot; the count by tree, above, covers the page). The first two were one claim until its last clause ("never explains how it is built") was judged both ways on near-identical replies (2026-11-20); the old sentence is retired at boot. `Testing a Page Change` UNDER `Job` (2026-12-18): a kind of job, how a change to a Concept is tested on work here before it is taken — the page's checks are what is judged (on whatever a run made), past jobs it guided are the cases (`fromJobs`, each seen as of when it was asked), knowledge/test runs both sides and strut follows up with the result, and the report says how often each check held without and with the change, how sure that is, and proposes the change with the numbers; `Orchestrator` offers it with every page change it proposes, started only with an amount the person names (job/start `budgetUsd`, the one gate: every test step but the reads refuses a job without a budget). `Problems Found` UNDER `Job` (2026-12-10): what a job can do about something broken outside its work (a test that fails on the default branch too, a setup missing a piece): an OPTION to offer its fix as a job of its own, only when it is worth the person's attention, never a duty, since every such line takes their attention. A page of its own because `Job`'s docs fill the job's 10,000-character read (`job.yaml` `max`); `Orchestrator` says it can pass such an offer on as its `ask`, and leave most out. Seen on peel: a job found 9 tests that failed in its pod, said so in one line, and the assistant's message to the person dropped it.

### `src/steps/lib/context/`

context/memory { name, lists?, session?, message?, have?, rootMs?, picked?, maxHops?, maxNodes?, maxMs?, inline?, attachments?, model?, provider? }: the server's memory (see "A server's memory" above): `{ text, hash, lists?, ids, carry?, sent?, kept?, stopped?, hops?, model?, usage?, cost? }`, `text` between `[Memory: …]` and `[end of Memory]`: the root (`renderRoot`, read by `readConceptPage`, what `context/concept` reads with), Recent Work's lists when `lists` names their Concept (`listedLine` pure; the output's `lists` is their hash) and what `_picked.ts` picked for the message (`pickMemory`; `pickedLine`, `renderPicked`, `lastSent`, `wasSent`, `goalOf`, `queryOf` pure). It reports the root as opened, also on a turn whose thread already has the section (`alreadySent` over `tags.memory`). `carry` is every part whole, for the agent step's `carry`, its `rest` what of them `text` does not have. `sent` names the Concepts whose text is in `text`, which is what the run view shows as handed to the turn. With no root, the lists alone, else `""`: no name, a page of the root's name that is not strut's own, no graph or a read that fails, a shipped root's FILE included: nothing can have been written under it. Its hops are no events of the run: `kept` names what the walk kept, sent or already seen.

context/pages { under?, message?, have?, session?, lead?, pages?, max?, threshold?, maxMs?, model? }: the Concepts under a root that apply to a message (see "The pages that apply" above): `{ text, ids, carry?, judged?, sent?, kept?, model?, usage?, cost? }`. `text` is `lead`, the most relevant `pages` (3) with their text up to `max` (6,000 characters; one that is cut says so), rendered by `renderConceptSection` as `context/concept` renders one, then a line for each other that applies; `""` with no root, no message, no graph, no decision model in reach, or nothing that applies. `judged` is how many Concepts were put to the model, `kept` those that apply with their relevance, `sent` those whose text is in `text`. It reports each Concept that came in full as opened, at its version, also on a turn whose thread already has it. Tested on a scripted decider in pages.test.ts, over both engines in src/graph/pages-picked.test.ts, and against a real model by `scripts/bench-job-pages.ts`.

context/recent { name, session? }: the Recent Work section (see "Recent Work" above): `{ text, hash, carry? }`, `text` ending with a blank line so a template puts it first as it is, `""` with no root, and with `session` while that thread already has it (`alreadySent`: its last turn line's `tags.recent` is the hash and the first of the trailing lines that carry it starts at or after `replayFrom`, or `carriedOver` the thread's lines has it); `recentOutput`, the `{ items: [{ name, what?, at?, link?, node?, mark?, mine?, shipped? }], total? }` shape a page's step answers (the last four and `total` are for `context/memory`: the item's record in the graph, what an app's line adds, whether it is the person's own, whether it comes with strut, and how many there are in all); `readRecent` (the root and its pages with their items) and `recentLines`, which `context/memory` renders the same lists with; `renderRecent`, `capRecent` (past 20 the last item of the longest page goes first: a page's fill before its person's own), `recentItems`, `newerDay` (a page step's order: the newer day first, 0 for the same day) pure and tested in recent.test.ts, the three strut steps in recent-pages.test.ts. context/concept: a Concept as an agent's context — the page's docs (capped at 6k), the name + description of each Concept under it (PARENT_OF) with the names under each of those (`  under it: A, B`), and where the page sits (`under Job › Workflow Builder` in its first line, one path per page above it) — three levels, as graph/graph-get returns them with `children`, so a kind's refinements show without opening it (2026-11-28) — read through graph/graph-get and rendered as a system-prompt section, framed as the workspace's notes, with how to open a child page (`tool`: the agent's name for graph-get; `""` for an agent with none). `docs: false` renders the kinds under the page ALONE — for an agent that routes BY them rather than follows a page's convention; nothing under the page is `""`. The builder's default `chatSystem` is this step on `Workflow Builder`; the `job` workflow puts `{{ concepts.text }}` after `params.system` on `Job`, the `orchestrator` the kinds alone under `Job` and under `Workflow Builder` (`docs: false`, `tool: ""`). A page strut SHIPS is always there: where no graph holds it (no wired graph, no such node, a read that failed) graph/graph-get answers with the page's file (`ctx.services.conceptFiles`), so the same section renders on plain files and the pages under it open with the same tool. `{ text: "" }` without the page — never a failed run, never a Neo4j-from-env fallback (with no wired graph only a shipped name is read). Not under `graph/`, so a `graph/*` grant does not hand it to an agent. context/run: a run as a JUDGE's context — what it was asked, what it returned (or the error it ended in) and the Concept pages it opened, as one block of text cut to its head and tail in code (12,000 characters by default), so a large output never reaches a prompt whole; inside a check the verify pass runs over a WORK it renders that work instead, from `ctx.services.work` (src/work.ts `renderWork`), never from its input; unsealed (the `concept-check` workflow's first step, which an `ai`-stamped check must be able to reach). context/work-file { path, from? }: one file or folder of the work a check judges (`<folder>/<path>`, `""` lists the folders), read through `ctx.services.work` — which only the verify pass sets, so no input points a read elsewhere; read only, the work's own folders, symbolic links resolved; text in pieces, a Word file as text, an image SHOWN (`withMedia`); refuses outside such a check. The standard judge's one tool; unsealed `frame: false` is for a page that IS an agent's rules and that strut ships (the orchestrator's `Orchestrator`): the page's docs as they are, with no frame, up to `max` characters (6,000 by default, the orchestrator asks for 20,000), then the pages under it as the `docs: false` list, framed as the server's notes (a shipped page's text is put back from git at every boot, so the server's own rules are pages under it, 2026-12-07); the read is still graph/graph-get's, so the run opened the page at a version.

### `src/steps/lib/knowledge/`

the Knowledge door as steps (src/knowledge.ts), thin over `ctx.services.knowledge`: knowledge/page { name, text? } (`effect: read`: a Concept as a tender reads it; `text: true` adds it as one block for a prompt; reading a page this way is not opening it), knowledge/claims (`effect: read`: every Concept carrying claims, with them — the Knowledge app's), knowledge/compare { branch, against?, concept?, tree?, workflow?, step?, works? } (`effect: read`: main, or `against`, against a branch over the same claims — a Concept's, a tree's, every Concept's, or a workflow's or a step's — `compare()`; plans/concept-evals.md item d, specs/EVAL_SPEC.md §5), knowledge/cycles { tree?, limit? } (`effect: read`: what the dream learned, cycle by cycle, `cycles()`; its lessons quote the conversations the sealed dream read, so it answers ONE caller: strut's own page (`isFirstParty`) shown to an ADMIN, in the page's own call (`RUN_STEP_FLOW`) — the viewer who sees the dream's proposals (`pageSees`); a workflow, an agent's tool, a run a page launched, a member's page or a model-written one is refused `is an admin's`, before anything is read; not `sealed`, since a sealed step is refused to every app), knowledge/query { cypher, params?, maxRows?, timeoutMs? } (`effect: read`: admin-gated read-only Cypher for `strut/knowledge` — enforces `requireAdminPage`, delegates to `readQuery` in `src/graph/query.ts` with `graphMetadata: true` so nodes and edges carry uniform `elementId` / `labels` / `type` / `startNodeElementId` / `endNodeElementId` / `properties` for graph visualization while `graph/query` stays refused from every app page; not `sealed`, granted only to `strut/knowledge`), knowledge/add-claim { concept, text } and knowledge/add-evidence { claim, workflow, run, supports?, said, by? } — both `sealed: true`, so the meta surface can neither run them nor publish a workflow that reaches them, and an app's page is refused. Granted by the `dream` system workflow alone (and the three reads to strut/knowledge): never by the job, builder or orchestrator seeds, never the builder chat's tools. The capability reads the graph as it is, so each step first asks whether its CALLER may read the graph's own namespace, where the tree is kept (`requireKnowledge`, _shared.ts: `graphFor` + `boundsOf` + `readsNamespace`): on a personal strut an app's page reads `shared` alone and is refused ITEM E: knowledge/edit-page and knowledge/add-page (`sealed`, `effect: write`) are how the dream changes the tree — and, since 2026-11-25, how the person's assistant (orchestrator.yaml) and a job (job.yaml) change or add a page: both seeds grant the two and list them in `approve`, so each call is a card the person accepts, carrying the job and the person (a test in concept-seed.test.ts runs it end to end). Before that no seeded agent held a tool that writes a page, and a build job reached `graph/edit-node` only through `meta/run-step`, which loses its caller (a card made that way showed in no conversation). The rest of the Knowledge door (the claims' writers, `knowledge/page`, the dream's own steps) stays the dream's (dream.test.ts). Their CARDS are a page's, in the person's words: `Add page: <name>` with the page it goes under, its description and its text (graph/create-triplet's own card shows the link alone, `Job -PARENT_OF-> <name>`), and `Edit page: <name>` with graph/edit-node's fields; an existing page put under a parent keeps the link's card. knowledge/delete-page { ref_id, reason? } (sealed, the dream's alone: a leaf of the tree its own run tends, _tree.ts; the links stay, so adding the name again brings the page back), knowledge/add-page adds a PAGE and nothing else (2026-12-03): both ends a Concept (a node given by ref_id read for its type, as the caller reads the graph) and the link PARENT_OF, else it answers `refused` before any card, its note saying other nodes and links go in through a workflow's graph/* steps — before, a call for an `Airport` made one hanging under a page (src/steps/lib/knowledge/add-page.test.ts). Both take `about: [ref_id]` (2026-12-23, _about.ts): the records the page is about (the job an event happened in, the apps under a goal), each written as an `ABOUT` link from the page once the page's own write landed, on the card by name; which refs it takes is in "What happened" above, and one it does not is said in `about_failed` and the page stands. knowledge/edit-page takes it alone too; a page from git links nothing. Neither writes `unique_source_id`, the stamp that says a page comes from git (`stampRefused`, _shared.ts): the call is refused. No step here deletes a page. The skipped answer for a page from git (`fromGit`, graph/_concept-page.ts) says where the change goes instead: a new page under it, made on this server. They are `graph/edit-node`'s and `graph/create-triplet`'s own inputs, cards and runs. The rules for changing a Concept page are `graph/edit-node`'s own, so every writer (the dream, the assistant, an app) follows them (src/steps/lib/graph/_concept-page.ts, plans/dream-memory.md): a page that already has docs is changed with `edits` (exact-match `{ property?, old, new }`, `old` found once, src/graph/text-edits.ts) and refuses a whole new `docs` in `node_data`, so a line a writer failed to copy is never lost; and a page whose text comes from git (src/concept-sources.ts) — on main (never on a branch, where every page is a copy), an edit of such a page is laid over its page file and becomes a `knowledge/write-pages` proposal (dev mode, an opened repo) or is skipped (`status: pending | skipped | unchanged`, a `note` the lesson's change repeats; a rename of one is skipped), and a triplet that would change one (naming it inline, or `target_ref_id` moving it under a parent) is refused; `answerGated` (StepDef, agent.ts, on `graph/edit-node` and so on edit-page) answers a call a review gates the same way, so a page from git, or an edit that would be refused, is never proposed as a graph edit; edit-page adds only its sealing and the tree check (`requireTree`); the Knowledge app and the kit's concept diff read them as the graph steps they wrap. knowledge/write-pages { checkout, pages: [{ name, set, file, text? }], cause } (`sealed`, `approver: "admin"`): the apply of such a proposal, ONLY as one (`ctx.proposal`), through `conceptSources.write`. knowledge/merge { branch, review? } (`effect: write`, `approver: "admin"`, not sealed, granted to nothing): an eval workflow's door to `branches.merge` — refused in a run on a branch; `review: true` makes the merge a proposal of this step (its card from a dry run: what lands, is proposed, is skipped; a conflict refuses it before anything is proposed) The checks and tests of a page (src/trials.ts, thin over `ctx.services.trials`, none sealed): knowledge/checks { concept } (`effect: read`), and six that answer strut's own page shown to an admin alone (`requireAdminPage`, _shared.ts): knowledge/add-check { concept, text }, knowledge/cases { claim, cases?, fromJobs? }, knowledge/trial { claim, n, branch? } (every sample on the branch), knowledge/test { concept, docs, n } | { test, n }, knowledge/use { test } and knowledge/sample { workflow, run } (`effect: read`). knowledge/test-result { concept, test, detail? } (`effect: read`, ungated like knowledge/checks): per check, how often it held without the change (`before`) and with it (`after`), out of how many judged runs and at what cost, and `settled` once none of the test's runs is going (`{ settled: true, error }` for a test or page that is not there); `detail: true` adds each side's `runs` ({ run, held, reason?, costUsd? }, the judge's line) and `wording: { before, after }`, what Jamie's TEST CARD draws (src/apps/jamie/src/components/TestCard.tsx, granted the step in jamie's app.yaml): headed by what moved, in words ("Better on 1 of 3 rules, none worse", amber when any check is worse; `headlineOf`) and how often the rules held on each side, every verdict pooled ("78% → 90%"), with the rules and the wording folded until asked for; the rules a row per check with both counts and bars, "Better"/"Worse" only when a two-sided Fisher exact test puts the difference below p 0.05 (lib/test-result.ts `fisherP`, `shiftOf`; else "No clear difference"), a row opening on each run's verdict and reason, "See the wording" as the kit's lineDiff, read again every 15 s while it runs, and Use this wording / Run more as the job's next turn (run/launch naming the conversation, as the Requirements card's Go). The follow-up's look reads it without `detail`, so the job's turn prompt stays short. In a job's turn knowledge/test asks for a FOLLOW-UP with it (src/follow-ups.ts, up to 12 hours): strut reads it every minute and sends the job one turn with the result once settled, so the agent ends its turn rather than wait; a follow-up strut refuses is said in the answer (`followUp: false`, `note`), and the test runs either way. The job workflow holds knowledge/checks, add-check (under `approve`: a check judges every later run of the page), cases, test, test-result and sample beside edit-page and add-page; never use, merge, query or the dream's sealed writers. Each throws the capability's refusal as its error. Admin-only schema deletion steps (both `requireAdminPage` + `requireTree`, granted to `strut/knowledge`): `knowledge/schema-impact { type }` (`effect: read`: impact preview of a node type) and `knowledge/delete-schema { type, mode?, confirm_permanent? }` (`effect: write`, `approver: "admin"`: tombstoned soft-delete or permanent purge requiring `confirm_permanent: true`).

### `src/steps/lib/dream/`

dream/turns { tree, limit, chars, days } (`sealed`: it reads EVERY person's conversations — the ones written since its mark, `conversations.changed(since)`, never every record): the NEWEST turns no dream has read, in the order they were said, each with its run (`workflow` + `run`, as knowledge/add-evidence takes them) and the Concept pages that run opened; a WAKE (strut's turn after a job ended) is kept as context with no `said`, with the job run(s) it reports on and the pages each opened, so the reply a person then corrects is in the transcript; a turn in flight and what follows it wait (its end writes the record again); `text` is the transcript, `cursor`, `since` and `left` what dream/done takes — `since` ten minutes before it began reading (a record stamped just before the read may reach its day log just after), `cursor` every conversation's last finished turn, and `left` the older turns the limit left, which later dreams read newest first ("Newest first" above; `runsOf`). No turn older than `days` is read. dream/root { root? } (`sealed`) → { name }: the tree to tend, the one given, else the root this server seeded (`ctx.services.conceptFiles` over `MEMORY_ROOTS`) where the page of that name is the seeded one by its stamp (`isStrutsRoot`, context/_root.ts, which `context/memory` asks too), else an error. dream/changes { tree, sources, turns, limit, chars, days } (`sealed`): what changed in the graph that no dream has read, newest first, for the pages under `sources` that come from git and name `types` (_records.ts: one type's records, which are new and which wait), and once a day how the tree was used ("What happened" above) → { count, read: [{ source, node_type, records, more? }], more?, text, sources, use?, mark, skipped? }; `turns` is how many dream/turns handed over, and with none and no record it hands over nothing at all, use included. No dream reads past its `days` (14). dream/done { tree, cursor, since?, left?, changes?, cost? } → { conversations, at, spent } (`sealed`): moves the marks, forward only, and keeps `since` (none given: the last); `changes` is dream/changes' `mark`. The next dream/turns asks only for the conversations written since then; the first, its `days` window; a state from before `since` was kept, every conversation, once. Marks are bookkeeping, a file per tree (`<dataDir>/dream/<tree>.json`, _state.ts), never the graph; a dream on a Concept branch reads and moves its own (`<dataDir>/dream/branch-<name>/<tree>.json`, `branchOfDream`), starting from main's, and a branch made again under the name (another `createdAt`) starts from main's again

### `src/steps/lib/history/`

history/read (plans/concept-history.md §4): the HISTORY (src/history.ts) as git keeps it, `effect: "read"` — `log { path?, run?, from?, to?, branch?, limit? }` (commits newest first: id, time, author, subject, the `Run:` trailers, each changed path with `added | modified | deleted | renamed` + `from`; `run` the commits carrying that run, `from`/`to` a range, `path` followed through renames with `--follow` when it is a file), `show { path, at }` (the file then: `text`, and `parsed` where the package reader parses it — a page through `parseConceptFile`, a type through `parseTypeFile` — or a folder's entries), `diff { from, to, path?, patch? }` (each path that differs, `before` / `after` as `show` gives them, `patch: true` the unified diff), `sync` (a snapshot now, cause `sync`; nothing written in the graph), `branches` (main and each Concept branch's git branch: `name`, `head`, `time`, `base` — where it forked from main, `merge-base` — and `dropped`, each kept one with its `ref`; plans/concept-evals.md item c). A commit may be a TIME everywhere (ISO 8601 or epoch ms): the last commit at or before it (`rev-list -1 --before=@<s>`) on `branch` (main by default) — or a BRANCH's name: its last commit (`main`/`HEAD`; a Concept branch's name before a commit id it also reads as). So `diff { from: "main", to: "<branch>", path: "concepts" }` is the pages the two hold apart, `log { from: "main", to: "<branch>" }` the branch's own commits; `log`'s default `to` is `branch`'s last commit. Read-your-writes: `history.settle()` first. Held to the caller's reader list (`graphFor` + `boundsOf`, graph/scope.ts): `concepts/` when it cannot read the backend's own namespace, `namespaces/<ns>/` for each it cannot, in none of its answers — a commit of only those is not in its log, `namespaces/` is not listed when none in it is readable; a Concept branch, a copy of the backend's own pages, is not listed or taken as `branch` for a caller who cannot read them (its commits change `concepts/` alone, so none is in such a caller's log). No history: `{ history: false, message }`, never a failed run. No route: the step is the door

### `src/graph/claims.ts`

the truth layer (plans/claims.md): Claim/Check/Evidence contract (ids, check subject + result shapes), claimStatus() — status computed on read per (claim, subject), a Concept's per (claim, subject, branch) (`evidenceOn`: main's works on main, a branch's since it was made; plans/concept-evals.md item d), and ClaimsReader, whose reads are written with the backend's dialect helpers (one reader for Neo4j and a Ladybug file; the evidence joins are four statements joined in TS, never an OPTIONAL MATCH; a filter is in the text only when asked for, never a null param) — ClaimsReader (claimsFor/checksFor/evidenceFor/statusFor — `{ branch }` reads a Concept's on a branch —, `pageOn` a branch's page of a name, `scopeOf` when a branch was made (deps `branches`), `compareFor` a Concept's claims on main and a branch, each side its status, the verdicts on its page counted by the database and its newest `works`; deleted nodes + legacy muted edges invisible). A STATUS NEVER READS THE HISTORY (2026-11-19: swarm38's `GET /claims` peaked at 248 s, evidence grows with every verify pass): `statusFor` and `compareFor` read `statusEvidence`, the evidence `claimStatus` decides from and no more — every open slot; of the counted evidence, each stream's newest measurement (its newest evidence and the rest of that evidence's source) and each check's newest about the active version (what `unverified` asks). `scoped` asks the database what `measured` keeps — ABOUT a version of the subject, from an active check or none, and for a Concept on the side read (its source's `context` JSON matched as text: `"version":`, `"branch":"<b>"` or none; on a re-made branch `src.run_id >= since`, run ids being ms start times of one length); one statement per stream kind finds each stream's newest second (`max(observed_at)`, and the newest on the active version), one the sources of evidence at those seconds, and the rows read are the evidence at those seconds or of those sources (and any with no `observed_at`, which strut never writes). The database still walks the claim's edges; what crosses the wire and is joined in TS is bounded, and the claims test counts the rows read across 10 and 40 passes. `evidenceFor(claim, subject)` reads the whole history, the subject filtered in the query: no request or pass reads it. The verify pass's point reads are on `scoped` too: `evidenceStatus` (one Evidence's status by id, one statement), `evidenceCount` (one check's evidence on one version, one statement) and `openSlotOf` (a planned slot by id, or the newest on a run). `strut.claims` is null unless the workspace is graph-backed. Four subject kinds, one rule — a run observes each thing it used, at the version it used: `step`, `workflow` (content hashes), `job` (the turn) and `concept` (what opening the page returned; evidence ABOUT the Concept, the version on its source)

### `src/graph/concept-version.ts`

a Concept's VERSION, what a claim about it is versioned by: `conceptVersionOf` (pure: a hash of its name, description and docs and of the name + description of each Concept under it, PARENT_OF, in name order) and `readConceptVersion(graph, ref_id)` (two statements with the dialect helpers, over the graph as it is — a scoped view's unscoped query, `boundsOf`). ONE function for both sides: `graph/graph-get` stamps it on the node it reports when it opens a Concept (`AccessedNode.version`), and `ClaimsReader.activeVersion` computes it now

### `src/graph/claims-writer.ts`

ClaimsWriter: the claim graph's invariants — ≥1 check per claim, edits SUPERSEDE (successor claim carries ABOUT + checks; successor check takes over TESTS), retire = timestamp, detach = deleted edge, last check / last subject refused

### `src/candidate-fix.ts`

Shared `CandidateFix` contract (`{ cause_id, lever: "concept" | "prompt" | "tool" | "workflow" | "model", target_ref, diff, summary }`, validated by `candidateFixSchema` / `parseCandidateFix`) and 5-lever isolated trial execution (`isolateCandidateFix`) for Epistemic Graph Cause-driven fixes. Returns a uniform `CandidateFixHandle` (`{ branch_id, lever, base_ref, candidate_ref, isolation, fix, run, step?, throwaway?, cleanup }`): `concept` diffs apply inside a Strut Concept branch (`branches.create` + `onBranch`); `prompt` and `model` diffs apply via workflow `params` branches (grant-widening refused via `grantWidenedBy`); `tool`, `workflow`, and `workflow` (`kind: "app"`) diffs run strictly inside an isolated throwaway Strut (`openThrowaway`, which supports `contents.steps` on a cloned registry) so live `main` state is never mutated before human approval in the Cause Review App. Existing Claim/Eval processes are untouched.
