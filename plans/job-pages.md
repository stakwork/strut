# A job is handed the pages that apply to its work

Status (2026-12-24): a plan, nothing built. It follows a discussion with
the owner that day about the memory's pick (`plans/organization-memory.md`
§2, built in stakwork/strut#1456). He asked: *"and what if we added the
same thing to Orchestrator concept itself? or Job?"*, then *"write a plan
for the Job one"*. On the first draft he asked *"what if the job tree
gets huge tho? How do you know it'll stay small?"*, and agreed to what
"Every page, at any size" now says: batches, a ceiling and a count.
Everything else below is mine; each open question has a default.

Companions: `plans/organization-memory.md` (the pick this borrows from),
`plans/graph-walk.md` (the walk and its decision model),
stakwork/strut#1427 (tests on past jobs).

## Today

A job's agent starts with two things about how work is done here:

- **The `Job` page, in full**, and under it a list: each page directly
  under `Job` as a name and one line, and the names of the pages under
  those.
- **Its kind's page, in full**, when the orchestrator named a kind
  (`Workflow Builder`, a package's kind).

Every other page under `Job` it has to decide to open. Some are kinds,
most are ways of working that apply to some jobs and not others: `Journey
Tests`, `Testing a Page Change`, `Browser`, `Requirements First`, `Plan`,
`Artifact Design Style`, `Problems Found`, and whatever a server or a
package has added.

When the agent does not open one, it does the work without what the page
says, and nothing shows that it was missed. That is how the kind's page
came to be handed over (stakwork/strut#273): a job read "Code Change" in
its brief, never opened the page, and pushed by hand.

## What changes, as stories

1. **A job starts.** A person asks for a change to a page of their app.
   Before the job's first turn, strut reads every page under `Job` and
   asks the decision model which of them apply to this request. The job's
   message opens with those pages in full. The job follows them without
   having had to find them.
2. **The person writes to the same job again.** The pages are picked again
   for the new message. A page the job already has is not repeated; one
   whose text has changed since is given again.
3. **The orchestrator named no kind.** The kind's own page can be one of
   the pages handed over.
4. **A server has its own pages.** A page a person, the dream or a package
   put under `Job` is picked the same way. Nothing is registered.
5. **Nothing applies, or the pick cannot run.** No decision model in
   reach, or the read was late: the job starts exactly as it does today,
   with the list and the tool to open a page.
6. **Someone looks at what a job went by.** The pages it was handed show
   as pages given to it, at the version it got. A claim on such a page
   judges that job, and a test of a change to the page finds the jobs
   that were handed it.

The same holds whatever the work is: a code change, a document, a
research job. The pick knows no kind of task, only the pages a server
keeps under the root and what each says it is for.

## How it works

One new step, generic: **the pages under a Concept that apply to a
message, in full.** It names no `Job`; the job workflow is its first use.

`context/pages` (the name is open, see below):

| Field | Meaning | Default |
| --- | --- | --- |
| `under` | The root, by name | none: renders nothing |
| `message` | What the pages are picked for | none: renders nothing |
| `have` | Pages the turn has already, by name: never picked | |
| `session` | The thread, to know what it was already given | |
| `pages` | How many come in full | 3 |
| `max` | The most of one page, in characters | 6000, what a kind's page gets |
| `threshold` | How sure the model must be | 0.7, the memory's |
| `maxMs` | The most it may take | 5000 |
| `model` | The decision model | Gemini Decision or jev, as the memory's |

It answers `{ text, ids, carry }`, as `context/memory` does, and
`judged`: how many pages it put to the model.

1. **Read the tree.** Every page under `under`, one read per level, with
   each page's name and description. Through the graph's reader, so a
   replay of a past job sees the tree as it was with no new code
   (`src/graph/cut.ts`). The dream reads its own tree in the same shape
   (`knowledge.tree`), by a query of its own. `have` is left out: `Job`
   itself, and the kind's page when there is one.
2. **Judge every page.** The walk's own judging (`graph/walk`'s
   `runWalk`), started from those pages, for one round: about a hundred
   pages to a call, the calls at once. The model sees each page's name and
   its description, which is written to say when to open it, and answers
   per page. No new decider, and the same accounting of what the
   decisions cost.
3. **Hand over the best.** The `pages` most relevant at or over
   `threshold`, each read with graph/graph-get and rendered as a kind's
   page is today (`renderConceptSection`): its text up to `max`, the
   names under it, framed as this server's notes unless strut ships it.
   Any other page over `threshold` is one line, name and description,
   said to apply too.
4. **Once per thread.** The ids of what was handed go on the turn's tags,
   and the section is carried over a compaction, both as the memory's
   section is.

In `src/workflows/job.yaml`: one step beside `kindPage`, its text after
the kind's page and before the message, under a lead sentence of its own
(a param, as `kindLead` is) that says these pages apply to this work, are
given whole, and need not be opened again. `Job.md` does not change.

### Every page, at any size

The memory's pick walks: it opens a few nodes a round and stops when it
has enough, because the graph is large and a person is waiting. Here a
job is not being waited on, and judging every page means none is missed
because the page above it looked beside the point. No rule for stopping
early is needed.

Nothing says the tree stays small. strut ships nine pages under `Job`
and a server that has run for months has tens, but people and the
assistant add pages when asked, packages add kinds, and a dream set to
tend `Job` would add them every hour. So the step does not rest on the
size:

- **Batches.** About a hundred pages to a decision call, the calls sent
  together, so a larger tree takes more calls and no more time. A batch
  also bounds a failure: one question the model refuses fails its whole
  call, and with batches that loses a hundred pages' answers, not all.
  The pages of a failed batch are left out, and the step goes on.
- **A ceiling.** Up to about a thousand pages, every page is judged. Past
  that the step starts from the top levels and goes down only under pages
  that pass, as the memory's pick does (`runWalk` with more rounds, a
  downward `direction` added to it). A page deep under one that did not
  pass can then be missed, which is the price of a tree that large.
