# Evals — Spec

How strut measures a candidate: what a claim is, what runs to test it,
what is being tried, and how two tries are compared. Builds on `SPEC.md`
(the engine). `EVOLVE_SPEC.md` is the layer above: what kinds of thing
change between tries, and how a winner is kept.

> **Strut measures. Something else decides what to try next.** A
> measurement is a set of verdicts on samples. Whoever reads them — a
> person, Jamie, the dream, a training loop — is the optimizer. Strut
> holds none of their rules: no rounds, no scores to beat, no rule for
> keeping a change, no rewards.

The detail of each piece is in its area's doc: claims, trials, tests and
branches in [docs/knowledge.md](../docs/knowledge.md), journeys in
[docs/apps.md](../docs/apps.md), runs and `paramOverrides` in
[docs/engine.md](../docs/engine.md). This file is the map, and §10 is the
rule every change here is held to.

---

## 1. The nouns

| Noun | What it is | Status |
| --- | --- | --- |
| **Claim** | A sentence about a subject (a step, a workflow, a Concept, an app, a node, a job), with one or more checks. Its status (supported, refuted, stale, unknown) is computed on read from its evidence, never stored | built |
| **Check** | Any step or workflow that judges work and answers supports or refutes. Its policy (`always`, `on_change`, `sample`, `manual`) says when it fires. A journey is one kind of check (`app/journey`) | built |
| **Evidence** | One verdict: about one version of one subject, from one run, observed by code or asserted by a model or a person | built |
| **Case** | What to run: a workflow, its input, optional `params`, what it starts from, and who it is for. A package ships cases with its claims (§6, task sets) | built |
| **Branch** | A candidate: the Concept pages, the `params` and the versions of workflows and steps that differ from main | built |
| **Trial** | Run cases on one or more branches (its arms) `n` times; every claim a case tests judges each sample; kept, so a restart runs again what it cut short | built |
| **Compare** | The verdicts on two branches, with each side's pass rate and a p-value; a trial's arms, each against its first | built |

There are no other nouns. A dataset is a claim's cases. A rubric is its
claims. A grader is a check. A benchmark run is a trial.

---

## 2. Two ways a claim is checked

- **A thing that exists.** An app version, a published workflow, a
  workspace. The check runs against it: an app's journeys, a publish check.
  No case is needed.
- **Work a case produced.** A trial runs the case, and each check is handed
  the whole work: the root run and every run it caused (`src/work.ts`),
  judged once, when all of it has finished.

Anything else is one of these two. An eval of the builder runs a build
request as a case; its checks then play journeys on the app the work
built.

---

## 3. Cases, and where they run

A case is a workflow, one input to it, and optional `params`: overrides
of the workflow's knobs, which may narrow what it is allowed (fewer
tools, more approvals) and never widen it. A case kept from a past job
also carries `cut`, the time that job was asked, so its runs see jobs,
Recent Work and repositories as they were then.

Where a sample runs:

- **Here** (the default). In this strut. A case whose workflow is a job's
  (`job`, `builder`) runs as a job of its own, closed once it is judged,
  with its deliverables kept.
- **Fresh**. A case with `start: { packages: [...] }` runs in
  a throwaway strut holding those packages, and its checks run there too.
  The verdicts come home and the strut is dropped. This is the throwaway
  strut journeys already play in (`src/journeys/copy.ts`), moved out of
  journeys so cases and journeys use one. A case needs it when its work
  writes apps, workflows or packages: samples run side by side on the live
  strut would collide, and leave their writes behind. Its `start` may also
  give the web its runs see (fixtures for the sites it names; every other
  site is real) and test secrets, so the work calls the person's API as it
  builds, and a check (`run/verify`) runs the workflow it built on other
  inputs, on the same web. It has a graph of its own, whatever the
  server's, so a package that keeps graph types installs there, and
  `start.graph` puts nodes and edges in it before the work starts.

**Who it is for.** A case may have a `person`: what they want and know
beyond what they asked, and their own secrets. The sample's runs act as
them, so a step reads their value of a secret first, as a person's run on
a server does. With what they know, a stand-in plays them. After each turn it reads
the conversation, the request and each reply, and answers as they would:
a question it is asked, a choice it is offered, work that misses what they
want. Or it says nothing, once the work is what they want. It asks for
nothing beyond what they know, and leaves checking the work to the checks:
a stand-in that invents demands measures itself. Each answer is
the next turn of the same work, in the same fresh strut, up to `turns`.
The checks then judge the whole work, and the sample records what the
person said and what every turn cost.

