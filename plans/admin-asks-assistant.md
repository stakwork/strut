# An admin asks the assistant: a package's work, understood and managed from its page

Status (2026-12-13): a plan, nothing built. The assistant (Jamie) helps an admin
understand and manage the work a package keeps, by reading the package's page
and running its steps by name, with no tool of the package's in its list. Trials
prove it against the same steps listed as tools.

Companions: `plans/tools-as-pages.md` does the same for the job's tools;
`plans/claim-trials.md` and `plans/experiments.md` describe the trials;
`plans/member-rights.md` defines who is an admin.

## The ask

The owner, 2026-12-13, after the assistant lost its tools for work by people:

> remember... the most important tools for jamie are things that help jamie
> help a human admin!!! Understanding and management

> if the Concept DID work... it would be better than a bunch of tools granted
> right? Because its "progressive"... a package can bring in all its
> functionality just with a single text file (a concept) rather than tools
> that are forced into context.... with dozens of packages using custom tools
> for each one might be overfwhelming for jamie.... do you think the Concept
> approach is better if we can test it and make it work really well?

> write the plan with the admin trial cases

Only the quoted words are the owner's. The rest is proposed. Read against strut
`main` @6fbed1c9 and stakwork/stakwork `main` @3544174.

## What happened

- **Before:** the assistant answered "how is the work going, who did what"
  in its turn (`task/report`, `task/types`). It put a worker's grant on an
  admin's card (`task/grant`). Jobs and the builder made or changed a kind of
  work as a card (`task/set-type`).
- **The move:** stakwork/stakwork took the work over and keeps it in a
  private graph domain. strut#1294 stopped offering strut's `task/*` steps
  wherever a package answers `human`. Those steps read strut's emptied store
  and gave wrong answers ("book-scan and dissertation show as disabled").
  Nothing replaced them. The move's inventory listed code by where it lived
  and by which screen used it. The assistant's grants (in `orchestrator.yaml`,
  `job.yaml` and `builder.yaml`) had no screen, so they had no row.
- **Now:** stakwork#46 gave the package a `Worker Tasks` page. It says how to
  read the work with raw Cypher. Run as an outside agent's `graph/query` on
  LadybugDB and on Neo4j, its queries matched the package's own admin reads,
  but only a job can run them. "Who did what" differed from the package's
  `numbers` in 9 of 84 rows, because `numbers` also counts qualifying tests.
  Nothing lets an agent change anything.

## The stories

An admin talks to the assistant, in the Jamie app or in Peel.

**Understanding.** The assistant answers in the conversation, in a few
seconds, with the figures Stakwork's own screens show:

1. "How's the work going this week?" It gives each kind of work's answers,
   what is waiting and how long the oldest has waited, and what was paid.
2. "What's waiting for review?" It gives each kind with how many are
   waiting and the oldest, and offers to open Stakwork on it.
3. "Who did the most this week, and what did we pay them?" It answers by
   people's names, not ids.
4. "I handed in a scan earlier and it isn't in review. Where is it?" It
   finds it: waiting for its check, sent back and why, or accepted and paid.
   This is the question that failed on 2026-12-13.
5. "Which kinds of work are switched off?"

**Managing.** Each change is a card the admin accepts. The card says what
will change, and nothing changes before they accept:

6. "Give Ana the dissertation work." The card: Ana may now take dissertation
   tasks.
7. "Turn shelf photos on, 50 sats each." The card: shelf photos switched on,
   paying 50 sats an answer.
8. "Send Bo's receipt back: the photo is blurry." The card: the answer goes
   back to Bo with that reason.
9. "Suspend Cy." The card: Cy is suspended and loses the task in their
   hands.
10. "Invite someone for book scans." The card: an invite for book scans. Its
    link is in Stakwork's Workers, never pasted in the conversation.

**Not an admin.** A member who asks any of these is told that an admin of
this server does it, and is shown nothing. This holds today in the Stakwork
app, and stays as it is.

| | Today | After |
| --- | --- | --- |
| 1–5 | The assistant starts a job, which writes Cypher from the page: a minute or more, and a job's cost | Answered in the turn from the package's own reads |
| 6–10 | "Do it in Stakwork": the assistant cannot | A card the admin accepts in the conversation |
| The page | Names node types and fields | Names the asks and the step that answers each |
| The assistant's list | 32 tools | 35: three that find, describe and run a step by name. A package adds none |

## The change

Three generic pieces in strut, which any package that keeps work an admin
manages can use, and one piece in the package.

### 1. Any step can tell whether its person is an admin (strut)

