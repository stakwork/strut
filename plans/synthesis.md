# Synthesis: the box's work reaches the canvas as it happens

Status (2026-11-25): a plan, nothing built. The owner chose the scope that
day, four items, out of a review of Recent Work (stakwork/strut#886), the
canvas package and the dream. Strut's part is items 1 and 3. The canvas
package's (stakwork/strut-canvas) is items 2 and 4. Each open question has
a default. Item 5, next steps, was added the same day from a second look
at the canvas, and is the canvas package's too. On 2026-12-08 the owner
kept Recent Jobs to the person's own jobs (decision 2), item 1 was built
that day (stakwork/strut#1136), and item 5 became a call's action items,
handed to Jamie from the Calls tab (decision 7), built the same day
(stakwork/strut-canvas#5). Item 3 was built that day too
(stakwork/strut#1148). The same day, from item 4's first build, the owner
ruled that the canvas is synthesized in passes, after each call and every
hour, not per card or per job turn (decision 4), and item 4 was built that
way (stakwork/strut-canvas#6).

Companions: `plans/recent-work.md` (the index this extends) and
`plans/package-seams.md` §2 (the `on:` entries item 3 adds to).

## The ask

The owner: *"the nodes being added to the canvas in real-time dont really
know your latest jobs, PRs etc … or even not just yours, but any recent
work in your stadeum instance."* *"any jobs or PRs need to be synthesized
into the canvas. And the canvas itself needs to be cleaned up
(de-duplicated) - this shouldnt just happen with "dreams" at night, but
ALL THE TIME"*.

And on starting work from the canvas, the same day: *"Like a "next step"
that you can just click OK once your ready?"* The agent should *"DISPLAY
to people the current situation by just editing the graph - thus easily
inferring the next step (or a few options) that people can start
directly from the canvas (again, it becomes a jamie chat with jobs)"*.
Then: *"the "next steps" becomes a job maybe?"*

On 2026-12-08, of a call's action items: *"not all of them are actually
"jobs"... they could be like "ask Peter about this or that" ... so i dont
want to remove that UX. Maybe each action item could be marked for
further synthesis, which would make an actual job trigger for jamie?"*

And of tidying each card as a call writes it: *"even one one run per
scribe turn is too fast! … its not essential this this is timely... its
more about synthesizing everything at the end of a call, or or other
intervals (like when jobs are completed in general, i dunno)"*.

## Two kinds of thing

- An **index** is worked out when it is read. Recent Work is one: it is the
  person's, it changes every minute, and nothing of it is stored.
- A **synthesis** is written: a job put on the card it built, a duplicate
  card removed. It is written in passes after the work (after a call,
  every hour), says who and why, and can be undone.

Recent Work stays an index (items 1 and 2). The canvas gets synthesis
(items 3, 4 and 5). The dream is not used: it changes Concept pages only
(ruled 2026-11-11), and canvas cards are outputs.

## What is there today

| | Today |
| --- | --- |
| Recent Jobs (`job/recent`) | The person's own jobs only ("Never another person's"): title, id, repositories, working now. Nothing it delivered. `job/list` already lists every job here to any run |
| The canvas and jobs | `stadeum/canvas/work` puts a job on a card when the card's `Feature.jobs` lists it (only `implement` writes it, through `job-started`) or the job's title or first input carries the card's ref_id. A job started from a chat, the Code app or by another person never shows |
| Duplicate cards | `write` skips a card whose text is the same after case and spaces, and refuses an initiative of the same name. A near duplicate (a call rephrased, a misheard word) is written |
| Packages hearing things | `on:` runs a package's workflow when a node of a type is created, updated or deleted. A job's end is not heard: strut's own types (`StrutJob`, `StrutArtifact`) are left out, and the strict manifest refuses an `event:` entry |
| Starting work from a card | Only a feature that has an architecture: the app's Build runs `implement` (a dry run, then the job). No other card starts anything |
| A chat about a card | The app adds a line naming the card to each message the person sends Jamie. No chat is recorded as about a card. `conversation/start` starts a chat with its job already running and keeps the node it is `about`; the canvas does not use it |
| A call's action items | `summarize` writes them after each recorded call, per person (`actions: [{ who, items }]`), from the transcript alone, and the Calls page lists them under the call. Nothing starts from one |
| A job's end | createStrut's `wakeOnEnd` hears every job turn's end (`job` and `builder`) and reads its title, status, reply and deliverables for the wake (`wakeEndOf`) |

## 1. Recent Jobs: yours, with what each delivered (strut)

Two things Jamie does with jobs (the owner, 2026-12-08):

- **Help you continue your own jobs.** Recent Jobs.
- **Tell you when someone else is working on this, or on something
  related.** A search when work starts, not Recent Jobs.

**Recent Jobs stays yours.** `job/recent` lists the same jobs as today:
the person's own, newest used first, up to 8, none for a launch with no
person. Each line gains what the job delivered:

- `what` adds what it delivered: its newest pull request, as
  `owner/repo#n` with the state the job last reported (`prOf`,
  src/pr-checks.ts; the artifact's `content.state`), even when a later
  turn delivered something else. With no pull request, its newest
  deliverable's title. No call to GitHub: the step has 2 s.
- `link` is the pull request's address when there is one.
- `JobIndex.list` gains `artifacts: true`, which adds each row's current
  deliverables (the fold `q` already reads). `GET /jobs` is unchanged.

**Someone else's work is found by a search.** The `Orchestrator` page
gains a line: before starting a job, search `job/list { q }` with the
work's words. When another person's job matches, working now or lately,
tell the person whose it is and what it delivered (`job/get`) before
starting. `job/list` already searches every job here, its title and
what it delivered, and says whether it is working now. Its rows gain
`whose`: `yours` when the person launched a run under it, else
`<name>'s` (`people.names` on `createdBy`), else `another person's`.
Jamie has no `people/names` and does not know the person's actor, so
the step says it. It finds a job described in the same words, not one
in other words (as open question 2).

Another person's job never enters Recent Work, so a job a person names
there is always theirs, and the section changes no more often than it
does today. `plans/recent-work.md` §5's Jobs row gains the
deliverable.

## 2. Recent Initiatives (canvas)

A page in the canvas package's `concepts/`, named `Recent …` as strut's
three are, since a Concept's name is its identity:

```markdown
---
name: Recent Initiatives
description: The canvas's initiatives, the person's first.
step: stadeum/canvas/recent
parents:
  - Recent Work
---
Every initiative: `graph/find` with `node_type: "Initiative"`. One with
everything under it: run `stadeum/canvas/canvas` with `mode: "read"` and
`about` its ref_id.
```

`stadeum/canvas/recent` (`effect: "read"`) lists the live initiatives:
the person's own first (`author` is them: one they made by hand), then
`active`, then `planned`, newest first. Removed and dropped ones are left
out. Each item: `name` its name; `what` its status, whose (`you started
it`, `on the canvas`) and its description; `at` when it was made; `link`
its canvas link.

On a strut before #886 the page's `step` is dropped and the page is left
unattached, which does no harm. It works once #886 is on strut's `stable`.

## 3. `event: job.ended` (strut)

An `on:` entry may name an event in place of an op:
`{ event: job.ended, workflow: link }`. There is one event, `job.ended`,
and the strict manifest refuses any other, as it refuses all of them
today.

- **When:** a job turn ends, where `wakeOnEnd` already hears it: a run of
  `job` or `builder` under a job, whatever its status, whether or not a
  conversation is woken. A job that takes another turn ends again.
- **Input:** `{ event: "job.ended", job, run, workflow, status, title?,
  text?, artifacts: [{ title, kind, url?, summary? }] }`. `text` is the
  job's reply, cut as the wake cuts it. It is read once, for the wake and
  the event.
- **As whom:** the job run's person (its actor, else its principal), on
  their bill, launched detached like any `on:` run.
- **The guards are `on:`'s:** nothing without a person. A job run that
  carries an `on:` mark never fires that package's entries, and counts
  toward `ON_CHAIN_MAX`. Nothing for a trial's run or a run on a Concept
  branch: both are tries, not changes to the box. A job that ended on
  another strut (`POST /conversations/wake`) fires nothing here.
- **What a person sees:** the run says it was started by `on: job.ended`
  and by which run.

It names no package and no kind of job. Stadeum's planned
`actor.removed` takes the same key later.

Where: `src/packages/format.ts` (the entry), `src/packages/on.ts` (an
event's match beside `matches`), `src/createStrut.ts` (fired from the
run-end path `wakeOnEnd` sits on), `docs/packages.md`,
`plans/package-seams.md` ("`event:` entries are not built").

*Built (2026-12-08):* as above. Where the plan was silent:

- **The mark** names the event and the job: `onWrite: { package, event:
  "job.ended", job, by, depth }`. `OnWriteMark` is that or a write's.
- **The end is read only when an entry matches**, once, and shared with
  the wake. Each deliverable keeps its `url` and `summary` for the event
  (`artifactsOf`); the wake's prompt still names titles and kinds only.
  A summary is cut at 1,000 characters.
- **A dead job run** that boot's scan finalizes tells the entries too: the
  scan runs after they are read.
- **The trial guard** is the one a detached run already has (a trial's end
  reaches nobody); a dead run's `run.start` says it was a trial.

The canvas, its first user, no longer uses it: item 4 runs in passes
(decision 4, the same day). It stays strut's, for any package.

## 4. The canvas keeps itself in step (canvas)

Ruled 2026-12-08, from the first build (stakwork/strut-canvas#6): the
canvas is synthesized in PASSES, not per card or per job turn. A call can
write hundreds of cards, and `on: created` launches a run for each node:
hundreds of runs, each re-reading its initiative, racing the others, most
calling a model. The synthesis need not be immediate. A person reads the
canvas after a call, or between calls.

One page, one helper, one workflow and a change to `write`.

**The page, `Canvas Upkeep`,** under `Canvas Planning`: when two cards
are one (the same need in other words; not when one is narrower), and when
a job's work is for a feature (it built part of it; planning or talking
about it is not). The judges read it with `context/concept`, so a person
or the dream can change it, and the workflow carries no prompt.

**The helper, `steps/_similar.ts`:** the words two texts share (lower
case, short and common words dropped) as a score from 0 to 1, and a
threshold. Code only, the same on Neo4j and LadybugDB. It finds
candidates. A model decides.

**`write` returns near matches.** After a write, each new card is scored
against the live cards of its type in its initiative, which `write` has
already read. Over the threshold, the output gains `similar: [{ ref_id,
text, like: { ref_id, text, by } }]` and its `text` a line: `requirement
"X" is close to "Y" (<ref>): if they are one, edit Y and delete X.`
Nothing is refused, so there is no retry loop. This is what keeps
duplicates down while a call writes: the scribe is a model already, gets
them back in the same tool result, and merges them as it goes, at no
extra cost.

**`upkeep`, a pass over a scope.** Its input is `{ call }` (that call's
cards, and the jobs started from it) or `{ since }` (the cards a model
wrote, and the jobs whose newest turn ended, since then).

- **Tidy.** `tidy-candidates` (code): each model-written card in scope
  against the older live cards of its type in its initiative (an
  initiative against the others). `llm`, with a schema and the page, once
  for all the pairs: the same card or not, and why. `tidy-apply` (code):
  removes the newer card of a pair judged the same, only when a model
  wrote it and nothing links to it but its parent (no requirement under a
  story, no feature satisfying a requirement). It uses the canvas's own
  removal, so Restore puts the card back, and `removed_reason` names the
  card kept. Anything else is left as it is, and the output says why.
- **Link.** `link-candidates` (code): each job in scope that delivered
  something besides canvas cards and is on no feature yet (its `jobs`
  lists it, as `implement` writes), its title and its deliverables'
  titles against every live feature's name and description; the top 5
  each. `llm`, with the same page, once for all the jobs: which features
  each built part of, if any. `link-apply` (code): `job-started` for
  each, which appends the job to `Feature.jobs`, which `work` reads.
  Running it twice changes nothing.
- Nothing in scope, or no candidates, and no model is called. So a pass
  makes at most two model calls.

A person's card is never changed or removed, as the canvas rules already
say. Brainstorm questions and options are not tidied: the options under a
question are meant to differ, and `brainstorm-check` already holds the
tree's shape. Work that matches no card is linked to nothing, and nothing
is created from a job. Once linked, the card shows the job's pull
requests and their state as `work` reads them today, so a merge or a
failing check shows with no further writes.

**When it runs.**

- **After a call:** when a call's recording stops, after its summary
  (where `transcript-append` starts `summarize`), with `{ call }`. What
  the pass did is kept beside the call's `summary.json`, and the Calls
  page says it in one line under the summary: how many cards were merged
  and how many jobs linked. Merged cards keep Restore. The call then reads
  as finished: its summary, its action items, a tidy canvas, its work on
  its cards.
- **Every hour:** a schedule in `strut.yaml`, with `{ since: "{{
  last.startedAt || today }}" }`, for what changed outside calls: cards a
  Canvas Planning job wrote, jobs that ended elsewhere. In a schedule's
  input `last` is the schedule's last successful run (`{ runId, startedAt,
  finishedAt, output }`), not a time, so a failed pass moves nothing on;
  before the first success it is `{ output: {} }`, and the pass covers
  today.

So one run per call and one an hour. The call's pass runs as the call's
summary does; the hourly one as the workflow's owner, as every package
schedule does.

`job.ended` (item 3) is not used. It stays strut's, for any package. If an
hour turns out too slow for a job's work to reach its card, `link` can
move to it.

*Built (2026-12-08, stakwork/strut-canvas#6):* as above. Where the plan
was silent:

- **A job is a pass's when its newest turn ENDED in scope**, not when it
  was used: strut stamps `usedAt` when a run starts, never when it ends,
  so a job still running at one pass would have dropped out of every
  later one. The end is the turn's start plus its duration (`job/get`). A
  `since` pass reads the jobs used in the day before `since`, so a turn
  longer than a day is missed.
- **A call's cards** are those citing its lines (`call_job`, which only
  stories, requirements, questions and options carry) and every
  model-written card of a tidied type made while the call ran, a minute
  either side: an initiative, a milestone or a feature cites no line. So
  a call's pass also takes another job's model cards made in that time,
  and counts their merges on the call's line.
- **The pass starts apart from the summary:** `summarize`'s last step
  (`upkeep-start`) launches it and does not wait, keyed by the call, so
  the summary never depends on it. A pass that fails or does not start is
  left to the hourly one. Cards the scribe's last turn writes after the
  call's pass has read are the hourly pass's too.
- **What a call's pass did** is kept in `upkeep.json` beside the summary,
  added to by a later pass of the same call, and the Calls page reads it
  as one line ("2 cards merged · 1 job linked").
- **A pass judges at most 150 cards and 50 jobs.** Past that, its output
  says the rest were not judged.
- After a busy call the hourly pass judges some of the call's pairs again:
  one more model call, accepted.

## 5. Next steps: a call's action items, handed to Jamie (canvas)

Ruled 2026-12-08: next steps are on the Calls tab, not on cards. A call's
summary already lists what each person took on (`actions: [{ who, items
}]`, written by the `summarize` workflow in one model call over the
transcript). They stay as written: not every one is a job ("ask Peter
about the pricing").

**Yours.** A person's items are the viewer's when the summary names
them by the viewer's first name (`people/names` on the reader) and no two
people on the call share it. `calls` says so (`mine`), so the app shows
the button on the viewer's own items only (open question 7). A speaker's
`identity` cannot do it: a box mints one per join (`box_<hex>`), so it
says nothing of who the person is.

**Ask Jamie.** One button on each of your items. Pressing it opens the
canvas's Jamie panel on a new chat and sends, as the viewer, a message
the app writes: the item and the call's context (its title, what was
decided, the cards the call wrote that the item names, with their
ref_ids, and the call's link). It is the panel's own send, a `run/launch`
of `orchestrator` with a new session, as every message there. The press
starts no job and makes no model call of its own.

**Jamie's turn is the synthesis.** It decides whether there is a job,
and with what brief. It searches `job/list` before starting one (item
1's Orchestrator line) and reads what a matching job delivered. Then it
starts a job with the brief in full, says that another person's job
already covers it, or asks one question first. An item like "ask
Peter…" gets an answer, not a job. Reading code, a repository or the web
is the job's. A job for a card that Jamie's brief does not tie to it is
put on the card at its end by `link` (item 4).

**Started.** The press first launches `hand-over` as the viewer (a
workflow, since a page may not call a step that uses the shell), which
keeps `{ who, item, session, by, name, at }` in `started.json` beside the
call's `summary.json`, so a second summary keeps it. The item reads
"Started" for everyone who opens the call ("Started by Ada" for the
others), with a link to the chat for the one who sent it, and nobody
hands it over twice: a second press gets the first start back. The jobs Jamie starts are the person's, so they show in their
Recent Jobs (item 1).

**For you.** The Calls tab opens on the viewer's items from recent calls
that nobody has started, newest call first, above the list of calls
(open question 8).

Nothing changes in strut, in how a summary is written, or in the graph:
no new type, no `next` workflow, no question marked as a next step.
`implement` stays the way a feature with an architecture is built.

## Decided

| # | Question | Answer | Status |
| --- | --- | --- | --- |
| 1 | Scope | Items 1 to 5 | owner, 2026-11-25 (item 5 on 2026-12-08) |
| 2 | Recent Jobs | The person's own jobs, each with what it delivered. Another person's work on the same thing is found by a `job/list` search when work starts | owner, 2026-12-08 (was the box's jobs, the person's first, 2026-11-25) |
| 3 | How a package hears a job's end | An `event: job.ended` entry in `on:` | owner, 2026-11-25 |
| 4 | When the canvas is tidied | In passes: when a call ends, after its summary, and every hour for the rest. While a call writes, `write`'s `similar` lets the scribe merge as it goes. Never a run per card or per job turn. The dream is not used | owner, 2026-12-08 (was after each write and each job's end, 2026-11-25) |
| 5 | Who finds and who decides | Code finds candidates; one model call decides, only when there are some | proposed |
| 6 | Where the judgment lives | The `Canvas Upkeep` page, not the workflows | proposed |
| 7 | What a next step is | A call's action item, on the Calls tab. Each of the viewer's own has Ask Jamie: it sends the item and the call's context to Jamie in a new chat, and Jamie's turn decides whether to start a job | owner, 2026-12-08 (was a job that had not started, on a card, proposed 2026-11-25) |

## Open questions, each with a default

1. **A person's duplicate, or one with cards under it.** Default: left
   alone, and the run says so. Later, a proposal the person accepts on the
   card.
2. **Candidates by shared words only.** Default: words. Graph search's
   ranking by meaning would also catch a paraphrase, but a card written a
   second ago has no vector yet (the embedding pass writes it later).
   Revisit with the recorded calls' cards.
3. **What a job is linked to.** Default: features only. A requirement is
   met through its feature.
4. **Work that matches no card.** Default: nothing is created.
5. **`job.ended` on every turn.** Settled by decision 4: `link` runs in
   passes, and the canvas does not use `job.ended`.
6. **How often the Recent Work section changes.** Settled by decision 2:
   Recent Jobs stays the person's own, so it changes as often as today.
7. **Which items are yours.** Built: the summary's first name against
   the viewer's kept name. A person with no name kept here, or a name two
   people on the call share, gets no button, and their items stay text.
   An actor on each transcript line (the voice service's) would make it
   exact.
8. **How far back For you reaches.** Default: the calls of the last 14
   days.
9. **Another person's item.** Default: no button. A person hands over
   their own items; Jamie's search covers the rest.
10. **How often the scheduled pass runs.** Default: every hour. A pass
    with nothing new calls no model, so a shorter interval costs runs, not
    model calls.

## Work items, in order

1. **strut (built 2026-12-08):** `job/recent` shows what each job
   delivered; `JobIndex.list { artifacts }`; `job/list`'s `whose`; tests
   for a pull request shown with its state and link, another deliverable
   shown by its title, a job with none, and `whose`. The `Orchestrator`
   page's line on searching for another person's job before starting
   one. `plans/recent-work.md` §5.
2. **canvas:** the `Recent Initiatives` page and `stadeum/canvas/recent`,
   with a case in `package.test.ts`.
3. **strut (built 2026-12-08):** `event: job.ended` in the manifest,
   `on.ts` and createStrut. Tests: it starts the entry as the job's
   person with that input; nothing without a person, on a branch, for the
   package's own mark, or past the chain's end; an unknown event is
   refused. `docs/packages.md`, `plans/package-seams.md`, `specs/API.md`.
4. **canvas (built 2026-12-08, stakwork/strut-canvas#6):** `_similar.ts`,
   `write`'s `similar`, the `Canvas Upkeep` page, and `upkeep` (tidy and
   link over a scope), started after each call's summary and run every
   hour; the line on the Calls page. No `on:` entries. Tests: the code
   steps directly; a call's pass tidies only that call's cards, its
   initiatives too; the scheduled pass only what changed since the last; a
   job that ends after a pass began is linked by the next; a failing pass
   leaves the summary written; a pass with nothing to do calls no model;
   the judges with a scripted stand-in model.
5. **canvas (built 2026-12-08, stakwork/strut-canvas#5):** `calls`'
   `mine` and `started`; `hand-over` and `call-started`; on the Calls
   tab, Ask Jamie on the viewer's items, its message, the Jamie panel
   opened on the new chat, and For you. Tests: whose items by name, none
   for a shared name; `started` written once, read back, kept across a
   second summary; the message's parts.
6. **Check with a real model** on a scratch strut with the canvas. Replay
   the 00:03 call's chunks (`call-addc3b7cc6c78da6`) and count the near
   duplicates with `write`'s `similar` alone, and after the call's pass.
   Start a job from a chat, not from `implement`, whose title names a
   feature and which returns a pull request, and see it on that feature's
   card after the next pass. Record a call whose
   summary gives the viewer one item a job can do and one it cannot
   ("ask Peter…"): press Ask Jamie on each, and see Jamie start a job for
   the first, the item read Started, and Jamie answer the second without
   a job. As a second person, ask Jamie for work the first person's
   job covers, and see Jamie say whose job it is before starting one.

## Not in this plan

- The dream run more often, a budget on an initiative, simulations: the
  review's later items.
- `stadeum/github`'s Repositories page, for pull requests made outside
  strut.
- An initiative under an initiative, and a canvas that opens on the
  viewer's own work: the zoomed-out view, from the same second look.
- Strut's own `plans/` put on the canvas.
- Setting a feature `done` when its pull requests merge. `work` already
  shows the build's state; the status stays a person's to set.
