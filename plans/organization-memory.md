# A box's memory: what a turn knows before it starts

Status (2026-12-22): a plan, nothing built. It came out of one discussion
with the owner that day, which started from `graph/walk`, the `decide`
step (stakwork/strut#1426, merged the next day) and Anthropic's "The components of agent
memory" (https://www.anthropic.com/research/components-of-agent-memory).
The owner's rulings are marked in "Decided". The rest is mine, each open
question with a default.

Companions: `plans/graph-walk.md` (the walk), `plans/recent-work.md` (what
this later replaces), `plans/synthesis.md` (the canvas's own upkeep),
`plans/experiments.md` and stakwork/strut#1427 (how it is measured).

## The ask

The owner:

- *"the ideal use case is "organizational knowledge" - another seeded
  concept tree in the orchestrator that maintains itself and makes the
  model smart and quick."*
- *"the overall goal is to get the orchestrator to instantly know about
  some stuff."*
- *"strut apps are the primary use case of strut"*. He wants to know
  *"which apps are being opened the most? Or worked on the most? Or by the
  most people? Which have real external users (visitors) and might be prod
  apps? Which are being quirky lately and having the most problems?"*
- *"Making a CAUSED edge from a job to an error (maybe prs error also?)
  would be amazing for long term memory"*. Errors are *"a way for the
  dreaming to make very intelligent learnings about the cause of things."*
- *"couldnt the dream keep 75kb and the walk trim it instantly to 25kb
  super cheaply and quickly?"*
- *"dont forget the links to Person nodes … the decision model can be fed
  the name of the person who is asked, so each person gets their own
  slice"*.
- *"the simple approach is to make one single dream right? … On a local
  peel its good for local memory, on a stadeum server its good for
  organizational brain."* And: *"If messages should be private, then you
  just dont send them to the graph!"*

His example of it working: a session printed a secret by mistake, and a
later, unrelated session cited the mistake and avoided it.

## The picture

Two layers. The first exists today.

| Layer | What it is | Who writes it |
| --- | --- | --- |
| Records | What happened: apps and their versions, jobs, pull requests, runs, people, a package's own nodes | Strut, as it happens |
| Pages | What was concluded from it: a goal that groups work, a lesson, a cause | The dream |

**A record shows up on its own.** A job is found the minute it starts, an
app the minute it is published. No page is needed and the dream need not
have run. A page adds only what no single record says.

Before a turn, strut hands the agent two things:

- **A small part that is always loaded:** the root page and the few lines
  that matter whatever the message says.
- **A part picked for this message:** a decision model weighs the rest,
  records and pages alike, against the message and who is asking.

The agent opens anything deeper itself, as it does today.

## What is there today

| | Today |
| --- | --- |
| What a turn is handed | Its rules page, the kinds of job, and Recent Work: fixed lists of the person's newest jobs, apps, workflows and packages, the same whatever the message says (`context/recent`). On Peel, also the `Personal` root (`context/concept`). A job is handed neither tree |
| An app, to a turn | Its name, title, whose it is and its description (`app/recent`) |
| The walk | `graph/walk`: a decision model judges each neighbor by its name and one line. Seeds are ref_ids OR a search, never both. No seeded workflow runs it before a turn: an agent calls it as a tool |
| The dream | One workflow, off until a host switches it on. It reads chat turns from the conversation files, tends the tree `Personal` by default, and writes pages, claims and what a person said. It ships off, and Stadeum's setup neither switches it on nor seeds `Personal` (not checked on a live box) |
| An app's use | Every call a page makes, per app per minute, with failures and five warning patterns, kept 30 days in `<app>/.usage/` (`src/apps/monitor.ts`). No person is on it. Who called is in memory for an hour. A page load is not recorded |
| An error | A field on something else: a run's status and message, a tool call's message, a kept crash report from a page. A pull request's failed checks are read live to start a fix turn and not kept (`src/pr-checks.ts`). An anonymous visitor's crash report is refused (`src/public-surface.ts`) |
| What caused what | Nothing. A run links to the version it ran (`EXECUTED`). A version records who published it, when and how, but not the job or run that did |
| A person's links | The jobs they started, the runs they launched, their turns with the assistant (Neo4j). Not the versions they published or the apps they use |
| Measuring it | A past job replayed as a test case, with job lookups, Recent Work and checkouts as they were then (#1427). Graph reads and conversations are not held to that date yet |

## Proposal

### 1. Every app has a line

What the orchestrator can be handed about any app on the box, in one or
two lines:

> `acme/orders`: takes and tracks orders. Built by `<person>`; 3 jobs this week.
> 14 people on 6 of the last 7 days. Public: 212 visits, $18 earned.
> 1 new error since Tuesday's version, caused by the job "resize uploads".

| Part | From |
| --- | --- |
| What it is | The app's title and description (today) |
| Who builds it, what last changed it | Its versions: who published each, when, in which job (§4.1) |
| How much it is used, by how many people | Its usage lines (§4.3) |
| Whether outsiders use it | Visits, visitor runs and what it earned (§4.3) |
| How it has behaved lately | Its errors, with what caused and fixed each (§4.2) |

A workflow gets the same line from the same records. Everything below
exists to make this line true and to put it in front of the right turn.

### 2. What a turn reads: `context/memory`

One step, in `orchestrator.yaml` and `job.yaml`, beside `recent`. Its text
heads the turn's prompt. History sent to a model is append-only and a
session lasts for days, so nothing here goes in the system prompt.

**The always-loaded part.** The box's root page: its text, each page
directly under it with its one line, and the names under those, as
`context/concept` renders a page today. It is sent when it changed since
the session last saw it, by the hash the agent step keeps in `tags`, as
`context/recent` does.

A lesson that applies on almost every turn sits on a page directly under
the root, so its line is always loaded. `Dream.md` already has that rule.
This is why the secret example needs no filter: nothing in "check what is
running in that container" says "secrets".

**The picked part.** `runWalk`, with three changes:

- **Three kinds of seed at once:** the root, the Person node of whoever is
  asking, and the top search hits for the message's words. Today `start`
  wins over `query`. So an app nobody put under a goal is still found.
- **The goal names the person:** the message, and who is asking it. The
  same message then keeps different lines for different people. It is a
  ranking, never a permission.
- **A time budget.** When it runs out, the turn goes on with what was
  kept. The step never fails a turn.

Another person's work is found the same way. Their job or pull request is
a record like any other, so the filter keeps it when it bears on the
message, through the app or goal it belongs to even when they described it
in other words. `job/list` stays for asking outright.

Each thing kept becomes one line: what it is, its name, its one line, its
date, whose it is, and its ref. An app's line is §1's.

- **Only what the session has not seen.** Each line has a short id from
  its ref and text. The step keeps the ids it sent in `tags` and leaves
  out any still in the replayed history. A line whose text changed (a new
  error on the app) has a new id and is sent again.
- **A page that is inlined is opened.** The top few pages kept get their
  text inlined, read with `graph/graph-get`, so the run opened each at a
  version and the page's claims judge the turn (`subjectsOfRun`). A page
  that is only listed is not opened, as in today's lists.
- **Files count.** The decision model sees the files attached to the
  message at every hop (#1426).

### 3. One root per box, two pages under it

| | Peel | Stadeum |
| --- | --- | --- |
| Root | `Personal`, as today | `Organization` (new) |
| Host config | `concepts: { personal: true }`, as today | `concepts: { organization: true }` |
| Pages under it | `Goals`, `Recent Events` | The same two files |

- One set of files serves both roots: each of the two pages lists both
  parents, and a parent a box does not have is skipped
  (`src/concept-seed.ts`). A box has one root, never both.
- The orchestrator already takes its root by name from the host
  (`params.personalConcept`). That param carries whichever root the host
  seeds, and the job workflow gains it.
- **`Goals`:** a handful of pages, each a goal in a line, pointing at the
  apps, plans, jobs and pull requests under it. A package's nodes (the
  canvas's initiatives) are pointed at the same way.
- **`Recent Events`:** a page per thing that happened and is worth knowing
  before work starts: what happened, when, what it led to, what to do
  differently.
- A page points at a record with `ABOUT`, the link a job already has to
  the nodes it is about. `knowledge/add-page` and `knowledge/edit-page`
  gain `about: [ref_id]`.

### 4. Records strut starts keeping

Code writes all of these. No model is called and no agent has to call a
tool.

#### 4.1 A version records its job

`PublishOptions` gains the run and job that published, from the publishing
step's own context. The three version types gain those attributes, and
strut draws `StrutJob -PUBLISHED-> version` and `Person -PUBLISHED->
version` (from the version's `actor`). This is the link every cause below
depends on.

#### 4.2 Errors, with what caused and fixed them

A seed type, `Error`: one node per distinct error, never one per
occurrence.

- **Distinct** means the same place and the same message once numbers,
  ids, paths and quoted values are stripped.
- **It keeps** where it happened, the message, one full sample, first and
  last seen, a count, and the first and last version it was seen in.
- **It points at** where it happened with `ABOUT`: the app, the workflow,
  or the pull request.

Where an error comes from in the first cut:

| Source | Written when |
| --- | --- |
| A top-level run that ends in error: its deepest failing step | The run ends, where the projector writes the run |
| An app page's crash, or a call that keeps failing | The crash report is kept; the monitor raises its `failing` warning |
| A pull request's failed check | The pass that already reads it runs |

`CAUSED` and `FIXED` each carry `how` and `at`:

| Link | Written when | `how` |
| --- | --- | --- |
| `pull request -CAUSED-> Error`, and its job | A check failed on that pull request | `check` |
| `StrutJob -CAUSED-> Error` | The error is first seen soon after a new version of its app or workflow goes live, and that version records its job | `first version` |
| `StrutJob -FIXED-> Error` | The error stops after a later version goes live while the app stays in use; or a fix turn turns a pull request's checks green | `stopped after`, `check` |

"First seen after" is not proof: an expired secret or an outage elsewhere
looks the same. So an error with no new version before it gets no cause.
An unknown cause is better than a wrong blame that later turns trust.

#### 4.3 Usage, a line per app per day

A seed type, `Usage`: one node per app (or workflow) per UTC day,
pointing at it with `ABOUT`. It is the paid-runs ledger's `daily` row
(calls, failed, earned, cost), widened.

| Count | From |
| --- | --- |
| Calls, failed calls, minutes in use | `<app>/.usage/` (today) |
| Runs launched and their cost, by who launched them (a person, a schedule, an app, another server, the public); distinct visits | Run summaries (today) |
| Earned | The ledger's `daily` (today) |
| Crashes | Kept crash reports (today) |
| **People** | New: the door notes each member per app per day |
| **Opens** | New: counted when an app's page is served, members and visitors apart |
| **Visitor crashes** | New: a visitor's crash report is counted with its message and no person, instead of refused |

- A pass writes the day's line and, on the app's own record, the last
  seven days as one sentence, so the filter, `app/list` and a person all
  read the same line.
- Everyone stays a number, members and visitors alike: a member may not
  see who uses an app (owner, 2026-12-23), so no `Person -USED-> StrutApp`.
- **Tests do not count:** trial runs and check runs are marked on the
  run, and a load test's people are known to strut.
- **Ranking uses people and days in use.** Raw calls reward a page that
  polls; they are for spotting trouble.

### 5. One dream, on every box

The dream stays one workflow. Four things change.

- **Its tree is the box's.** `root` defaults to the root the host seeded,
  not to `Personal`.
- **It also reads the graph.** `dream/turns` stays as it is, since a
  person's words need the run they were about. A second step,
  `dream/changes`, hands over what was written since this dream's mark. A
  source page under `Dream` names the node types it covers in a new page
  attribute, `types`, and the step reads those types by date, newest
  first, each with what it links to. Strut ships three source pages:
  finished work (jobs, what they delivered, and whether it landed: a pull
  request merged or closed, a card accepted or rejected), errors (with
  their causes and fixes), and app use. A package ships one for its own types, which
  is all it does to take part.
- **It also learns from what happened.** `Dream.md` gains what an event
  is, when a goal is written, merged or dropped, and that an error's cause
  is a lesson even when nobody said a word. It still writes pages and
  nothing else.
- **It promotes and prunes by use.** The step hands it which pages turns
  kept and which none has kept for a month. A lesson kept on almost every
  turn moves directly under the root. A goal with no live work under it
  is merged or dropped.

It runs in passes through the day, and calls no model when nothing is
new, as today. A host switches it on. It reads what is in the graph, so
what should stay private is not sent there.

### 6. Recent Work

It stays as it is until §7 shows `context/memory` does at least as well on
the same past jobs. Then its lists come out and its pages are retired. A
package's list of things kept outside the graph is decided then.

### 7. Proof

Past jobs as cases (#1427), each replayed with the server as it was.

- **First, graph reads honor the cut.** A run with `trial.cut` sees no
  node made after it, through every graph read, and no later
  conversation. Without this a replay finds the job's own result.
- **Two arms on the same cases:** Recent Work alone, and with
  `context/memory`, switched by a param a case sets.
- **What is read off:** how often each page's checks held, and what the
  step added to a turn in time and cost.

## Decided

| # | Question | Answer | Status |
| --- | --- | --- | --- |
| 1 | How many dreams | One, the same on every box. The box's graph decides whether it is a person's memory or an organization's | owner, 2026-12-22 |
| 2 | The roots | Peel keeps `Personal`. Stadeum gets a new one | owner, 2026-12-22 |
| 3 | What is private | What is not sent to the graph. The dream has no privacy rule of its own | owner, 2026-12-22 |
| 4 | What a turn reads | A small part always loaded, and the rest picked for the message by a decision model | owner, 2026-12-22 |
| 5 | Apps | Named first: every app has a line with its use, its people, its visitors and its problems | owner, 2026-12-22 |
| 6 | Errors | A record, with `CAUSED` from the job and from a pull request. They are what the dream learns causes from, not ranked above use | owner, 2026-12-22 |
| 7 | People | Records link to Person nodes, and the filter is told who is asking | owner, 2026-12-22 |
| 8 | A package's finished or removed nodes | Left for later: many initiatives stay open for good | owner, 2026-12-22 |
| 9 | How it is measured | Past jobs as cases (#1427) | owner, 2026-12-22 |
| 10 | Goals and recent events | Pages the dream writes. Records show up without one | proposed |
| 11 | `FIXED` beside `CAUSED` | Yes | proposed |
| 12 | Usage's shape | A line per app per day, in the graph | proposed |
| 13 | Recent Work | Replaced once the test says so | proposed |

## Open questions, each with a default

1. **The new root's name.** Default: `Organization`. A page's name is its
   identity, so it is settled before it ships.
2. **The filter's limits.** Default: 6 hops, 12 lines kept, 3 s, the text
   of 3 pages inlined. The past-job test sets them.
3. **A box with no decision model in reach.** Default: no picked part
   there, and Recent Work stays. A language model standing in costs a
   generative call per hop.
4. **How soon after a version an error counts as caused by it.** Default:
   first seen within a day of that version's first use.
5. **When an error counts as fixed.** Default: not seen for seven days in
   which the app was used, after a later version went live.
6. **A mistake that never crashed** (the secret). Default: a page under
   `Recent Events` pointing at its job. The dream writes no `Error`: code
   writes records, the dream writes pages.
7. **How long usage lines are kept.** Default: 90 days.
8. **How often the dream runs.** Default: every hour. A box's schedule is
   never overwritten at boot, so this is the default for a new box.
9. **Records from before this ships.** Default: none are made. Errors and
   usage start the day it lands.
10. **Both roots asked for on one box.** Default: refused at boot.

## Work items, in order

Each is its own pull request to `main`.

1. The `Organization` root, `Goals` and `Recent Events`, the host switch,
   and `context/memory` with its always-loaded part, in `orchestrator.yaml`
   and `job.yaml`.
2. Graph reads and conversations honor a past-job case's cut.
3. The picked part: `runWalk`'s three seeds, the person in the goal and
   the time budget; the lines, the seen ids, the inlined pages opened.
   Measured on past jobs against Recent Work.
4. A version records its job and run; `PUBLISHED` from the job and the
   person.
5. `Error`, its three sources, `CAUSED` and `FIXED`.
6. Usage: people, opens and visitor crashes at the door; the daily line;
   the sentence on the app.
7. The dream: its root, `types` on a source page, `dream/changes`, the
   three source pages, `Dream.md`, `about` on the two page steps.
8. Each new type and attribute declared in the schema and in
   `src/test-util/workspace-conformance.ts`, with `npm run test:graph`.
   Docs: `docs/knowledge.md`, `docs/jobs.md`, `docs/graph.md`,
   `docs/apps.md`.
9. With items 3 to 7 in, run the past-job test again and retire Recent
   Work's lists if it holds.

## What a host or a package does

- **Stadeum:** one line of host config, and it switches the dream on.
- **Peel:** nothing. The two new pages appear under `Personal`.
- **A package:** nothing to be found, since the filter reads any type. To
  be learned from, a source page under `Dream` naming its types. To be
  personalized, its nodes link to a person (`people/person`); the canvas
  stores a name today.

## Not in this plan

- **A package saying when its node is finished or removed.** Owner: later.
- **A failed tool call inside an agent's turn as an error.** Most are
  ordinary.
- **Errors in code that runs off the box.** Something has to report them
  in.
- **How many other boxes installed a package.** That is the index's.
- **Searching past conversations at the start of a turn.**
- **A tree per person.** One tree, sliced per person by the filter.
- **"Asked for and nothing served it" as a record.** The dream reads the
  chats.
