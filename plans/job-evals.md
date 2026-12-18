---
title: Jamie tests a Concept change on real jobs
items:
  - id: clean-room
    title: A test run never sees the original job, the other side or other test runs
    state: planned
  - id: jobs-in-tests
    title: In a test, Jamie's reply starts its job and the job runs to the end
    after: [clean-room]
  - id: cases-from-jobs
    title: A past job becomes a test case
    after: [clean-room]
  - id: pair-judge
    title: A judge compares the two deliverables
    after: [jobs-in-tests]
    state: done
    job: aed1a787-a2a6-4aab-b5eb-72283fdf327d
  - id: cleanup
    title: Nothing a test made stays behind
    after: [clean-room, jobs-in-tests]
    state: done
    job: 4e125872-b226-4d40-8ddc-a5fe13083c28
  - id: jamie-runs-it
    title: Jamie runs a test and reports back
    after: [cases-from-jobs, pair-judge, cleanup]
  - id: first-test
    title: The Orchestrator split, measured on a Stadeum box
    after: [jamie-runs-it]
  - id: climb
    title: Jamie runs several tests in a row, each from the best so far
    state: later
  - id: code-lab
    title: Testing a change to strut's code (a second strut on a pod)
    state: later
---

# Jamie tests a Concept change on real jobs

## Overview

When this is done, a person tells Jamie on a Stadeum box: *"Test this split
of Orchestrator on my last five real jobs, $100."* Jamie picks the jobs,
says what the test will cost and how long it will take, and starts it.
Each past job's first message is replayed several times with today's pages
and several times with the changed pages. Each replay is a normal turn,
and when the turn starts a job, that job runs to the end. Every replay
runs in a clean room. It sees the box as it was before the original
request, plus its own work, and nothing else: not the original job, not
the other side, not other replays. A model judge then compares the two
sides' final deliverables, blind and in pairs. When the last pair is
judged, Jamie hears about it and reports per-case wins, cost, time and the
judge's reasons, with **Use it** as a card. Everything the replays made
is cleared.

**Smaller than it could be.** It builds on what exists:

- multi-page `knowledge/test { changes, root, from }`, whole-tree
  versions and the compare (#1168)
- test cases that run as jobs, with their deliverables kept (#828)
- Concept branches (concept-evals.md b–e)
- job budgets (#872)
- test people and their cleanup (#1399)
- the earlier ruling that a job with a budget holds the test steps
  (experiments.md, question 1)

It leaves out:

- climbing, meaning several tests in a row picked by Jamie (`climb`,
  later; `from` already allows it by hand)
- testing a change to strut's code (`code-lab`, later)
- cases with more than one person
- tests across peers

### Branches on the box, or a fresh strut on a pod?

**Branches on the box, with every replay in a clean room.** The reasons:

- **It measures the box people use:** its packages, workflows, apps,
  pods, models and peers. A fresh strut would measure a different server,
  and setting it up (packages, secrets, pod access, model keys, the peer
  link) would cost minutes per replay.
- **A fresh strut doesn't fix the hardest leak.** The original job's
  branch and PR are on GitHub, and a fresh server can read them just the
  same. The clean room has to handle git either way.
- **Concept branches already redirect pages without touching the live
  tree,** and `knowledge/test` already makes both sides from main at the
  same moment.

A strut on a pod is the right lab only when the change is to strut's code
itself (`code-lab`, later). experiments.md says the same ("The box is the
lab").

## What a test run can see today (audit, main @ 91689c96)

Today a replay runs **as the person who started the test**. Only these
are fenced off:

- what it would start (`job/start` is held: `src/steps/lib/job/_shared.ts:143`)
- proposals, wakes, schedules and peer runs

Nothing in the list or read steps checks `ctx.trial`.

| What | Seen by a replay today | Where |
|---|---|---|
| Every job on the box: titles, deliverables, files | **Yes.** `job/list` lists every job (each marked `whose`), and `job/get` and `job/read` open any of them. The orchestrator holds both as tools. | `src/steps/lib/job/list.ts`, `get.ts`, `read.ts`; `src/workflows/orchestrator.yaml:382` |
| Recent Work at the head of every turn | **Yes.** It lists the *person's* recent jobs, apps and workflows, so the original job sits at the top. | `context/recent`, `job/recent.ts:23` (keyed by `ctx.actor`) |
| The original conversation | Reachable through conversation and job reads as the same person. A replay's orchestrator starts a new session. | `src/steps/lib/conversation/*` |
| Graph nodes | Every non-Concept node is live (concept-evals ruling 3). That includes the `StrutRun` nodes of the original's runs and anything its workflows wrote. Replays' own runs are not projected. | `src/graph/projector.ts:306` |
| Workflows and apps the original published | **Yes, and usable.** `meta/list-workflows` and `app/list` filter nothing. | `src/authoring.ts` (it only tags the trial) |
| Git | **Yes.** One shared bare cache per repository, fetched every run, so the original's pushed branch is in it. **`git/push` and `git/pull-request` are not held in a test**: a replay would push and open real PRs. | `src/steps/lib/git/checkout.ts:40`, `push.ts`, `pull-request.ts` |
| PRs on GitHub | Readable by anything with network and a token. | outside strut |
| Other jobs' folders from the agent's shell | Only the jobs its own conversation started, read-only. | docs/agent-launcher.md "the mounts" |
| Other replays | Every replay's job is in `job/list` until it closes. Replays run 4 at a time. | `src/trials.ts:73` |

So a replay can read the original job, the other side's replays, and its
own siblings. It can also push to GitHub for real.

## Work items

All code goes on one branch in **stakwork/strut**, `feature/job-evals`,
and ends as one pull request against `main`. Each item is a job that adds
to that branch.

### 1. clean-room: a test run never sees the original job, the other side or other test runs

**Kind:** code change, stakwork/strut. **Starts from:** `bindTrial` in
`src/runner.ts:568`, `src/tests.ts` (test people), and the capabilities the
read steps go through.

**The one place the check lives.** Every read step reaches the box through
a capability on `ctx.services`:

| Capability | Read steps that use it |
|---|---|
| `jobs` | job/list, get, read, recent (`requireJobIndex`) |
| `authoring` | meta/list-workflows, list-runs, recent-workflows |
| `apps` | app/list, recent |
| `sessions` | conversations, and Recent Work's own reads |
| `graph` | graph/*, raw queries already off in an eval run |

The runner already wraps that bag for every run (`bindPrincipal`,
`bindBranch`, `bindTrial`: `src/runner.ts:750`). A new `bindSample`, next to
`bindTrial`, wraps those capabilities for a run carrying a
`SampleScope`. It is inherited the way `trial` and `branch` are, through
`trackRun`. Each wrapped list drops what `hidden(scope, thing)` says, and a
get of a hidden thing answers "not found". No tool changes. Recent Work
needs nothing extra: it runs `job/recent`, `app/recent` and
`meta/recent-workflows`, so it goes through the same wrappers.

**What `hidden` hides (v1):**

- **Every test run's work but its own.** These are jobs `trial-*`, and
  runs, workflows, apps and conversations started under another sample's
  `trial`. Both sides are hidden from each other, and so are siblings.
  Exact, because strut stamps all of these.
- **Everything created at or after the cut.** The cut is when the original
  request arrived, or the test's start for a case without one. This is a
  `createdAt` filter, applied to:
  - jobs (`JobRecord.createdAt`, `src/jobs.ts:82`)
  - conversations (their first turn)
  - workflows (their first version)
  - apps (their first version, `at`)

  It hides the original, its follow-ups, and anything anyone made after it.
- **The person.** Each replay runs as a new test person (#1399), so lists
  keyed by person start empty.

**Steps that hold themselves** (from `ctx.sample`, as job/start holds from
`ctx.trial` today):

- `git/checkout` clones at each repository's default branch as of the cut
  (`rev-list -1 --before`), without the shared cache's remote refs.
- `git/push` and `git/pull-request` are held, and record what they would
  have sent.

**Not cut in v1, and why:**

- **A thing made before the cut and changed after it.** For example, an
  older app the original job republished, or an older job it continued.
  The thing stays visible at its current state. Showing it as it was means
  rewinding apps and workflows to an older version, and old job records
  and files can't be rewound at all.
- **Graph data** other than Concepts. Nodes carry `date_added_to_graph`,
  but edits aren't versioned, and a date filter on every graph read is a
  large change to `src/graph/scope.ts`.
- **Installed packages.** They are the environment.
- **GitHub and the web.** stakwork/strut is public. A replay's shell, its
  web fetch and its browser can read the merged PR, or open the live site
  that already has the change. Nothing on the box can stop that.
- **What catches the rest is the leak check.** When a replay ends, it scans
  the replay's tool calls and shell commands for the original job's id,
  branch names, PR numbers and deliverable URLs. A hit marks the replay
  **contaminated** and it gets no verdict. It only catches *named*
  references: an agent that reads `main` on GitHub after the merge isn't
  caught.

**Why a leak that hits both sides alike matters less.** The test compares
two sides, so seeing the original equally on both sides doesn't favour
either. It makes both more likely to "already know" the answer, so the
judge says "same" more often and real differences are harder to see. The
leaks that would bias the result run one way, from one side to the other,
and the first rule closes those exactly. Choose cases whose original PR is
*not* merged yet, or whose repository is private, and the GitHub leak goes
away.

**Checked by:** a graph test. A job runs, then a later job, then a test
replays the first one's request.
- The replay's `job/list`, `job/get`, Recent Work, `app/list` and
  `meta/list-workflows` show neither job, and no other sample's work.
- Its checkout lacks the original's branch.
- A push is held.
- A replay that names the original's id is marked contaminated.

### 2. jobs-in-tests: in a test, Jamie's reply starts its job and the job runs to the end

**Kind:** code change, stakwork/strut. **Starts from:**
`src/steps/lib/job/_shared.ts` (the hold), `src/work.ts` (when work counts
as done), `src/wake.ts`.

- Inside a test, `job/start` and `job/continue` really start a job. The
  new job is a replay job (`trial-<batch>-<hex>`) of the **same replay**:
  same trial, branch, sample person and budget. The hold stays for runs on
  peers, schedules, and anything outside the replay.
- The wake turn that reports a job's end runs inside the replay too, so
  the conversation finishes the way it would for a person.
- **A job that asks the person** (`ask`, the Requirements card) is
  answered by a **stand-in** (open question d2): a model that knows only
  the first message, and by default answers "use your best judgment; go
  with your defaults" (the card's Go). The judge sees each question and
  answer.
- **Proposals** (a page edit, making an app public, a grant): the
  stand-in declines them, the job is told "not applied in a test", and the
  judge sees them.
- A replay is done when its whole work is done (`src/work.ts`, ruling 9).
  The **final deliverable** is the last job's `artifacts`, its held
  diff/PR, and the reply's own text when no job was started.

**Checked by:** a test with a stand-in model. An orchestrator turn starts a
job, the job asks once and is answered, publishes an app (kept in the
replay), finishes, and the replay's deliverable lists its artifacts and
held PR.

### 3. cases-from-jobs: a past job becomes a test case

**Kind:** code change, stakwork/strut (the trials capability, a step and
the Knowledge app). **Starts from:** `TestCase` nodes,
`knowledge/cases`.

- `knowledge/cases { fromJob }` makes a case out of a past job. It takes
  the **first person message** of the conversation that started the job
  (its attachments too) and records it as an `orchestrator` case.
- The case carries `source` (Contracts): the job, the cut, the repositories
  with their commits at the cut, and the original's cost and time (from
  its runs' `totals`).
- The original's deliverable is **not** handed to the judge or the replay.
  It only lets the case show "this is what happened the first time".
- In the Knowledge app, a test's case list gets **"Add a past job"**: a
  job picker, with the person's own jobs listed first.

**Checked by:** a graph test. A past job becomes a case whose input is the
first message, with a cut and a commit for each repository.

### 4. pair-judge: a judge compares the two deliverables

**Kind:** code change, stakwork/strut. **Starts from:** `concept-check`,
`context/work-file`, `src/graph/claim-stats.ts`.

- Replays are **paired**: the first today's-pages replay of a case with
  the first changed-pages replay, and so on. When both replays of a pair
  are done (and neither is contaminated), `knowledge/judge-pair` runs.
- **How it judges** (open question d3; default: side by side). It gets the
  original request, and both deliverables labelled X and Y in a random
  order. It reads them through `context/work-file`, extended to two works:
  files, docx as text, images shown, an app as a screenshot taken when the
  replay ends, and the held diff and PR. It answers
  `{ better: "X" | "Y" | "same", reason }`. It is then asked again with
  the order swapped. Two answers that disagree count as `same`, which
  cancels the judge's habit of preferring one position.
- **The result per case and overall:** wins, losses and ties for the
  change; a sign test `p` over pairs that aren't ties; and median cost and
  time per side, side by side, from each replay's summary. The existing
  per-claim compare stays as it is beside it.
- **In the Knowledge app**, a test card that came from jobs shows a row per
  case: the request, the two deliverables, the judge's reason, cost and
  time.

**Checked by:** a test with a stand-in judge on two prepared deliverables.
The order is swapped, a disagreement counts as `same`, and the sign test
and the totals come out as expected.

### 5. cleanup: nothing a test made stays behind

**Kind:** code change, stakwork/strut. **Starts from:** `deleteJob`,
`src/test-cleanup.ts` (#1399).

When a replay has been judged, everything inside its scope goes:

- its jobs (as today), their pods released
- workflows, steps and apps it published
- graph nodes and edges its runs wrote: the #1399 written-by log, now
  recording by **work**, so a node an agent wrote is counted too, which
  #1399 left out
- its conversations, sessions and proposals
- its sample person, using the test-people cleanup
- a package's own data, through its `provides.cleanup`

Deliverables stay in `artifacts/<runId>/` (as #828 already keeps them) so
the judge can be run again. When a test is dropped, its branches go too
(as today). At boot, a sweep clears replays that a restart left behind.
Nothing was pushed, so nothing on GitHub needs undoing.

**Checked by:** a replay publishes a workflow and an app, writes a node and
opens a conversation. Once it is judged, all of them are gone and its
`artifacts/` remain.

### 6. jamie-runs-it: Jamie runs a test and reports back

**Kind:** code change, stakwork/strut (the job tools, the wake, and one
Concept page). **Starts from:** experiments.md rulings 1–2,
`start.budgetUsd`.

- **Starting a test.** The person asks in a Jamie chat. Jamie starts a job
  of kind **`Experiment`** (a new page under `Job`, holding how to test
  well) with the budget the person gave. If they gave none, Jamie asks for
  one.
- **The tools.** That job holds `knowledge/checks`, `cases` (with
  `fromJob`), `test` (with `changes`), `sample` and `judge-pair`. They are
  open to a job with a budget, as ruled on 12-03. **`knowledge/use` stays a
  card the person accepts.**
- **Where the change comes from.** The change is the text of the pages.
  `knowledge/test` also takes `changes` from a git ref, so "test PR #1396"
  means one call: the job reads the PR's `src/concepts/*.md` diff.
- **Before it starts,** the test answers with an **estimate**: each case's
  original cost and time × replays per case × 2 sides, plus the judge, and
  the time in waves of 4. The job tells the person. Past the budget,
  nothing more starts (built).
- **Hearing that it finished.** When a test's last pair is judged, strut
  **wakes the job that asked** (its `budgetJob`), the same way a job's end
  wakes a conversation. The job writes the report (a page with a row per
  case) and ends. The conversation's wake turn tells the person, with
  **Use it** as a card.
- **The winning wording of strut's own pages.** Strut's own pages, such as
  `Orchestrator`, can't be written on a deployed box. In that case
  **Use it** offers a pull request to stakwork/strut with the changed
  `src/concepts/` files instead, made by a code-change job. Pages that are
  not from git are written at once, as today.

**Checked by:** a test with a stand-in model. A chat turn starts an
`Experiment` job with $5, the job runs a two-case test, it is woken when
the test finishes, and the chat shows the result and a Use it card.

### 7. first-test: the Orchestrator split, measured on a Stadeum box

**Kind:** a run, not code. It happens once the PR is merged and deployed
to the box (open question q1).

- Ask Jamie there to test #1396's split against 5 past jobs from that box,
  3 replays a side, on a budget.
- If the box has too few real jobs, run 5 there first as the originals.
- Deliver the report page.
- Note any leak the check found, any replay that got stuck, and the actual
  cost and time against the estimate.

Its result is the answer to "does the split work just as well".

## Contracts

```ts
// On a replay's run.start, beside `trial` and `branch`; inherited by every run it starts.
interface SampleScope {
  test: string;            // the test's id
  sample: string;          // this replay's id (also its job ids' prefix)
  side: "base" | "change";
  person: string;          // the sample person's actor id
  cut: string;             // ISO time: the box is seen as it was then
  source?: { job: string };
}
// src/runner.ts bindSample wraps jobs / authoring / apps / sessions with this one predicate.
hidden(scope: SampleScope, thing: { createdAt?: string; trialSample?: string }): boolean
  // true when another sample made it, or it was created at or after the cut and this sample did not make it

// A case made from a past job (on the TestCase node, beside workflow and input).
interface CaseSource {
  job: string;
  cut: string;
  repos: { url: string; commit: string }[];   // each repository's default branch at the cut
  original: { costUsd?: number; ms?: number; deliverables: string[] }; // shown to the person, never to a replay or the judge
}

// One judged pair.
interface PairVerdict {
  test: string; case: string; pair: number;
  base: string; change: string;               // the two replays' root run ids
  better: "base" | "change" | "same";
  reasons: [string, string];                   // the two orders' reasons
  contaminated?: "base" | "change" | "both";   // then there is no verdict
  cost: { base: number; change: number }; ms: { base: number; change: number };
}

// The wake when a test finishes, to the job that asked (its budgetJob).
{ kind: "test-done", test: string, summary: { wins: number; losses: number; same: number; p?: number; costUsd: number } }
```

## Open questions

None. All were ruled on 2026-12-18 (below).

## Decided

- **d1:** tests run on the box itself, with the changed pages on a branch
  and each test run in a clean room. *(the person, 2026-12-18)*
- **d2:** a stand-in answers a replayed job's questions by telling it to go
  with its own defaults. *(the person)*
- **d3:** the judge compares the two deliverables side by side and picks
  the better one, asked in both orders. *(the person)*
- **d4:** the clean room hides other test runs exactly, and everything
  created after the original request. Nothing is rewound. *(the person)*
- **q1:** the first test runs on dev.stadeum.ai. *(the person)*
- **q2:** 3 runs of each case, per side. *(the person)*
- **q3:** the first test's budget is $100. *(the person)*
- Runs on a Stadeum server, not the CLI harness. Jamie runs a test on his
  own. The orchestrator in a test starts its job and the test runs through
  it. The verdict is a model judge on the final deliverable. *(the
  person)*
- One branch in stakwork/strut, `feature/job-evals`, ending as one PR to
  `main`. *(the plan)*
- The clean room is one wrapper, `bindSample` in `src/runner.ts`, over the
  `jobs`, `authoring`, `apps` and `sessions` capabilities. It hides every
  other sample's work exactly, and everything *created* after the cut.
  Nothing is rewound, and graph data, packages and the web are not cut in
  v1. A blocklist of the original job's ids alone was weighed and not
  chosen: it is the same wrapper with a weaker rule, and it misses
  follow-ups and later work. Concepts are not cut. *(the plan)*
- Git in a replay is a fresh clone as of the cut, and pushes and PRs are
  held and become part of the deliverable. Leaks outside strut (reading
  GitHub) are caught by the leak check, which marks the replay
  contaminated. *(the plan)*
- The two sides run interleaved, in pairs, 4 replays at a time, so a
  change in the world outside hits both sides alike. *(the plan)*
- A per-replay cost cap of 3× the original job's cost. A replay that hits
  it counts as a loss for its side. *(the plan)*
- The original's deliverable is never shown to the judge. *(the plan)*

## Progress

Go given 2026-12-18.

- **Item 1, `clean-room`: built** on `feature/job-evals`. `SampleScope` is
  carried inside the trial (`RunTrial.sample`), so every run a replay starts
  inherits it the way it inherits the trial. `bindSample` (src/runner.ts)
  applies `sampleView` (src/sample.ts) to `jobs`, `authoring`, `apps` and
  `conversations`: the conversation steps read `conversations`, not
  `sessions`, which only opens a session by id and needs no wrapper.
  Workflows are dated by their first version (`authoring.workflowBorn`), runs
  by their start (`authoring.runStamp`). The leak check (`leaksIn`) reads the
  replay's own run log against `source.marks`, and a hit withholds its
  verdict (src/trials.ts). It does not yet read the logs of child runs, such
  as the jobs a replay starts (item 2).
  Tested in src/sample.test.ts.

- **Item 2, `jobs-in-tests`: built** on `feature/job-evals`. A replay runs
  through `createReplay` (src/replay.ts, `strut.replay`; trials uses it for
  a sample with a `sample` scope). It makes a new test person first
  (`tests.replayPerson`) and runs as them, with the starter as the runs'
  `principal`: that is the replay-scoped grant of their rights, inherited by
  every run the replay starts and gone with it. It spends the test's
  `budgetJob`, and its turn asks for the wake as a person's host does. Inside
  it `job/start` starts a job `<sample>-<hex>` in the same trial, person and
  budget; a continue of a job outside the replay, peer runs and schedules
  stay held. A job's end wakes the conversation inside the replay. A job
  that asks is answered by the stand-in ("Use your best judgment and go with
  your defaults."), its next turn in the same work, and a proposal is
  declined "not applied in a test"; both are noted for the judge
  (`notesOf`). Done when the whole work is (`workDone`, polled). The
  deliverable is the last job's artifacts and held pushes and PRs, the last
  turn's reply and the notes. The leak check reads every run of the work.
  Recent Work's cache is keyed by replay as well as person. Tested in
  src/replay.test.ts. Not done here: the stand-in is a fixed answer, not a
  model (the brief's v1); cleanup of the replay's jobs, app and person is
  item 5.

- **Item 3, `cases-from-jobs`: built** on `feature/job-evals`.
  `knowledge/cases { claim, fromJob }` (trials `setCases { fromJob }`) adds a
  case made from a past job (src/job-case.ts `caseFromJob`): the first turn
  of the conversation that started it (its first run's
  `startedBy.session`, else the host's `conversation`), as that turn's
  workflow and input without the launch's own fields (`session`), and its
  files where that run keeps them (`RunAttachment.runId`). The case's
  `source` (`CaseSource`, src/claims-schemas.ts; the `TestCase` node's
  `case_source`) records the cut (the turn's `run.start`), each repository
  in the job's record with its default branch's commit before the cut
  (asked of the remote, else the ref the job checked out), the original's
  cost (its top-level runs' `totals.cost`) and time (cut to the last run's
  end), its deliverables, and its `marks`: the job and the jobs it led to
  (job/start in its runs), the branches it pushed and PRs it opened (their
  `step.end`s, never held ones), `prFixes`, and its deliverables' links
  and paths. A path is marked as the job's folder plus the path, so a
  replay that writes its own `notes.md` is not contaminated by it. A case
  from a job is that job's (its id hashes the job too). A trial or test of
  a case with a source runs it as a replay: trials builds its
  `SampleScope` (the cut, `source.marks`, the side) and the replay makes
  its person; the replay is now handed the side's branch and the
  attachments. `knowledge/checks` is already refused in a trial, so a
  replay never reads a case's source. In the Knowledge app a check's case
  list has **Add a past job**, a picker over `job/list`, the viewer's own
  first and a test's replay jobs left out; a case from a job is marked and
  says what happened the first time.
  Found while testing: the automatic verify pass at a run's end judged a
  replay before the leak check could withhold it, so a contaminated
  replay still got a verdict. A replay's runs are now judged only by the
  sampler's own pass (`verifyRun(…, { sampled: true })`, src/verify.ts).
  Tested in src/graph/job-cases.test.ts: a person's message starts a job
  that checks out a repository, pushes a branch and delivers a PR and a
  file; it becomes a case with that message, cut, commit, cost, time and
  marks; a trial replays it cut there, with its marks, as a new person
  with the starter's rights, and its job checks out the commit at the cut;
  a replay whose child job names the original's PR is contaminated and
  gets no verdict. (Job c445632f.)

- **Item 4, `pair-judge`: built** on `feature/job-evals`. src/pair-judge.ts
  (`createPairJudge`, `trials.pairs`). When a test's replay ends (a test
  from cases made from jobs: `batch.test` and a replay), trials takes a
  screenshot of each app its deliverable names (`kind: "app"`, `app`;
  `deliveredOf` now keeps `app`) as the replay's person, through `app/look`,
  into `trials/shots/<sample>/`, and reads what it spent (its top-level
  runs' `totals.cost`, first start to last end). It records the replay
  after the leak check: a contaminated one is recorded as such and never
  shown to the judge; a clean one right after its `verifyRun(…, { sampled:
  true })`. Each case's k-th replay on a side pairs with the k-th on the
  other (k counted in the test's file, so a base side topped up in a later
  batch still pairs in order). When a pair's second replay lands, the
  verifier's `judgePair` runs the new system workflow `judge-pair` twice:
  the request and both deliverables as X and Y in a coin's order, then
  swapped. Its one tool is `context/work-file`, over a work whose folders
  are the pair's, labelled `X.job`, `X.shots`, `Y.job`, `Y.shots`: the same
  capability, two works in it. Two answers that disagree are `same`.
  Verdicts and replays are kept in `trials/pairs/<test>.json`, written one
  change at a time per test. `TestView.pairs` gives the Knowledge app a row
  per case: the request, won/lost/same and the sign test `p`, each side's
  median time and cost, and each pair's two deliverables and the judge's
  two reasons. The per-claim compare is unchanged beside it.
  Tested in src/pair-judge.test.ts with a stand-in judge: each judged pair
  asked twice with X and Y swapped, a judge that always picks the first
  place counted as `same`, a contaminated pair never asked, wins, losses,
  ties, `p` and the medians per case and overall as counted by hand,
  concurrent replays all recorded, and the two folders read as `X.job/…`
  and `Y.job/…`. Notes:
  - The brief named it `knowledge/judge-pair`; it is the system workflow
    `judge-pair`, run by the verifier, not a step a replay could call.
  - A side is `base`/`change` as the sample ran (the test's page side at
    that time). A test used between batches would mix them; item 6 should
    not use a test mid-run.
  - The judge's own cost is reported by `judgePair` but not yet added to
    the verdict; item 6's estimate should count about two judge calls per
    pair.
  - The `test-done` wake's summary can read `pairs.summary(test)`; item 6
    sends it.
  (Job aed1a787.)

- **Item 5, `cleanup`: built** on `feature/job-evals`
  (src/replay-cleanup.ts). Once a replay's pair is judged (the pair judge's
  `judged` hook, after the verdict is on file), `clearReplay` takes, for
  each of the two replays:
  - its jobs `<sample>-<hex>`, closed as `DELETE /jobs/:id` closes one, so
    their pods are released;
  - every workflow, step and app whose first version its person wrote;
  - what its person did, through the test-people cleanup: runs, sessions,
    conversations and proposals (both new stores, which load tests now get
    too), graph writes, app state, the person, and each package's
    `provides.cleanup`;
  - its Recent Work entries, its screenshots (`trials/shots/<sample>/`) and
    the stand-in's notes (`trials/samples/<sample>.jsonl`; the verdict's
    file carries them);
  - its test record, last. A clearing that failed part-way keeps the
    record, so the next try finds it.
  Kept: `artifacts/<runId>/` (`runsOf` `keepArtifacts`) and
  `trials/pairs/<test>.json`.
  Graph writes are recorded **by work**. The clean room wraps each replay
  run's graph and notes every node and edge it creates under the replay's
  person, whatever `created_by` says. A node an agent's tool call writes
  (stamped with the workflow's name) is therefore erased too.
  A paired replay that never got its pair (the other side failed) is
  cleared when its batch ends, beside the branches being dropped. At boot,
  `sweepReplays` clears every replay record a restart left.
  Tested in src/replay-cleanup.test.ts. A whole strut on a LadybugDB graph
  and a stand-in model runs a replay that starts a job. The job publishes
  a workflow and an app, writes a node stamped `job`, and writes a file to
  its run's artifacts; the turn opens a conversation. After the first half
  of the pair is recorded, everything is still there. After the second, the
  job, app, workflow, node, conversation, runs, sessions and test record
  are gone, while the artifact file and the verdict remain. The boot sweep
  is tested too: it clears replays, leaves a load test's people alone, and
  keeps a replay whose job would not close.
  Notes:
  - A **claim trial's** replay (a case from a job run by `trial`, not a
    paired test) is not cleared at its batch's end, because its check view
    reads its run. Its jobs and person stay until the boot sweep. Item 6
    runs tests, not claim trials, so this only matters for a hand-run
    trial.
  - A **newer version** a replay published onto an older workflow or app
    is not undone, because only things born to the person are removed. The
    clean room already hides older things, so a replay could only reach
    one by name.
  - The screenshots and job folder the verdict names are gone after
    clearing. The Knowledge card still shows the deliverables and reasons
    from `trials/pairs/<test>.json`.
  (Job 4e125872.)

- **Item 6, `jamie-runs-it`: built** on `feature/job-evals`.
  - **Held publishes** (src/sample.ts). In a replay, a new version of a
    workflow, step or app the replay did not make is held: `publishWorkflow`,
    `editWorkflow`, `editStep`, `setActiveVersion` and `apps.publish` answer
    as done (`held: true`) and record `{ kind: "publish", what, name, … }`
    under `held/` in the job's folder, beside held pushes. The deliverable
    carries it, and the judge reads it as delivered. What the replay made
    itself publishes as normal (a step counts as its own when it created
    it). This settles item 5's note on newer versions.
  - **The judge's words** are the `Judging Deliverables` page under
    `Experiment`. `judge-pair` reads it with `context/concept` (`frame:
    false`). The verifier runs that outside any trial, so it is always
    main's.
  - **`Experiment`** (src/concepts/Experiment.md, under `Job`). Its line
    is what Jamie routes by, and it carries the budget rule: the amount
    named; $100 for a go with none; otherwise ask, offering $100. The
    orchestrator's `budgetUsd` now allows a kind page's default for a
    plain go. The page says how to run a test: checks, cases from past
    jobs, the estimate, the test, the report and Use it.
  - **The job's tools** (job.yaml): `knowledge/checks`, `cases`, `test`,
    `sample` and `use`, with `knowledge/use` on `approve:`. The test steps
    still refuse a job with no budget.
  - **`knowledge/test { pr }`** reads a GitHub pull request's
    `src/concepts/` files at its head as the change (src/concept-ref.ts,
    GITHUB_TOKEN). `{ estimate: true }` starts nothing. Every answer
    carries `estimate` (`estimateTest`) and `started`. The estimate is each
    past job's case at its original's cost and time per replay, plus two
    judge calls a pair at `JUDGE_CALL_USD` (a guess: $0.05 and 60 s a
    call), with time in waves of 4. A past job's case now runs `n` on the
    base side as well, so its replays always pair.
  - **The wake.** When a test on a job's budget ends (every pair judged,
    the batch gone), `TrialsDeps.testDone` → createStrut `wakeTestJob`
    sends the job one turn, `[test-done] …` plus `{ kind, test, summary }`.
    It runs as its newest turn's person and names that turn's conversation,
    so the job's end wakes the chat. A busy job is waited on, for an hour
    at most.
  - **Use it only when finished.** `knowledge/use`'s `answerGated` refuses
    while the test runs (`trials.running`), so no card is offered mid-test.
  - **Strut's own pages.** Where the server has no checkout of them,
    `trials.use` hands back their files (`pullRequest`, `ownPagePath` →
    `src/concepts/…`) instead of refusing. The accepted card starts a job
    that opens the pull request to the repository.

  Tested in src/graph/experiment.test.ts, a whole strut on LadybugDB with
  the seeded orchestrator and a stand-in model. Two past jobs come first.
  Then a chat turn asks for a test for $5, and Jamie starts an `Experiment`
  job with `budgetUsd: 5`. The job makes the two jobs cases, gets the
  estimate (4 replays, 2 pairs, not started), starts the test, and is
  refused Use it while it runs. The 4 judge calls pick the changed
  wording's work. The job is woken with `[test-done] … won 2, lost 0`,
  reads the test's rows, and calls knowledge/use: a pending card for that
  test from that job, in the chat that asked. The chat's wake turn then
  reports it. Also tested: src/experiment-units.test.ts (the estimate, the
  wake's prompt, `ownPagePath`, the pull request reader) and
  src/sample.test.ts (held publishes). src/graph/trials.test.ts now
  expects strut's own page to come back as a pull request's file.

  Notes:
  - A job whose budget the test spent to the end gets no wake turn: every
    door refuses a spent job (`job_budget_spent:`), and the chat hears of it
    only as the budget's fixed line. Leave headroom in the budget.
  - The judge's cost per call is a constant guess until a judge has run;
    `judgePair` reports its real cost, which the estimate could read later.
  - In the stand-in test, a replay's reply is its first turn's ("On it.").
    The judge decides on what the replay's job delivered.
  (Job 60454791.)

Next: item 7 (`first-test`), once the PR is merged and deployed.
