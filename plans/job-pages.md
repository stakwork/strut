# A job is handed the pages that apply to its work

Status (2026-12-24): built (branch `feature/job-pages`): the step
`context/pages`, its place in the job workflow, the two lists, the docs
and the labelled set with one real run of it (the numbers are under "How
we know it works"), and one job of two turns through the Mothership. Not
done: a comparison on past jobs, and a run on a box. Where building
showed something the first draft had wrong, the text below is what was
built, and "What building changed" lists it.

It follows a discussion with the owner that day about the memory's pick
(`plans/organization-memory.md` §2, built in stakwork/strut#1456). He
asked: *"and what if we added the same thing to Orchestrator concept
itself? or Job?"*, then *"write a plan for the Job one"*. On the first
draft he asked *"what if the job tree gets huge tho? How do you know
it'll stay small?"*, and agreed to what "Every page, at any size" now
says: batches, a ceiling and a count. Everything else below is mine;
each open question has a default.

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
| `lead` | A sentence put before what is handed over | none |
| `pages` | How many come in full | 3 |
| `max` | The most of one page, in characters | 6000, what a kind's page gets |
| `threshold` | How sure the model must be | 0.7, the memory's |
| `maxMs` | The most it may take | 5000 |
| `model` | The decision model | Gemini Decision or jev, as the memory's |

It answers `{ text, ids, carry }`, as `context/memory` does, with
`judged`, how many pages it put to the model, `kept`, those that apply,
and `sent`, those whose text is in `text`.

1. **Read the tree.** Every page under `under`, one read per level, with
   each page's name, description and text. Through the graph's reader, so a
   replay of a past job sees the tree as it was with no new code
   (`src/graph/cut.ts`). The dream reads its own tree in the same shape
   (`knowledge.tree`), by a query of its own. `have`, the kind's
   page when there is one, is left out, and the pages under it are not;
   the root itself is never one of them.
2. **Judge every page.** The walk's own judging, the question and what
   the model sees of a page (`judgeNodes` in `graph/walk`, which the walk
   asks through too), without the walk: about a hundred pages to a call,
   the calls at once. The model sees each page's name and
   its description, which is written to say when to open it, and answers
   per page. No new decider, and the same accounting of what the
   decisions cost.
3. **Hand over the best.** The `pages` most relevant at or over
   `threshold`, rendered as a kind's page is today
   (`renderConceptSection`): its text up to `max`, the names under it,
   framed as this server's notes. The text is the one the tree read
   brought; only its version is read beside it. A page cut at `max` says
   so, and to open it for the rest. Any other page over `threshold` is one
   line, name and description, said to apply too.
4. **Once per thread.** The ids of what was handed go on the turn's tags,
   and the section is carried over a compaction, both as the memory's
   section is.

In `src/workflows/job.yaml`: one step beside `kindPage`, its text after
the kind's page and before the message, under a lead sentence of its own
(a param, as `kindLead` is) that says these pages apply to this work, are
given whole unless one says it was cut, and need not be opened again.
`Job.md` does not change.

### Every page, at any size

The memory's pick walks: it opens a few nodes a round and stops when it
has enough, because the graph is large and a person is waiting. Here a
job is not being waited on, and judging every page means none is missed
because the page above it looked beside the point. No rule for stopping
early is needed.

Nothing says the tree stays small. strut ships eleven pages under `Job`
(nine of them directly) and a server that has run for months has tens,
but people and the assistant add pages when asked, packages add kinds,
and a dream set to tend `Job` would add them every hour. So the step
does not rest on the size:

- **Batches.** About a hundred pages to a decision call, the calls sent
  together, so a larger tree takes more calls and no more time. A batch
  also bounds a failure: one question the model refuses fails its whole
  call, and with batches that loses a hundred pages' answers, not all.
  The pages of a failed batch are left out, and the step goes on.
- **A ceiling.** Up to about a thousand pages, every page is judged. Past
  that the step starts from the top levels and goes down only under pages
  that pass, a level at a time. A page deep under one that did not
  pass can then be missed, which is the price of a tree that large.
- **A count.** `judged` is in the step's output, so a tree that is
  growing shows in a run's log long before it costs anything.

What the job is handed is the same at any size: `pages` in full, the rest
that apply a line each. A large tree makes the pick worth more, since the
list a job sees today stops at fifty pages under `Job`.

## What it costs

Measured on 2026-12-24, on a Mac against Gemini Decision.

- **Time before a job's first turn:** 0.8 s for strut's own eleven pages on
  a LadybugDB file (the median of 34 briefs, 1.5 s at most). It runs
  beside the memory's step, which takes longer, so a job seldom starts
  later for it. On a slow server, whose LadybugDB file answers one read at
  a time, the step waits in the line of a turn's other opening reads: with
  a played model it took 2.6 to 4.3 s at 15 to 80 ms a read, and still had
  its pages in full at 150.
- **The decision:** about 125 tokens a page, at the decision model's $0.10
  per million. The larger trees are made-up pages with strut's own among
  them, held in memory, so their times are the calls alone:

  | Pages under the root | A job message costs | How long | How it is judged |
  | --- | --- | --- | --- |
  | 11 (strut's own) | 0.01 cents | 0.8 s, reads included | one call |
  | 100 | 0.13 cents | 0.4 to 0.8 s | one call |
  | 1,000 | 1.2 cents | 0.6 s | ten calls at once |
  | 2,400 | 0.03 to 0.3 cents | 0.2 to 0.6 s | from the top down, past the ceiling: 23 and 212 pages judged |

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

1. **A labelled set** (`scripts/bench-job-pages.ts`): 34 briefs across
   different kinds of work, each with the pages under strut's shipped
   `Job` tree that should apply, and those that are fine either way,
   labelled before the first run and not changed after it. It reports
   pages missed and pages handed that should not have been. At the
   threshold of 0.7:

   | Model | Pages missed | Pages handed | Should not have been | Briefs with neither |
   | --- | --- | --- | --- | --- |
   | Gemini Decision | 1 of 28 | 32 | 1 | 32 of 34 |
   | jev (the fallback) | 4 of 28 | 45 | 8 | 23 of 34 |

   The miss is `App` for a new game, which was handed `Game`, the page
   under it. The one too many is `Artifact Design Style` for a daily
   email, at exactly 0.7; at 0.8 it is gone and nothing more is missed.
   One run of 34 briefs is no reason to leave the memory's threshold, so
   0.7 stands. The briefs are short and made up: what the orchestrator
   writes for a real job is longer. A run costs half a cent.
2. **Past jobs, with and without** (stakwork/strut#1427): whether the job
   still opens pages by hand, and whether claims on the handed pages hold
   more often. Not done yet.
3. **Through a box's gateway.** The decision call takes the same path as
   the memory's pick. Both answered through the Mothership's current image
   run locally, with a key that allows Google's models, once strut's own
   fault below was fixed. Neither has been seen on a real box.

## What building changed

- **No walk, and no `direction` on it.** The first draft judged through
  `runWalk`, and past the ceiling through more rounds of it with a
  downward `direction`. A hop of the walk keeps 50 new neighbours at most,
  it stops by its own rules, and one failed call ends it, so pages would
  be dropped unjudged, which is what this plan is there to prevent. The
  step shares the walk's judging (`judgeNodes`) and goes down by itself.
- **A page's text is the tree read's.** The first draft read each page
  again with graph/graph-get. On a LadybugDB file those are dozens of
  reads more in the one line: at 15 ms a read, one page of three came
  within `maxMs`. The memory's pick had met the same and settled it the
  same way.
- **Always framed as this server's notes.** The first draft left the frame
  off a page strut ships. Without it nothing says which page it is, and
  the kind's page is framed whoever ships it.
- **A cut page says so.** Of strut's own, `App` (82 KB), `Game`,
  `Packages` and `Plan` are longer than 6,000 characters, so "given whole"
  would have been untrue of them.
- **No decision came back through the Mothership.** The first job run
  through it was handed nothing, and neither was the memory's pick:
  `resolveMediaModel` wrapped the decision model as an image model, so
  every call failed before it was sent. Fixed here (`explainingDecision`,
  src/llm.ts). Then the job was handed `Testing a Page Change` in 1.1 s,
  and its second turn, which it applied to as well, was not handed it
  again.
- **`lead` is the step's**, since the section carried over a compaction
  needs it too.
- **A server with no graph is handed nothing**, though strut's own pages
  are read from their files there: it has no memory to pick from either.

## Work, all in strut

1. The step, with tests on a scripted decider: batches, a batch that
   fails, the ceiling, and the count.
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
- **What a package or a public app needs.** Both read the pages a workflow
  uses off `context/concept` alone (`src/packages/suggest.ts`,
  `src/public-view.ts`), so a workflow of a person's own that uses
  `context/pages` has to have its pages named by hand there.

## Open, each with my default

Built as each default says.

| # | Question | Default |
| --- | --- | --- |
| 1 | The step's name | `context/pages` |
| 2 | How much is handed over | 3 pages, 6,000 characters each |
| 3 | On for every job | Yes, with a param to switch it off, as the memory's pick has |
| 4 | A replay of a past job | Picks again. The other choice: hand it exactly what the first run got, so a before-and-after test differs only in the page's text |
| 5 | The memory's pick can list the same page as a one-line record | Leave it. If the two headers read as a contradiction in practice, the memory's pick stops being offered pages under the turn's own root |
| 6 | The pick disagrees with the orchestrator's kind | The kind stands: routing is the orchestrator's |