**Their yes.** A fresh sample's strut is its own world, and the person it
is for says yes there to every card the work asks for: a proposal (a graph
type), an approval card (moving an installed package to a repository), a
step its host gates. The yes comes the moment the card is made, as the
sample's admin, so a card only an admin accepts goes through too. The
call that made the card reads what the yes applied, and the card and its
yes stay in the sample's runs, so a grader sees what the work asked for.
`person.approves` says otherwise: `false` holds every card, as a trial on
the live strut does, and a list of step types (globs) lets only those
through. A question a human step asks is not a card: what the person knows
answers it. Every person a sample acts as is the same test person, the
fresh strut's admin, with or without a `person` on the case.

**Their home.** In container mode, where a sample's programs run in
sandboxes, they start in a home folder of the sample's own: every run of
the sample shares it, so a later turn finds what an earlier one left, and
it is removed with the sample. Samples that
shared a home could leave files for each other, and a sample must start
from exactly what its case gives it.

So a sample measures two things: the quality the work reached, and what
it cost the person. Neither is a rule about asking. Work that builds the
right thing unasked costs nothing. A question the person cares about costs
a turn and raises quality. One they do not care about costs a turn for
nothing, and work that misses costs a correction. A reader weighs the two;
strut holds no rule for it.

What the person knows is the case's answer key, so the work never reads
it: a case with a person runs fresh. The stand-in is a grader's: its words
are fixed in its workflow, never on a page a branch could change, and it
runs on main, so every candidate answers to the same person.

---

## 4. Branches: the candidate

A branch is a named copy of the Concept pages, in a graph namespace of its
own, plus a git branch of the same name in the history
(`src/branches.ts`). A run on a branch reads and writes Concepts there and
nowhere else. The rest of the graph is the live one. Every run it starts
is on the same branch, a conversation stays on the branch its first turn
ran on, and a branch never crosses to another strut.

**Params**. A branch may also hold overrides of workflows'
`params`, keyed by workflow name, applied to every run on it as that
run's `paramOverrides` (docs/engine.md). For example `{ builder: {
model: "tinker/inkling-2-small" } }` makes a branch whose only
difference is the builder's model. A case's own `params` still win over
the branch's, as an entry run's `params` win over `paramOverrides`. They
follow a case's rule: they narrow what a workflow may do, never widen
it. (Not the engine's `$settings`, which is another thing.)

**Versions**. A branch may also name other versions of workflows and steps
(`src/branch-versions.ts`):

```yaml
versions:
  workflows: { solve: v7 }
  steps: { sheets/recalculate: v3 }
