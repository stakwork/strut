# Datasets, training and RL environments on a box

> **Status (2026-12-30): a plan, items 1–6 built.** A package ships
> claim sets (`claims/<name>.yaml`): claims about strut's `job`, sealed,
> with their cases (docs/packages.md, docs/knowledge.md "A TASK SET"). A
> trial runs a task set on several branches, kept as one record that a
> restart picks up, each branch against the first, lost samples left out
> (docs/knowledge.md "A TRIAL IS KEPT"; `POST /trials`, the Knowledge
> app's Experiments, `knowledge/trial` in a budgeted job). Its runs say
> they are tests. Asked to, it keeps every model call of its samples, and
> a dataset is built from the ones that passed (docs/knowledge.md "A
> TRIAL'S MODEL CALLS AND A DATASET", docs/models.md "Recorded calls";
> `POST /trials { record }`, `knowledge/dataset`). A package trains a
> model on a dataset with the org's own Tinker key and answers its name
> (stadeum/tinker, `knowledge/dataset { into }`). Items 7–8 are not
> built. It extends
> `specs/EVAL_SPEC.md` (one loop of claims, cases, branches, trials and
> compares) and `plans/experiments.md` (a goal and a budget, and Jamie
> does the rest) from "is this change better?" to "make a dataset from
> it, train a model on it, and let a model practice on it".
>
> **The goal (owner, 2026-12-29):** *"This needs to be a core capability
> of stadeum (building datasets and creating self-serve RL environments).
> Our own inkling fine-tune/RL is a first use case, but we need to be
> building tools and capabilities for anyone to do similar experiments
> and hill-climbs."* And: *"Long comparisons should work on dev."*

## Problem

What a person wants to do:

- **Know whether a change helps.** A new model, an edited page or a
  shorter tool list: does the work get better, on enough cases to trust
  the answer, without a laptop running for three hours?
- **Keep the good work as a dataset,** to train or test a model with.
- **Train a model on it** and see, on the same cases, whether it beats
  the one they use now.
- **Let a model practice their tasks,** with their own checks as the
  reward.
- **Share a set of tasks,** or keep one private, with its answers hidden
  from the work being judged.

The first use did all of it except practice, off the box. Tasks were
files in a private repository. A script on one machine turned them into
claims and cases, ran the trials, waited and collected. Another script
recorded the model calls through a proxy. A Python script turned the
passing samples into training data and fine-tuned on Tinker. Each piece
worked; none of it lives on a box, and nobody else can use it.

What the first use showed:

- **Speed.** 16 tasks, 4 samples each, on two models took about three
  hours a build: a server runs 4 samples at a time (`CONCURRENCY`,
  `src/trials.ts`).
- **Restarts.** A box's nightly update restarts strut, and samples in
  flight are lost: a trial's queue lives in the process.
- **Tool definitions.** Every model call of a job carried 67,000 tokens
  of them, 92% of each training example. The text is being cut apart
  from this plan; a shorter tool list is measured with this loop.
- **Lost samples looked like failures.** Samples lost to a provider
  outage were counted as failures by the compare.
- **Tests looked like work.** Samples judged by checks look like
  verified work to anyone exporting a box's history to train on, and to
  the dream reading it.
- **Corrections.** A person corrected every narrow first attempt.
  Training on that attempt would teach the narrow habit.

## What changes

| | Today (the first use) | On a box |
| --- | --- | --- |
| **Tasks** | Files in a repository, turned into claims by a script | A **task set**: a package of cases and sealed checks, installed where it runs |
| **A run** | A script starts trials, waits and collects | An **experiment run**: a task set × arms × samples, on the box, kept as one record |
| **An arm** | A branch: pages and params | The same; a model, a tool list or a checkpoint is a param |
| **Recording** | A proxy on a laptop | Strut keeps a sample's model calls itself, when asked |
| **A dataset** | Python joins calls to verdicts | A **dataset build**: passing samples, nothing trained from before a correction, whole samples held out |
| **Training** | A script and a key on a laptop | A **training job from a package** (Tinker first): dataset + base model → a checkpoint, offered as a model |
| **Practice (RL)** | Not done | The same experiment as the environment: rollouts are samples, rewards are verdicts |
| **A hill-climb** | `plans/experiments.md`: Jamie changes pages | The same, and an arm can change a model or a tool list too |

The rules stay as they are:

- **One loop.** A new need makes a noun more general, never a path
  beside it (EVAL_SPEC §10).
- **Nothing names a kind of task.** An app build, a legal answer and a
  workflow differ only in their cases, checks and pages.
- **Strut has no training code.** A package brings the trainer: Tinker
  today, another one tomorrow (EVAL_SPEC §9).
- **Everything else is a prompt** (`plans/experiments.md`): what the
  cases are, what good means, what to try next.

## Work items

1. **Task sets as packages.** A package may ship cases, and claims
   about a workflow it does not own (strut's `job`), sealed. Once
   installed, the checks run on the package's cases, and nothing a job
   reads shows them (EVAL_SPEC §6). A release updates them as it
   updates a package's own claims (`applyPackageClaims`). A case names
   its start packages, which a fresh case already installs in its
   throwaway strut. The repository stays the package's source, opened as
   a repo and committed with `package/commit`. Today a package ships
   only claims about its own steps and workflows: no cases, nothing
   sealed about another's workflow. **Built (2026-12-29):** claim sets,
   `claims/<name>.yaml`, each `{ workflow, sealed?, cases, claims }`;
   every claim judged on every case of its file, its checks `manual`. A
   package of claim sets alone is listed by them and uninstalls them.

2. **Experiment runs at benchmark scale.** One run takes:
   - a task set;
   - its arms, each a branch of pages and params;
   - samples per case;
   - a budget.

   It starts the trials, and survives a restart: a sample cut short
   runs again. It leaves one record:
   - verdicts by arm;
   - time and cost;
   - the compare of each arm with the first.

   The compare leaves out samples lost to infrastructure (a provider
   that didn't answer, a sandbox that went away) instead of counting
   them as failures. How many samples run at once is a deployment
   setting, with the budget as the limit. **Built (2026-12-29):** a trial
   takes `package` and `branches` (its arms) and is kept
   (`<dataDir>/trials/runs/<id>.json`); a task set runs up to 1,000 cases;
   `n` stays at most 20, or 100 with a budget. The caps on cases and samples
   rise to a benchmark's size (`CASES_MAX`, `TRIAL_N_MAX`; the
   experiments plan's row "As many cases as a benchmark has"). The
   Knowledge app's experiments list draws it ("Where it shows" there).

3. **Tests are known as tests everywhere.** A sample's runs already
   carry `trial` on `run.start`. Every reader of a box's ordinary work
   leaves them out by default: the dream, Recent Work, the graph's run
   nodes, an export of verified work. The dataset build is the one
   reader that wants them, and says so.

4. **Recorded calls.** An experiment can ask strut to keep each model
   call of its samples: the request as sent (system prompt, tool
   definitions, history) and the answer, by run and step (`nameRun`
   already names them). Strut keeps one file per agent loop beside the
   run, rewritten at each call, and starts a new one where it compacted
   the history. They're in the OpenAI chat format strut sends any
   OpenAI-compatible model, so training data is what serving gets. Off
   unless asked. This replaces the laptop proxy. **Built (2026-12-30):**
   `trial({ record: true })` → `RunTrial.record` → `ctx.calls`, recorded
   by a language-model middleware in `resolveModel` (the AI SDK's
   standardized prompt, tools and answer, so the same whatever provider
   answered; the request unchanged), one file per loop in
   `<run>/calls/`, a fresh sample's brought home with its log. Anthropic's
   own text editor is recorded as the function every other provider is
   offered. The archive holds a run's log alone, so retention's eviction
   drops its calls.

5. **Dataset builds.** A step over an experiment's samples:
   - keep those whose checks all passed;
   - where the case's person had to answer, train only what the work
     did after their last message;
   - hold out whole samples.

   It writes one conversation per line (system prompt, tools, messages,
   each assistant message marked trained or not) and keeps the file as
   the experiment's artifact, for download or for item 6. Which arms
   and cases to include are params; it names no kind of task. **Built
   (2026-12-30):** `knowledge/dataset` and `POST /trials/:id/dataset
   { arms?, cases?, holdOut? }` write `<dataDir>/trials/datasets/<id>.jsonl`
   (`GET /trials/:id/dataset?split=`), the deployment's secrets and common
   token shapes masked; the task repo's `train/sft.py` reads it as it is.

6. **A training job from a package.** `train` takes a dataset, a base
   model and its settings. It fine-tunes (LoRA), and reads the
   held-out loss before and after. It saves the weights and closes the
   session at once: Tinker serves a checkpoint only once its session is
   closed. Then it offers the checkpoint as a model on the box: a model
   name on a provider the box already has (`plans/add-model-provider.md`,
   stakwork/strut#1530). It runs as a job with a budget, with the org's
   own trainer key as a secret the package requires. The next
   experiment names the checkpoint as an arm's model. **Built
   (2026-12-30):** the package stadeum/tinker, whose workflow `train`
   takes `{ trial, holdOut?, name?, dryRun? }` and the trainer's settings as
   `params` (base model Inkling 2 Small, epochs, batch, maxSteps, lr,
   rank, maxLength, the context in the model's name by default). It
   builds the trial's dataset as it was last built (its arms, cases and
   held-out samples, read with `knowledge/trials`) with strut's
   `knowledge/dataset { into }`, which also writes it into the run's
   folder: the one piece of strut it needed, since a package's steps
   hold no `trials` and a sandboxed `exec` sees only the run's folder.
   Then `exec` runs the
   trainer, Python inline with a PEP 723 header, under `uv run`, the
   key through `secretsEnv`. It trains the `split: train` lines, reads
   the held-out loss on the `split: test` lines, saves the weights,
   closes the session, and answers `model`:
   `tinker/<base>:peft:262144:serving;tinker://<id>:train:0/sampler_weights/<name>`.
   On a box the gateway calls only the models the Models page allows,
   so each new checkpoint is allowed there by hand today. The gateway's
   Bifrost (core v1.16.0) matches `regex:` entries in a key's allowed
   models, so stadeum could allow every checkpoint of a base model it
   allows with one pattern, and no strut change. A checkpoint has no
   price row: budgets count its calls as $0, and the job's budget does
   not cap Tinker's training bill.

7. **Practice: the RL door.**
   - **Rollouts and rewards.** A rollout is a sample of an experiment.
     Its reward is the trainer's function of the sample's verdicts and,
     for helpfulness, how often the person had to answer.
   - **The trainer's sampler.** The trainer runs one, and strut's model
     calls for that experiment go to it (a provider record with
     `nameRun`). The sampled tokens and their probabilities are then
     kept with the run they belong to (EVAL_SPEC §9).
   - **What's needed:** enough samples at once for a group of rollouts
     (item 2), and an arm whose params name the newest checkpoint for
     each batch.

8. **A hill-climb over any param.** The experiments plan's climb changes
   pages. An arm here can change a model or a tool list too, so the same
   climb picks among those. This needs nothing beyond items 2 and 6.

## First use

Inkling 2 Small, fine-tuned to build strut apps, on dev, one item at a
time. Each step builds the general piece, not the first use's script.

1. Items 1–3:
   - the first use's tasks as a task-set package on dev;
   - an experiment of strut main against a shorter tool list, as a
     branch of `job`'s `params.tools`;
   - its samples left out of every training export.
2. Items 4–5: Sonnet samples recorded, and a dataset built from the
   passing ones.
3. Item 6: Inkling 2 Small fine-tuned on that dataset, offered as a
   model on dev, and run as an arm against the base model and Haiku.
4. Item 7 once the fine-tune moves the numbers.

## Decided

- **Long comparisons run on a box** (dev first), not on a laptop (owner,
  2026-12-29).
- **This is a Stadeum capability for anyone's experiments.** The Inkling
  fine-tune is its first use, not its shape (owner, 2026-12-29).
- **The measures are the work's quality and its help to the person.** A
  correction from the person is signal, and a model that asks when it
  needn't scores worse, never better.

## Open questions

1. **Hidden checks on someone else's box.** Sealed keeps a task set's
   checks from jobs, not from the box's admin. A benchmark whose answers
   must stay secret from the box's owner needs its checks run elsewhere,
   on a grader's box. Is sealed enough for now?
2. **A shared box under load.** Experiments share dev with people's
   work and its nightly update. A box of their own later?
3. **Trainer keys and serving.** Each org brings its own Tinker key as a
   package secret. Who pays to serve a checkpoint once trained?
4. **The RL sampler.** Tinker Serving's chat endpoint may not return
   token ids and probabilities for a checkpoint. If not, the trainer's
   own sampler sits behind the provider record.
5. **Dataset format.** The OpenAI chat format strut sends, converted by
   each trainer, or each trainer's own? Proposed: strut's, so one
   dataset serves any trainer.

## Not in this plan

- **Cutting the tool text, and a smaller tool list.** Their own pull
  requests, measured with this loop.
- **The experiments plan's rows** this plan doesn't touch: a test of
  several pages, a case with a history, the `Experiment` page.
