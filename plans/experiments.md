# Experiments: a goal and a budget, and Jamie does the rest

> **Status (2026-12-31): much of it built, the loop not closed.** Built
> since the first draft: a budget on a job, a test of several pages, the
> test steps and trials as the tools of a job with a budget, a job told
> when its page test ends, task sets, a trial on several branches, cases
> that start fresh, and an Experiments view in the Knowledge app. Not
> built: the six items of "What is left", in the order the owner agreed.
>
> **The best surface for this (owner, 2026-12-31),** after two benchmarks
> on one box were each built with their own runner, records, improvement
> loop and app: *"i want to plan out how to make strut the best possible
> surface for this kind of work. It needs to be simple and powerful and
> intuitive and flexible. Whats missing?"* To the six items and their
> order: *"ok yes"*. And on what a climb may change: *"Are we missing
> anything here? Like building tools, or creating ontology ?"* ("What an
> experiment can change").
>
> **The goal (owner, 2026-11-23):** *"an Experiments tab in the Knowledge
> app that generates a bunch of cases for you and runs them all the way
> through."* The first use: *"jamie picks a bunch of repos to use (some
> yours, some common, mix of languages) and does them all and optimizes
> the Pods and Pod Setup concepts based on real trials, then tries again
> - not just changing one thing at a time, but being intelligent enough
> to make a bunch of changes and guiding real evolution"*, toward *"the
> MOST USABLE output - the thing that feels the most real to the human
> (no dead links.. stub and mock if needed!!!! which could include mock
> data prs directly if needed!)"*.
>
> **Generic (owner, the same day):** *"a generic simple solution that
> will work for any hillclimbing on concepts later (legal benchmarks,
> coding benchmarks, anything)"*. *"ideas like 'pods' or 'jamie picking
> repositories' should JUST BE IN A PROMPT! Thats what i mean by GENERIC
> - no specific logic about how or why an experiemnt runs."* *"Why does
> it matter whether a human or jamie did it? Cant it be the same UI?"*
>
> **You just set a budget (owner, the same day):** *"The point was for
> jamie to do all this automatically so we can just go ahead and it
> makes up all the cases."* The money is not a prompt's to keep: *"why
> is money cap in the prompt?"* The owner's example:
>
> > evan: "Do this experiment of setting up solana dev tools and a full
> > stack app on top".
> > jamie: "whats your budget?"
> > evan: 100 USD
> > jamie: ok - keeps spinning up and optimizing until it either plateao
> > in a good spot, or runs out of money! optimizations need to be
> > GENERIC!!! legal tasks. web design. makeing a video. setting up
> > pods. writing concepts for recurssive learning. etc etc
>
> And then: *"budget means model calls only"*. *"jamie doesnt need to
> state anything extra. minimal is best"*. *"Just like the pod setup is
> triggered from the Code app - could we trigger this from the Knowledge
> app (and it would tie back to the knowledge app of course too, in the
> trials UI right?)"* *"what about Experiment being the Job kind, and
> then it has its own children?"*
>
> **Work done, then a new prompt (owner, 2026-11-25),** on proving that
> an agent knows what a person means: *"By running examples of work
> being done, and then a brand new prompt that should understand
> immediately what the user is talking about"*.
>
> **Jamie offers one (owner, 2026-11-27, asked and not ruled):** *"Can
> it be triggered from Jamie himself (as a job kind, so Jamie could
> seamlessly say like 'do you want me to run an experiment on
> this?')"*
>
> **Ruled (owner, 2026-12-03):** open questions 1, 2 and 4, and that a
> budget is always set, $100 where a person names none ("Starting
> one"). Each says what was put to him and what he answered.
>
> Only the quoted words are the owner's. The rest is proposed. Read
> against strut `main` @07101d4b and stakwork/pods `main` @95d6c37, and
> strut checked again @20fca3ee and, the whole plan, @9369a905. The
> status, "What an experiment can change", "What it can never change",
> "A benchmark" and "What is left" were written against @e4667768.
> Earlier drafts had kinds of case, rounds, a rule for keeping a change,
> and the budget in the prompt. This file's history has them.

## The design

An **experiment** is a goal and a budget. A person gives both. Jamie
does the rest: makes up the cases, runs them, changes what they ran on,
runs them again, and stops when it stops improving or the money is
spent.

Strut knows two things about one:

- **Its budget.** A cap on its model calls, kept in code at the gateway,
  where the money is spent. A prompt can ask Jamie to be careful. It
  can't stop a run.
- **Its tests.** What was tried. A test is one change, run on some
  cases, with what the claims said with it and without it.

The parts of a test are strut's already:

| | |
| --- | --- |
| A **case** | Something to run: an input to a workflow |
| A **claim** | A sentence the result must make true, with a check that judges it |
| A **change** | A branch: a list of things that use another version there ("What an experiment can change") |

Strut knows nothing more:

- **No round, score or rule for keeping, in code.** A climb is tests in
  a row, each starting from the best so far. Jamie picks the next.
- **Everything else is a prompt:** what the cases are, how many, what
  good means, what to change, how many things at once, when it has
  stopped improving.
- **It names no kind of work.** A case is whatever a workflow can run,
  and a check is any step. Pods, a legal task and a video differ only in
  what the prompt says.

**A prompt is** a person's message, and pages. The message can name
cases, or a kind of case: "try hive, strut and two Django apps", "only
Rust repositories". Cases it names are used as given, a kind it names
bounds the ones made up, and the pages fill in the rest. The subject's
own pages say what the work is (`Pod Setup`). One page, `Experiment`,
says how to experiment well: use the cases the person names and make up
the rest to cover the goal, read every failure before changing
anything, make every change the reading supports, keep some cases back,
never reword a claim to pass it, stop when it stops improving. It is a
page, so it has claims of its own and can be experimented on.

**`Experiment` is a kind of job, and its children are kinds of
experiment** (owner). Strut's `Job` page already says each child is a
kind, and "A kind's own children refine it", as `Pod Setup` refines
`Pod`. A page under `Experiment` says what one sort of experiment needs:
for pods, to pick repositories, some the person's and some common, in a
mix of languages, where the person names none. So that prompt has a
home, and nobody types it twice.

**A person can do any of it by hand,** through the same steps, and it
is the same record drawn the same way. The record says who made each
case, claim and change.

## What an experiment can change

**One rule: a branch is a list of things that use another version there.**
Every page, workflow and step on a server is known by its name, and keeps
its versions, with one of them live. A branch says which other version a
name means on it. A run on the branch that asks for `solve` gets the
branch's `solve`; every other run gets the live one.

```yaml
branch: try-2
versions:
  workflows: { solve: v7 }
  steps: { sheets/recalculate: v3 }
# its pages are its own copies, as today
```

- **Trying** is saving a version without making it live, and naming it on
  a branch.
- **Keeping** makes every version the branch names live at once, with its
  pages, behind one card.
- **Dropping** changes nothing. The versions stay in the history like any
  other old one.

**Strut never knows what kind of change it is** (owner, 2026-12-31: *"i
want to make sure we're building something generic here!! 'a prompt'
means what?"*). A prompt is text in a page or in a workflow. The model,
and how long it thinks, are lines of a workflow. So there is no way to
"change a prompt" or "change the model", only another version of the
thing that holds it:

| What | For example | Tried on a branch today |
| --- | --- | --- |
| **Pages** | What the model is told | Yes |
| **Workflows** | A prompt, the model, a second pass, another order | No. Only their `params`, on a branch an admin makes (`POST /branches`) |
| **Steps** | One that recalculates a sheet, one that reads a kind of file | No |
| **Apps** | A screen's layout | No. They have versions too, so the same rule fits. Waits for the first use |
| **Ontology** (graph types and their edges) | `Clause` and `Party` in place of one `Document` | No: a type is not a version of a thing, it changes the live data (below) |
| **Programs** on the server | LibreOffice | No, and not by a branch (below) |

**What is there:** both stores save a version without making it live
(`activate: false`), and a run can already be told one version of a step
(`type@v3`) or of a `subflow`'s workflow. **What is not:** a job's way to
save one so, the branch's list, runs that follow it, and keeping it. None
of this has been tried yet.

- **It works on anything already here,** a benchmark or not. Nothing has
  to be written ready for it.
- **Every way a run reaches a name follows the list:** its launch, a
  `subflow`, `run/*`, a step in a workflow, and a step an agent is
  granted. A workflow that asks for one version by its label still gets
  that one. A run records the version it ran, so a verdict is about it.
- **The list is fixed when the branch is made,** as its `params` are. The
  next try is the next branch.
- **Changes travel together.** A new step does nothing until a workflow
  runs it, or grants it to an agent and a page says when to use it. So a
  branch is tried and used whole. One kind of change also makes the next
  one needed (specs/EVOLVE_SPEC.md §8).
- **Keeping follows the rules a page's merge has.** Where the live one
  changed since the branch was made, nothing lands, and the card says
  which. What comes from git goes there as a proposal, since the next
  start puts git's version back (`src/branch-merge.ts`).
- **It gives a job no new power.** A job publishes workflows and steps
  already, live, with no card. A new version may let an agent reach more
  than the live one did, so the card names what it adds.
- **A name that is new is live at once:** a first version always is. That
  is safe, since nothing live asks for it, but one that lost stays until
  someone deletes it.
- **A case that starts fresh needs one more thing.** Its strut is handed
  the live version of the case's workflow and those it names
  (`takeLock`), and none of this server's own steps. It has to get the
  branch's. Until then a climb's cases run here.
- **The sandbox is not required** (owner, 2026-12-31: *"i want to keep
  this lean. We can build it generically so we could add the sandbox
  later"*). Container mode puts a step's code in its run's own sandbox
  (docs/engine.md, "Custom steps in the sandbox"), on a laptop today and
  on a Stadeum box once `plans/agent-containers.md` item 5 is built.
  Nothing here changes when a server turns it on.
- **One runner.** `src/candidate-trial.ts` and the throwaway half of
  `src/candidate-fix.ts` try workflows and steps beside the trials here.
  They go, and the epistemic loop calls `knowledge/trial`
  (specs/EVAL_SPEC.md §10, "One loop").

**Set aside: a setting that picks the workflow.** The harness says
`workflow: "{{ params.solver }}"`, and a branch's `params` name another
one. It works on strut as it is: on 2026-12-31 a new workflow running a
new step passed 6 of 6 where main passed 0 of 6, with nothing live
changed. But only a workflow written with that setting can be improved,
and every try leaves another `solve-3` behind.

**Ontology is the one that needs a strut of its own.** A type written to
the live graph stays there, so a branch with new types runs every sample
in a fresh strut, with a graph that goes with it. It has two costs.

- **A sample builds its graph from nothing.** The case is the documents
  and a question, the work fills the graph and answers, and the check
  reads the answer. So the types, what fills them and what reads them are
  measured as one. Where filling is the dear part, a case can start with
  the graph filled (`start.graph`), but only in types both sides have.
- **Using it fills nothing.** The live graph gains the types. What is
  already in it keeps its old shape until the workflow that fills it runs
  again. The card says so, and what a sample's filling cost. A change
  only adds types and fields: taking one away stays an admin's, since it
  takes the nodes with it (`knowledge/delete-schema`).

**Programs are asked for, not tried.** A new step can't help where the
program it calls is not on the server. On the first GAIA batch, missing
programs were the largest single lever (specs/EVOLVE_SPEC.md §1), so a
climb has to be able to see that wall. But one server has one set of
programs, and a run may never install its own (§4.1). So a job says "9 of
12 failures need LibreOffice", a person adds it, and the climb goes on.

How one is added, checked 2026-12-31:

- **Most are there.** Strut's image has `ffmpeg`, `pdftotext`, `pandoc`
  and `tesseract`, and a script brings its own Python libraries
  (`uv run`).
- **LibreOffice goes in the image.** `specs/ENV_SPEC.md`, the manifest of
  programs a server adds without a rebuild, installs from conda-forge,
  and conda-forge does not have it. The spec's own answer for such a
  program is the image. On strut's image it added 316 MB (25.2.3, from
  Debian's backports), and the grading tests of a benchmark of
  spreadsheet models passed with it.
- **So the manifest is not needed for this plan.** It stays proposed,
  for the first program a server needs that conda-forge has and the
  image lacks.

## What it can never change

What measures it: the cases, the claims, their checks, which tasks are
hidden, the budget, and what needs a person's yes. A job that thinks a
check is wrong says so to the person. Most of this holds today. Two holes
strut closes in code, since a prompt can't:

- **A job may not change what grades it.** The steps and workflows a
  trial's checks use are closed to the job once it has run one: it may
  not edit them, and a branch may not name them. Today a job can edit any
  that is not `sealed`, with no card, and pass by changing its grader. A
  benchmark that grades inside its own workflow marks that workflow
  `sealed: true`, as a grading harness is today (`src/sealed.ts`).
- **A hidden task's runs are closed to the job.** `knowledge/sample`
  opens any trial's run by its id, with no look at whether hidden claims
  judged it, so a job can read a hidden task's request and answer today.
  It gets that task's counts and nothing else.

## A benchmark

Not a feature: a package, with nothing in strut that knows the word.

- **Its workflow** starts what the task needs, does the work, and grades
  or hands over the result. A server a command leaves in the background
  stays up until the run ends (docs/engine.md), so a task whose world is
  a live program holds it in one run, with no pod. Tried on 2026-12-31
  with a 47-app office simulation in strut's image: ready in 13 seconds,
  its state kept across steps, gone after the run.
- **What is under test is a workflow that one calls,** so a branch
  changes the work and never the world or the grade.
- **Its tasks are two claim sets:** those to learn from, open, and the
  hidden ones, `sealed`. Today a package may not say one sentence both
  open and sealed (`src/packages/format.ts`), so "passes its task" needs
  two wordings. Proposed: sealed or not is part of what tells two claims
  apart, as it is once recorded.
- **Its check** reads the grade, and gives the score (item 5).

## The box is the lab

An experiment runs on the server it is asked on. Its cases are runs of
workflows there, and a change is tried on a branch. It needs no
repository and no pod.

Most experiments are this kind (owner, 2026-11-25): *"The core purpose
of strut apps is to make generative-AI-powered apps (text, image, etc),
so people will want jamie to know how to make experiments for them too!
A nice automatic testing paradigm for prompts sort of?"*

```text
person:  make the summaries shorter but keep every action item
jamie:   what's your budget?
person:  $5
jamie:   9 of 10 with the new wording, 6 of 10 before.      [Use it]
```

A pod comes in only when what is being changed is code in a repository:
strut's own (`plans/tools-as-pages.md`), or an app that lives in one.
Then the lab is a second server, run from the branch. The pods example
below is neither: its cases set pods up, so a pod is what it tests, not
where it runs.

### An app's own prompts

What an app's model is told goes on a page, as everywhere in strut
(AGENTS.md, "Core ideas"). The app's workflow reads the page
(`context/concept`), and its YAML holds no instructions. Then a claim on
the page, cases that are inputs to the app's workflow, a test of a new
wording and Use it all work on it as built: by an admin in the Knowledge
app today, and by Jamie once the test steps are his ("What is
left").

- **The `App` page says so,** where it tells how an app's workflows are
  written, so an app Jamie builds can be tested from its first version.
  `Workflow Language` is rendered from the builder's rules, which stay as
  they are.
- **It costs a card.** A job adds a page with `knowledge/add-page`,
  which asks the person first. Proposed: one card at an app's first
  build, for a page named for the app; a second prompt is a page under
  it. Later an app could ship its pages in its own directory, as a
  package does.
- **What a workflow holds instead** (a model's name, a temperature, a
  tool list) is tried as another version of that workflow ("What an
  experiment can change").

## Starting one

From the Knowledge app, as Set up is from the Code app:

```text
Experiments

  What should get better?   [                                      ]
  Budget                    [ $     ]                       [Start]

  Solana dev tools and a full stack app    running             $64 of $100
  A lease review a lawyer would sign       stopped improving   $31 of $50
  Pod setup feels real                     out of budget       $100 of $100
```

- **The box is the person's message,** several lines: the goal, and
  anything they want tried. Jamie reads it as he would the same words
  in a chat.
- **Start** opens a Jamie chat with the experiment already running,
  through the seam Set up uses (`conversation/start`): no model turn
  decides it, and there is no second click. The seam takes no budget
  yet ("What is left").
- **It starts a job of kind `Experiment`.** Jamie opens the page under
  it that fits, as any job does with its kind.
- **From a page,** the same form starts one about that page. From a
  page under `Experiment`, it starts one of that kind.
- **In a Jamie chat,** a person just asks, and Jamie asks for the
  budget, as in the owner's example. His reply carries the kind and the
  budget to the job it starts (`start.kind`, `start.budgetUsd`; built).
  What tells him to ask is the `Experiment` page, with no code: its one
  line is what he sees of a kind in his list, and he opens a kind's page
  for what a person decides before the work starts.
- **Jamie can offer one** (owner, asked): "do you want me to run an
  experiment on this?" The same page says when (open question 9).
- **A plain change is still a card.** Asked to change what a page says,
  Jamie proposes the edit and the person accepts it
  (`knowledge/edit-page`, built). Nothing is tried and nothing is spent.
  An experiment is the other way to the same change: it is tried on
  cases first.
- **Nothing is spent before the budget is set.** The steps that run a
  test answer only a job that has one.
- **A budget is always set** (owner, 2026-12-03, who had asked *"can
  the user just say 'no budget just go for it'?"*): *"option 2 ($100
  default so it doesnt stop)"*. Option 2 of three put to him: a budget
  stays required, and Jamie suggests an amount where the person names
  none. Asked then whether Jamie starts at $100 without asking again
  when the person has already said to go: *"Start at $100"*. So:
  - a person who names an amount gets that amount;
  - a person who says to go and names none gets $100, with no second
    question. Their go is the yes;
  - a person who says neither is asked, as in the owner's example, and
    Jamie offers $100 (read from option 2, not asked on its own).

  The amount is a line on the `Experiment` page. The cap is still the
  job's, kept at the gateway. One line changes for it: the reply's
  `start.budgetUsd` says "only the amount the PERSON gave … never one
  you chose" (`orchestrator.yaml`), and gains the kind page's default.
  Proposed: the form's Budget field starts at 100.
- **Jamie says nothing extra** before he goes (owner).
- **It ends one of two ways.** It stops improving, which is Jamie's
  call. Or the budget is spent, which is strut's: it starts nothing
  more, the gateway refuses what is in flight ("The budget"), and the
  chat is told in a fixed line with no model turn. Either way the best
  so far is there to use.

The list is every job whose kind is `Experiment` or a page under it:
its goal, what it has spent of its budget, and whether it is running. A
row opens its chat and the pages it is about.

## Where it shows

In the Knowledge app: a page's card shows the tests of its wording, and
the Experiments view shows every trial (item 6 of "What is left"). An
app never draws its own. Trials show as each is judged, and stay after
the experiment ends.

- **Every run Jamie makes is a trial.** Its verdict is a dot on the
  page's check, beside its case, with what the run took and cost. A dot
  opens its sample, as today: the message, the reply and the judge's
  line, and the names of the files the run left.
- **Every change he tries is a test.** The diff, a row of dots with it
  and a row without, each side's time and cost, and which did better. A
  change that spans pages shows on each page it touches.
- **Use it** is the button a test has today. A person presses it. In
  the experiment's chat it is a card the person accepts (question 2,
  ruled). The pages don't change while an experiment runs.
- **A page lists its experiments,** and each opens its chat. The chat is
  about the page (`conversation/start`'s `about`), as a workspace's chat
  is in Code.

## What is left

Six items, in the order the owner agreed: the loop closed in a chat (1
to 4), then scores (5), then the screen (6). The two rules of "What it
can never change" come with the first four: without them a climb's
numbers can't be trusted.

| | What | Today |
| --- | --- | --- |
| **1** | **Why it failed.** A trial's result names each failed sample's run and what the check said, and the job or a person opens it. Hidden tasks give counts alone ("What it can never change") | `knowledge/trials` gives counts by arm and by case. It names a run only for a sample that was lost |
| **2** | **Try any change.** A job with a budget makes a branch, runs a trial on it, and hands over one card that keeps it ("What an experiment can change") | `knowledge/test` tries pages. No step makes a branch. A branch holds pages and `params`, and a merge lands its pages alone |
| **3** | **Keep going.** The job is told when a trial ends, as it is for a page test (`followUp`), and a person can stop one | "Not built" (docs/knowledge.md): the job reads `knowledge/trials` on its next turn |
| **4** | **Know how.** The `Experiment` page, under `Job` | `Testing a Page Change` covers one change to pages. Nothing says how to climb, or how to bring in a benchmark |
| **5** | **Scores.** A check may answer a `score`, 0 to 1, beside `supports`. A trial shows each arm's mean, and each case's | A check's answer is kept as `supports`, `content` and `locator` (`src/verify.ts`), so 40 to 80 of 100 is two failures |
| **6** | **One screen.** The Experiments view shows tasks down the side, versions across, score and cost in each cell, and opens a cell's runs. It starts one from a goal and a budget | It shows counts, opens no run, and starts only from an installed task set and branches that exist |

**The test of all six:** one of the two benchmarks, run again this way.
If it still needs an app or a loop of its own, something is missing here.

**What the `Experiment` page says:** use the tasks the person names, make
up the rest and hide some. Read every failure before changing anything,
and say what each one calls for: another version of a page, a workflow or
a step, a new type, a program. Make every change the reading
supports, each general enough for a task it has not seen. Never reword a
claim to pass it. Watch cost beside score, since more agents nearly
always score higher. Stop when it stops improving. And how to bring in an
outside benchmark ("A benchmark").

**Item 2 in parts,** in order:

1. A branch names versions of workflows and steps, and every run on it
   follows them.
2. A job saves a version without making it live, and with a budget makes
   a branch and runs a trial on it.
3. Keeping it: one card, and all of it lands or none.
4. What grades a trial is closed to the job that runs it.
5. A case that starts fresh gets the branch's versions.
6. A branch holds graph types, run fresh.

A climb needs the first four. specs/EVAL_SPEC.md §4 says workflows and
steps are "Not branched", which the first changes. A branch's `params`
stay for what uses them now, and nothing new is built on them.

**Later, each when a use needs it:**

- **LibreOffice in strut's image,** with the first climb on
  spreadsheets.
- **A case with a history** (below).
- **The form's budget reaches the job:** `conversation/start`'s `job`
  takes `budgetUsd`, from a page's call only, where the viewer typed it.
  Item 6 needs it.
- **A judge that hears and watches,** for an app that makes sound or
  video. The standard judge reads text and is shown images.
- **`from` on a trial:** a branch made from another branch, so a climb
  builds on its best so far. `knowledge/test` has it for pages.

**Already built, and used as it is:** claims, cases and trials on a page,
a workflow or a step; a trial on up to eight branches, kept, that a
restart picks up; task sets, hidden or open, of up to 1,000 cases; a case
that starts fresh, with its own web, secrets, graph and person; a past
job as a case; a case with `params`; time and cost beside the verdicts;
a budget on a job and everything it starts; and a sample's run, opened
with its files' names (`knowledge/sample`).

### The budget

Built (stakwork/strut#872; docs/jobs.md, "A budget on a job"). It is any
job's to have, not only an experiment's.

- **A person sets it.** `job/start { budgetUsd }`, which Jamie's reply
  carries with only the amount the person gave, or
  `PUT /jobs/:id/budget`. Nothing a job's own agent holds can raise it.
- **What spends it:** the job's runs, their children, their checks, and
  the samples of a trial one of its runs asked for (`ctx.budgetJob`).
- **Strut adds up** what those runs cost, from the cost each run's
  summary has (`totals.cost`), and starts nothing more once the budget
  is spent. The sum is the "$64 of $100" in the list.
- **The gateway is the hard stop** on what is in flight. The job holds a
  link of its own between the person's delegation and each run's link,
  capped at the budget (`src/mothership.ts`).
- **A turn that ended for want of budget** wakes no model turn. The chat
  is told in a fixed line.

Not yet:

- **A job that a budgeted job starts** with `job/start` is not held to
  the budget. No job's agent holds `job/start` today, and a trial's
  samples are held already.
- **A pod's own model calls,** through a key strut granted it, are
  capped by the gateway and are not in strut's sum.
- **A box with no gateway** (no Mothership: a model key of its own,
  local development) has only strut's sum. It starts nothing past the
  budget, and a run in flight finishes, so a climb there can go over by
  what was in flight.

### A test of several pages

Built. `knowledge/test` takes `changes`, each a page by name and its whole new
text: `null` takes the page out, and a name that is not there adds it,
under `parent`. `from`, a test's id, starts both sides from that test's
changed side, so a climb builds on its best so far. A Concept branch is
a copy of the whole tree, a package's pages included (`src/branches.ts`),
so the changed side runs as it does today.

Use it puts one page's wording on today (`knowledge/use`). With
`changes` it lands every page of the test or none: where one of them
cannot be written, it is refused, saying which. A package's page is
written only where its repository is open on the box (question 4,
ruled).

### A case with a history

Not built. A case gains `before`: launches that run first, in order, each a
workflow and its input. The case's own launch then runs, and it alone is
judged. So a case can say: this work was done, then this was asked.

```yaml
claims:
  - text: A new conversation knows which earlier work a message means, without asking.
    workflow: orchestrator
    cases:
      - before:
          - { workflow: job, input: { prompt: "Write a one-page brief on the spring price change, as brief.md." } }
        prompt: Make the pricing brief shorter.
```

In a page's file a case is the workflow's input, so `before` is a key
beside it. An entry is a case, `{ workflow, input }`, or the input alone
when it runs the claim's workflow.

- **One sample is one history.** Every launch of it is the sample's
  trial and runs on its branch. A page the history writes is there for
  the launch that is judged, and goes with the branch.
- **The judged launch starts new.** The history's turns are one
  conversation, and each of its jobs is a job of its own, as a job's case
  is today. The judged launch is a new conversation. It knows of the
  history only what the box kept: its pages, and what its lists show
  (`plans/recent-work.md`).
- **What a launch would start is held,** as in any trial. A history
  names each job as an entry (open question 7), and the judged turn's
  answer carries the brief it would have sent (`held`). The judge reads
  that brief: whether it names the right thing is the test.
- **The judge reads the history, and the run never does.** The work a
  judge is handed (`src/work.ts`) holds the history's runs before the
  judged one, marked as the history. So one claim covers every case, and
  no case needs its answer written down.
- **A sample's work is its own.** The jobs and conversations a history
  makes are listed to that sample's runs alone, a list kept for a person
  (Recent Work keeps each for five minutes) is read new inside a sample,
  and all of it is closed once the sample is judged. Today a trial's job
  is in every list until it closes, so two samples of one case would
  each see the other's history (open question 8).
- **A sample's time and cost are the judged launch's,** so a change that
  understands sooner shows as a number. The history's cost is spent from
  the budget like any run's.
- **A case's id covers its history** (`testCaseId`), so one question
  asked after two histories is two cases.

The first cases are the two failures `plans/recent-work.md` item 6
names, checked by hand so far and for apps only: "experiments.md … in
the stadium repo", and a screenshot of the trials UI asked by a person
who never opened the Knowledge app. Any plan whose last step is "replay
this on a scratch strut, then look" can keep that step as a case
(stakwork/strut#894 item 5).

A dream can be an entry too, once `dream/turns` reads a sample's turns
alone inside one. Today it reads every conversation on the box.

Where: `src/claims-schemas.ts` (the case, and a page's `claims:` block),
`src/graph/claims.ts` (`testCaseId`), `src/trials.ts` (`sampleRun`, and
the sample on `RunTrial`), `src/work.ts` (the history in a work), the
job and conversation lists, and the case form in the Knowledge app.

## Everything else is a prompt

The owner's list. Each could be a page under `Experiment`. Only the
first has been looked at closely. The rest show the shape, and what
Jamie would make up.

| The goal | A case | A check |
| --- | --- | --- |
| **Setting up pods** | A set of repositories to set up | The pods service, and a browser on the pod |
| **A legal task** | A matter and its documents | A model reading the draft against the claim |
| **Web design** | A brief for a page | A model looking at the page in a browser |
| **Making a video** | A brief | A model watching the result |
| **Writing concepts** | Conversations to learn from | A model reading the pages that were written |
| **A benchmark** ("A benchmark") | One of its tasks | Its grader |
| **Knowing what a person means** | Work done, then a new message that names it loosely ("A case with a history") | A model reading what the turn would start against the history |

The answer to a case is a claim's sentence, or something its check
knows. The run sees neither: it is handed the page, never its claims.

### What the pods example needs

None of it is strut's. It is the pods package's pages and steps.

- **A page under `Experiment`,** say `Pod Setup Experiment`: pick about
  ten sets of repositories, some the person's and some common, in a mix
  of languages, unless the person named them, set each up, and improve
  `Pod` and `Pod Setup` toward what feels most real to a person.
- **"Most usable" as claims** on `Pod Setup`. Four are there: it bakes,
  a person gets in, it asked for no secret, and the workspace's page is
  written. Three more:
  - **No dead ends.** Every link and button the test user can reach
    leads to a page that works.
  - **It has something in it.** Lists have rows, and a record opens.
  - **Everything outside is stood in for,** by a stub or a mock in the
    pod.
- **A check that follows every link,** for "No dead ends": a step, as
  `stadeum/pods/baked` is one.
- **Mock data in the repository itself.** The owner: stubbing *"could
  include mock data prs directly if needed"*. Read here as pull requests
  that add seed data or stubs to a repository, opened by the setup
  without asking (open question 3). `Pod Setup` would say so. In a
  trial, pods already holds the push and shows the judge what it would
  have sent.
- **`claim` asks strut for a model key,** for an app that calls a model.
  Strut's grant is built. `claim` doesn't ask yet.
- **A trial leaves nothing behind.** Built: a workspace of the sample's
  own, its images deleted with it, its page a file of the job.
- **A box with stakwork/pods opened as a repo,** so the wording that
  wins has somewhere to land (question 4, ruled).

The two real setups of hive cost $0.31 and $0.66 in model calls, so $100
is 150 to 300 setups, before the judges' own calls. A pod's time is the
pods service's bill, and is not in the budget.

Time is the other limit. Trials run four samples at a time on a box
(`CONCURRENCY` in `src/trials.ts`). A test of ten sets of repositories,
four samples of each on both sides, is 80 setups in 20 waves: hours, at
10 to 20 minutes a setup. And since a pod's time is not in the budget,
nothing caps how long a climb runs (open question 6).

## Later

Each is the same steps, used by something else:

- **The dream writes cases.** When a person corrects the model, the
  dream writes the lesson on a page and the fact as a claim. With the
  question as a case, the fact can't quietly fall out of the pages.
- **Finished jobs as a dream source,** beside conversations: what a
  setup that baked found to work, how a plan's questions were ruled.
- **A claim judged only on its own cases.** A page of 30 facts costs 30
  judge calls after each edit today, because the Knowledge app sets no
  policy on a claim.

## Open questions

1. **Jamie holding the test steps. Ruled (owner, 2026-12-03): "Yes,
   agreed",** to the answer proposed here, put to him as one with
   question 2's. Strut keeps the steps to an admin's own page because a
   trial spends and a page's words are an agent's rules
   (`requireAdminPage`). A budget is the person's yes to the spending,
   so a job with one holds them: `knowledge/checks`, `add-check`,
   `cases`, `trial`, `test` and `sample`. Not `knowledge/use`, which
   stays a person's (question 2).
2. **Who uses the result, and where. Ruled (owner, 2026-12-03), with
   question 1:** a person, in the chat. The job calls `knowledge/use`
   and the person accepts it as a card, as a page edit is (`approve:` in
   `job.yaml`, beside `knowledge/edit-page`), so the page's words stay a
   person's. It is the `[Use it]` the chat shows in "The box is the
   lab". Jamie never uses a result himself, and Use it in the Knowledge
   app stays as it is.

   To look at when it is built: on a page from git the accepted call
   makes a second proposal, the write into the working copy, which an
   admin accepts (question 4). A job's page edit does the same today.
3. **"Mock data prs."** Pull requests that add seed data or stubs to a
   repository, as read above? Or made-up pull requests as data, for an
   app that shows them?
4. **A package's pages. Ruled (owner, 2026-12-03): "Option 1",** of
   three put to him: a change lands only where the package's repository
   is open on the box; or the box keeps a copy of the page that wins
   over the package's; or the diff is handed back for a person to carry.
   So nothing new is kept, and it is as built. Strut never changes a
   package's page in the graph. Use it makes a proposal into the
   package's working copy where the package is opened as a repo
   (Packages → Repos), and that repo's Commit sends the pull request to
   the repository the package is kept in. Other boxes get it as they get
   any change to the package. Where the package is not opened, Use it is
   refused. The pods package's source is `package/` in stakwork/pods, so
   a climb on `Pod` and `Pod Setup` runs on a box with that repository
   open.

   Part of the option: an experiment on a page it cannot write says so
   before the budget is spent. `knowledge/checks` already says where a
   page's text comes from, and why there is nowhere to write it
   (`fromGit`). Proposed: a job's `knowledge/test` refuses such a change
   before any sample runs, with that reason.
5. **What a question runs on.** A case that only asks something needs a
   workflow that answers in one run. The orchestrator sends what it must
   find out to a job, and a trial holds jobs.
6. **How long a climb runs.** Four samples at a time make a pods test
   take hours, and pod time is uncapped. Proposed: `Pod Setup Experiment`
   asks for one sample of each case at first, and four at a time stays
   until a climb shows it is the wall.
7. **A history's jobs.** A trial holds what a turn would start, so a
   history's turn starts nothing. Proposed: a history names each job as
   an entry of its own. Or do a history's turns start their jobs inside
   the sample, with the wake turns that follow?
8. **Whose work a sample sees.** A sample runs as whoever started the
   trial, so that person's real work is in its lists beside the
   history's. Proposed: as it is, with made-up names in the cases, and a
   sample's own jobs and conversations hidden from everything else. A
   person of the sample's own, and a history by two people, need a run
   seen as one person that spends as another.
9. **When Jamie offers one.** The owner asked that he can. Nothing says
   when, and the chat in "The box is the lab" answers a plain request to
   change a wording with "what's your budget?". Read as a rule, that
   makes every change an experiment. Proposed, as a line on the
   `Experiment` page: he offers when the page has cases to judge a
   change by, or when the person says a change did not work. Otherwise
   the change is a card ("Starting one"). He never starts one unasked:
   the budget is the person's yes.
10. **Does a score decide?** Proposed: no. Pass or fail stays the
    verdict and what `better` means, and the mean is shown beside it. A
    compare over scores comes when a climb shows pass or fail is too
    coarse to steer by.
11. **A past job as a case for a change that runs fresh.** It is run
    again as this server was then (`cut`), and a fresh strut has no past.
    Only a branch with graph types runs fresh. Proposed: it runs only
    cases with `start`, and the trial says which it left out.
12. **How many tasks are hidden.** Proposed: a line on the `Experiment`
    page, a quarter of them, picked before the first run.