```

A run on it that asks for `solve` gets v7, however it gets there: the run
itself, a `subflow`, a step an agent is granted, a run or a job it starts.
Every other run gets the live version, and nothing live changes. A workflow
that names a version itself (`type@vN`, a `subflow`'s `version`) keeps it.
Each run records the version it ran, so a verdict is about that one. The
checks that judge a sample always run at the live versions.

The list, like `params`, is fixed when the branch is made, and each version
must be there then. One that is gone when a run needs it fails that run; the
live one never stands in. Two things do not follow the list yet, and refuse
such a branch: a merge, and a trial with a case that starts fresh (§3).

**Not branched:** apps, packages, and the rest of the graph. A candidate
that changes one of those is a new version of it, measured as itself, or
work that runs in a fresh strut (§3).

**Verdicts count where they were made.** A branch's evidence counts on
that branch, and main's on main, so a bad sample on a branch never
changes main's status.

---

## 5. Trials and compares

**A trial** (`knowledge/trial`) runs each of a claim's cases `n` times.
At most 20 samples a case and 20 cases a claim, or 100 of each on a job
with budget left. Each sample records its verdicts, how long it took and
what its model calls cost. It takes any claim a case tests.

**A trial on arms** (an experiment run) takes a task set's cases (§6) or a
claim's, and several branches. Every case runs `n` times on each, and the
trial is kept as one record: how each sample ended, each arm's verdicts,
time and cost, and each arm against the first. A sample lost to what it
runs on (a provider that did not answer, a sandbox that went away) is left
out, never judged as a failure. A restart runs again what it cut short.
The job that started it ends its turn, and gets one new turn with the
result when the trial ends. A person, or that job, can stop a trial: it
ends with the verdicts it has.

**A compare** is a test today (`knowledge/test`): main against a branch
made for the change (`test-<id>`). The claims' cases run `n` times on
the change (those whose runs read a changed page, and every case written
by hand), and main is topped up to as many. Each side's count
carries a one-sided 95% Clopper–Pearson lower bound, and the two sides a
two-sided Fisher exact p. `knowledge/use` lands the winner on main, as a
proposal where a page comes from git. Any two branches compare the same
way (`GET /branches/:name/compare?against=`), so a change of `params` (a
model) is tested like a change of pages.

---

## 6. Sealed claims

An eval's claims are hidden from what it measures. A sealed claim's
text, checks and evidence live in a namespace of their own, written only
by a person on an admin page or by a sealed workflow (`src/sealed.ts`).
A run's log names only the open claims that judge it, and a job that
works on evals has raw graph queries turned off.

**Hidden journeys**. A journey check plays files in the app's
own `journeys/`, which the model under test can read. A sealed claim's
journey check takes the journey in its config instead.

**Task sets**. A package may ship claims about a workflow it does not
own (strut's `job`), each with the cases that test it, sealed when it
says so: its claim sets, `claims/<name>.yaml`. That package is a task
set. Its install records them as the package's claims, a release
updates them, and its uninstall retires them. They sit in no YAML a run
reads, and a case that starts fresh runs where the task set is not
installed.

---

## 7. Budget

A job's budget caps its model calls, in code, at the gateway. A trial or
compare started from a job spends that job's budget, and a batch on a
spent budget starts nothing. It is the only gate.

---

## 8. Proposers

A proposer reads verdicts and makes the next candidate:

- a person, in the Knowledge app;
- Jamie, in an experiment: a goal and a budget, with everything else a
  prompt (`plans/experiments.md`);
- the dream, turning corrections into claims and page proposals;
- a training loop outside strut (§9).

A proposer reads verdicts across cases, never one: a change fit to one
case is the wrong-insight problem the first Concept eval hit. Its rules
are its own, and live in its pages or its code, never in strut's.

---

## 9. Training a model

A training loop is a proposer whose candidates are checkpoints. Strut
needs no training code for it:

- Its candidate is a branch whose `params` name the checkpoint as the
  model.
- A rollout is a trial sample. Its reward is the trainer's function of
  that sample's verdicts.
- **Export** (`GET /workflows/:name/samples`): a trial's samples as rows (run, branch, case,
  each claim's verdict, time, cost, transcript), read by the trainer.
- **Recorded calls and a dataset.** A trial that asks (`record`) keeps
  every model call of its samples as the model was handed it, and a
  dataset build turns the samples whose checks all passed into
  conversations in the OpenAI chat format: nothing before a person's last
  message trained, whole samples held out, secrets masked
  (docs/knowledge.md, plans/datasets-and-training.md items 4 and 5).
- **Training is a package.** Its workflow writes a trial's dataset into
  its run (`knowledge/dataset { into }`) and trains with the org's own key
  (stadeum/tinker, for Tinker). Its answer is the trained model's name,
  which a branch's `params` name as the model.
- **Exact tokens.** Strut's own agent loop calls an OpenAI-compatible
  proxy the trainer runs over its sampler, which keeps the tokens it
  sampled and their probabilities. What is trained is then what is
  served: the same loop, tools and pages. A provider record
  (`STRUT_PROVIDERS`, `nameRun: true`) may ask that each model call name its run, so the
  proxy joins tokens to verdicts. Off by default, so calls through the
  Mothership and the gateway do not change.

---

## 10. The rule for changes here

- **One loop.** A new need is met by making one of the nouns more
  general, never by a path beside them. A change that only adds a path
  for one workflow, one model or one kind of task is the wrong change.
- **Today's tests pass unchanged.** Page tests and journey tests are the
  proof that a change generalized and did not fork.
- **Nothing names a kind of task.** A legal task, an app build and a
  video differ only in their cases, their claims and their pages.
- **Strut's code holds two things, and changes only when one is
  missing.**
  - The instruments a check measures with: following a journey through
    an app (`app/journey`), opening a page in a browser (`browser/verify`),
    calling an endpoint (`http/verify`), running a workflow (`run/verify`),
    and a model judging the work against a page (the standard check,
    `concept-check`).
  - The world a case's fresh strut gives the work: its packages' steps and
    its own, the stand-in web (`start.web`), test secrets (`start.secrets`),
    a graph of its own with its starting data (`start.graph`), and a test
    person its runs act as, with their own secrets (`person.secrets`) and a
    home of their own that goes with the sample, who says yes to every card
    unless the case says otherwise (`person.approves`).
- **A package holds everything particular to a task**: what is checked,
  the expected answers, a rubric page, and any check composed as a
  workflow. A new task, or a new way to grade one, is never a change to
  strut.

---

## 11. What is next

Each step makes one noun more general:

1. **One throwaway strut.** Move it out of journeys; journeys behave as
   before.
2. **Trials on any claim.** Drop the Concept-only refusal.
3. **Cases that start fresh, and hidden journeys** (§3, §6).
4. **Branches with `params`**, verdicts counted by branch for every
   claim, and a compare of any two branches (§4, §5).
5. **Export, and model calls that name their run** (§9).
6. **A person on a case** (§3): a stand-in answers each turn, and the
   sample records what they said.

---

## Earlier versions

This file once specified an older eval: `params` as the dataset,
`eval/score` as the grader, and the `concepts-eval` loop in mcp's lab.
Claims replaced it; git history keeps it. Its section on detached runs
and reattach is now in [docs/engine.md](../docs/engine.md), "Runs launch
detached".