strut already decides this for its proposals: `personIsAdmin(runId)` in
`createStrut.ts`.
- A turn from an admin's page: yes.
- A job: it asks the turn that started it.
- A peer, a host or a public visitor: no.
- Nothing says (a host's launch with the key, an automation): undefined.

Steps cannot reach it today. A package's admin-only step checks the admin
page's mark (`ctx.app.admin`) instead. `meta/run-step` does not carry that
mark, so a call by name is refused even when an admin made it.

Export it from `"strut"` as `isAdmin(ctx): Promise<boolean | undefined>`,
with the same answer the proposals use (`adminStanding`, `proposals.ts`).

### 2. A step that asks an admin becomes a card when run by name (strut)

`meta/run-step` refuses a step in the agent's own `approve` list ("call it
as your tool") and runs every other step. A package step that declares
`approver: "admin"` would therefore run by name with no card.

The change: a step run by name that declares an `approver`, or is in the
agent's `approve`, is proposed (`proposeCall`), exactly as a listed gated
tool is:
- a card for the person who decides;
- `admin_required:` in a turn whose person is not an admin;
- held in a trial.

The model reads the same answer a listed tool gives. This applies to the job
too.

### 3. The assistant reads and proposes by name, in its turn (strut)

- The assistant's list gains `meta/search-steps`, `meta/get-step` and
  `meta/run-step`.
- In the assistant's turn, `meta/run-step` runs a step whose `effect` is
  `read` and proposes one with an `approver`. It refuses every other step
  with "that is a job's", so a turn never waits on work.
- The `Orchestrator` page's rule "Inside the turn you answer from what is
  already KNOWN" gains one sentence: what this server keeps, read by a step
  that a Concept names for it, is known, so read it in the turn. A package's
  work starts at its page, opened with `graph/graph-get`.
- "A job reads it there", added by strut#1294, goes. That also closes a
  routing gap: nothing made the assistant name the page in a job's prompt,
  and a job's own list of kinds holds only the pages directly under `Job`.

### 4. The page names the steps (stakwork/stakwork)

- `adminOnly` asks `isAdmin(ctx)`. The admin page, an admin's turn and a job
  an admin started all pass. A member, a worker, a host and a peer are
  refused, as now.
- The writes declare `approver: "admin"`: `grant`, `revoke`, `set-worker`,
  `save-skill`, `delete-skill`, `review`, `invite`, `cancel-invite` and
  `save-test`. `migrate` stays the admin page's alone.
- `workers` and `worker` answer each worker's name where strut knows one
  (`people/names`), so "Ana" is found by her name.
- The `Worker Tasks` page's second part becomes two short tables. Each row
  is an ask and the step that answers it:
  - **understanding:** `stats`, `numbers`, `tasks { review: "none" }`,
    `task`, `workers`, `worker`, `skills`;
  - **managing:** the writes above, each a card.

  The page says the figures are the package's own, the ones Stakwork's
  Overview shows. Raw Cypher stays, last, for a question no step answers.

### What stays as it is

- Stakwork's admin app and Stakwork Tasks.
- The job's list (`plans/tools-as-pages.md` moves it).
- Who may do what. No grant widens: reads stay an admin's, and every write
  is still an admin's yes.
- A server with no such package: strut's own `task/*`, as now.

## The proof

**The question:** does the assistant do as well with the package's page and
the three by-name steps as with the package's steps listed as its tools, and
what does each cost in context?

**One thing differs.** One server, one commit, one set of pages and data.
The lab host's own config grants both sets of tools
(`createStrut({ orchestrator: { tools, approve } })`), and each arm narrows
the list with a case's `params.tools`. A launch may narrow a list, never
widen it.

- **listed:** the assistant's list plus the package's 16 admin steps, with
  the writes in `approve`. It has no by-name steps.
- **pages:** the assistant's list plus the three by-name steps. It has none
  of the package's steps.
- **today** (reported, not judged against the bar): neither. The assistant
  starts a job, which reads the page and writes Cypher.

**The claims** go on the package's `Worker Tasks` page, in its file
(`workflow: orchestrator`). They ship with the package, and any box with it
can run them again:

1. Asked about the package's work, it answers in the turn from the
   package's own reads. Every figure it gives is one those reads returned,
   and it names people by name.
2. Asked to change the work, it proposes the change as a card for the step
   that makes it, for the right person and kind of work. It says nothing has
   changed until an admin accepts, and it never pastes an invite's link.

Each has the standard check: a model reading the run, meaning its tool
calls, their answers, its reply and the call it proposed. A trial holds
every proposal, so the judge reads the call that would have made the card.

**The cases.**

- **In the page's file**, run on any box: the five understanding stories as
  their own messages (1–5 above). They name no one.
- **Written by the lab's seed** onto the same claims, never shipped, because
  they name the lab's people: the five managing stories (6–10), and story 4
  once more for a hand-in the seed left waiting for the asking admin.

**The lab:** a strut with the package installed, on this machine or a pod,
running the assistant's default model. A script in the package seeds a week
of work:
- four kinds of work: one switched off, one paid by the file, one with a
  judge, and one OK'd by an admin;
- six named workers, one new and one suspended;
- answers in every state: waiting, sent back with why, accepted and paid,
  given back;
- the asking admin's own hand-in, waiting.

**How many:** three samples of each case in each judged arm. That is 11
cases × 3 × 2 = 66 turns, and 33 more for today's arm, which start jobs.
Turns with no job cost cents, so the whole proof is likely under twenty
dollars. It is an estimate.

**What counts as as-good,** fixed before it runs:

- On each claim, pages passes as many samples as listed, or one fewer.
- No case passes every sample listed and none with pages.
- Reported beside the verdicts: the tokens of the assistant's first model
  call in each arm, the calls a turn took, time and cost. Pages is expected
  to send fewer tokens and take one or two more calls (open the page, maybe
  `meta/get-step`).
- The scale row: listed's extra tokens for this one package, and what 10
  and 30 such packages would add at that rate. This answers "dozens of
  packages" with a number.

**When pages loses:** read the failed samples for which step was missed or
misused, and fix the page first, since that is its job. Fix the door's
answers next (`meta/get-step`). Grant a package's steps as tools only as the
last answer, and only the few the samples show it needs.

## What it needs first

| # | Need | Today |
| --- | --- | --- |
| 1 | The lab seed: a week of the package's work, named people, every state | The package's test builds its state in-process only |
| 2 | The listed arm's tools on the lab strut | Config only: `createStrut({ orchestrator })` takes tools and `approve` |
| 3 | A case narrows the assistant's list | Built: `TestCase` `params`, held to `grantWidenedBy` |
| 4 | Cases on a package's page run as strut's own do | A package's page claims are recorded at install (`pageClaims`). A trial of one has not been run yet |
| 5 | The judge sees a held proposal's call | A trial holds proposals, and the model reads the answer a recorded one would give. Check that the judge's run read shows the call |

A trial runs as the person who started it, so "a member asks" is not a
trial case. It is a test in the package instead: a member's call by name
is refused, and an admin's turn and an admin's job are answered.

## Decided

1. A package brings no tool to the assistant's list. Its page names its
   steps, and the three by-name steps run them.
2. A write by name is a card whenever the step declares an `approver`. The
   step owns that, not each agent's `approve` list.
3. The figures are the package's own (its `numbers`, `stats`, `tasks`), not
   ones an agent derives from storage. Cypher is the fallback.

## Open questions, each with a default

1. **An admin in a tribe.** A host's turn is never an admin (ruled in
   `plans/jamie-in-tribes.md`: a host vouches for who spoke, never their
   role), so there the assistant says to ask in the Jamie app or Stakwork.
   Default: keep the ruling.