- **A count.** `judged` is in the step's output, so a tree that is
  growing shows in a run's log long before it costs anything.

What the job is handed is the same at any size: `pages` in full, the rest
that apply a line each. A large tree makes the pick worth more, since the
list a job sees today stops at fifty pages under `Job`.

## What it costs

Estimates, not yet measured for this step.

- **Time before a job's first turn:** two or three reads for the tree,
  the decision calls sent together (on Neo4j the memory's rounds took
  well under a second each, reads included), then up to three page
  reads. About a second.
- **The decision:** about a hundred tokens a page, at the decision
  model's $0.10 per million:

  | Pages under the root | A job message costs | How it is judged |
  | --- | --- | --- |
  | 50 | under a tenth of a cent | one call |
  | 1,000 | about a cent | ten calls at once |
  | 10,000 | it would be ten cents | from the top down, past the ceiling |

- **The job's prompt:** up to three pages of 6 KB, about 4,500 tokens,
  once per job thread, whatever the tree's size.

## Tests on past jobs

- **A handed page counts as read.** The step joins the two lists that
  say which steps hand a turn a page (`PAGE_READS` in `src/job-case.ts`,
  `conceptUse` in `src/run-concepts.ts`), beside `context/concept`. The
  memory's picked pages do not count, since they are records and no rule
  the turn went by. These are rules, so they do.
- **A replay picks again**, from the pages as they were for that job: a
  page made since is not there unless the test is about it, which every
  read through the graph's reader already keeps.

## How we know it works

1. **A labelled set.** About thirty briefs across different kinds of
   work, each with the pages under strut's shipped `Job` tree that should
   apply, run against the real decision model. It reports pages missed
   and pages handed that should not have been. A script beside
   `scripts/bench-memory-graph.ts`; a run costs cents.
2. **Past jobs, with and without** (stakwork/strut#1427): whether the job
   still opens pages by hand, and whether claims on the handed pages hold
   more often.
3. **Through a box's gateway.** The decision call takes the same path as
   the memory's pick, which has not been confirmed on a real box yet. One
   check covers both.

## Work, all in strut

1. The step, with tests on a scripted decider (the walk is pure over an
   injected reader and decider): batches, a batch that fails, the
   ceiling, and the count.
2. `job.yaml`: the step, its lead, its tag and its carry; the job seed's
   tests.
3. The two lists above; `docs/jobs.md` and `docs/knowledge.md`.
4. The labelled set and one real run of it.

No host changes: a host that seeds its own job workflow takes the step
when it takes strut's.

## Not in this plan

- **The orchestrator.** The same step under `Orchestrator`, inside the
  turn's time limit. Its seven pages are short, so it is a smaller gain.
- **The builder and the dream**, each with a root of its own.

## Open, each with my default

| # | Question | Default |
| --- | --- | --- |
| 1 | The step's name | `context/pages` |
| 2 | How much is handed over | 3 pages, 6,000 characters each |
| 3 | On for every job | Yes, with a param to switch it off, as the memory's pick has |
| 4 | A replay of a past job | Picks again. The other choice: hand it exactly what the first run got, so a before-and-after test differs only in the page's text |
| 5 | The memory's pick can list the same page as a one-line record | Leave it. If the two headers read as a contradiction in practice, the memory's pick stops being offered pages under the turn's own root |
| 6 | The pick disagrees with the orchestrator's kind | The kind stands: routing is the orchestrator's |