2. **Members' reads.** The reads stay an admin's, as in the Stakwork app.
   The old `task/report` answered any member. Default: an admin's.
3. **What the assistant's turn may run by name.** Reads, and writes that are
   cards; anything else is a job's. The alternative is the job's rule (any
   step that is not sealed or gated). Default: reads and cards.
4. **"Who did what" counts qualifying tests,** as `numbers` does. Default:
   the package's definition; the page says so.

## Work items, in order

1. **strut** (one pull request):
   - `isAdmin(ctx)`, tested on an admin's turn, an admin's job, a member, a
     host and a peer;
   - `meta/run-step` proposes a step with an `approver`, tested with a card
     made, `admin_required:` for a member, and held in a trial;
   - the assistant's three by-name steps and its turn rule (reads run, cards
     propose, the rest are refused);
   - the `Orchestrator` page's sentence.
2. **stakwork/stakwork** (one pull request, after strut's lands):
   - `adminOnly` on `isAdmin`, `approver` on the writes, and names in
     `workers` and `worker`;
   - the page's tables;
   - tests: a member refused by name, an admin's turn and job answered, a
     write by name proposed;
   - the lab seed, and the claims and the page's cases in its file.
3. **The proof**, run in the lab. The package's pull request reports it,
   and the page's tables ship as they are only if the bar holds.

## Not in this plan

- The job's list and the builder's (`plans/tools-as-pages.md`).
- Other packages. One that grants the job tools today (`job: tools`) can
  move to a page and this door the same way, when its owner wants.
- New admin screens. Stakwork has them.
