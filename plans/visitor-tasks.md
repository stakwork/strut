# Visitor tasks — anyone posts a task and pays for it by Lightning

> **2026-12-14: strut keeps no task store of its own now** (plans/retire-task-store.md).
> The store this plan built, its `task/*`, `grade/*` and `staff/*` steps and the
> `strut/tasks` app are gone; the package that answers the `human` step keeps
> the work. What stays in strut is in docs/tasks.md. The rest is a record.

Status: the strut change is BUILT (2026-12-03), with its tests; the
template and the creator app are written and tried on a local server, and
are not on a box yet. Evan the same day: "ok we can work out the details
later. Doesnt have to be perfect", then "ok update the plan and build it".
The choices under "Rulings" are the defaults built; he may still change any
of them. "Built differently", at the end, says where the build left this
text.

Source: Evan, 2026-12-03, on openwork.stadeum.ai: "what about 'task
creators'? do those really need to be signed into the stadeum instance
itself as an admin/member? It makes sense to have easy task creation by any
anon visitor: show a LN invoice and pay into it, for a budget that can be
paid to a specific task." His examples: upload a poster for people to print
and hang; photos of the menus in an area.

This revises `human-steps.md` in three places: §3's refusal of `human` in a
stranger's public run, §11's later item "`human` in a public run", and its
Rejected "A priced public run as how the client pays". That was rejected
because the client had a Stadeum of their own (ruling 2). Here the creator
has none.

Written against strut `main` @71db7187.

## The decision

A person with no account opens a page, picks a kind of task, writes what
they want done, attaches a file, says what a good answer must show, sets a
budget, pays one Lightning invoice, and sees the answers on that page. No
admin, no member, no sign-in.

Three kinds of people (Evan, 2026-12-03):

| Who | Account | What they do |
| --- | --- | --- |
| Staff | An admin of the Stadeum | Make each kind of task once, watch tasks, settle disputes |
| Creator | A visitor, none | Writes the ask, pays, sees the answers |
| Worker | A visitor, signed in | Takes a task, answers it, is paid |

Each creator's money pays only that creator's task: the payment is their
own credit, their task sets its budget aside from it, and each answer's pay
is counted against that budget before a worker sees the task.

Nothing new is added for it: no account kind, no second ledger, no task
types made by visitors. A TEMPLATE is two things an admin (or Jamie) makes
once: a task type, and a workflow with a `human` step that anyone may run at
a price. A visitor's paid launch of that workflow is the task.

One rule changes: **a PAID public run may ask a person, when what it set
aside covers the pay.** A free public run still may not.

## What is there today

- **A visitor already pays, uploads and reads results.** The host's sheet
  shows the invoice as a QR and claims it (`web/src/visitor-pay.ts`); a
  runnable workflow saved `attachments: true` takes files with its launch;
  the page reads back the runs it launched, as far as the item's `results`
  allows (`src/public-surface.ts` `visitorRuns`).
- **Worker pay already reaches the charge.** An accepted answer's pay is
  marked as its step's cost (`src/steps/core/human.ts`, `withUsage`), and a
  public run is charged base + markup × cost when it ends
  (`src/payments/ledger.ts` `chargeFor`). The markup is the server's take.
- **A worker needs no app built.** Tasks (`strut/tasks`) draws any type. A
  type's `check` is shown the task's `show`, so a model can hold a photo to
  the creator's own words. A lease lasts up to 24 hours, a task up to a
  year.
- **A parked run is already not charged.** `launchDetached` returns before
  `publicRuns.ended` when the run's status is `waiting`, and a durable
  resume carries `origin: "public"`, the credit and the cap
  (`launchDurableResume`).
- **Three places refuse the task:**
  - saving a workflow that reaches `human` as runnable
    (`src/public-runnable.ts`, `PARKING_STEPS`);
  - the runner: "a public run cannot wait" (`src/runner.ts`,
    `parkRefusalFor`);
  - the task store, for any run in a stranger's tree (`src/createStrut.ts`,
    the `refusal` dep over `noRemoteSpend`).
- **Public runs are built to end soon.** A waiting run keeps one of the 10
  slots in flight; at boot every public run with no controller in memory is
  charged as an error (`src/public-runs.ts`, `reconcile` and `outcomeOf`);
  the launcher's view answers `charge_pending` for any run with a summary
  and no charge (`src/public-routes.ts`); the agent tools' `IN_FLIGHT` has
  no `waiting` (`src/public-agents.ts`).
- **The page forgets with its tab.** The host keeps the visit and the paid
  credential in `sessionStorage` (`web/src/app-host.ts`, `purseStorage`).

## The change: one strut PR

### 1. A priced workflow with a `human` step may be runnable

`src/public-runnable.ts`: a WORKFLOW whose closure reaches `human` is
refused only when the item is free or has no `capUsd` ("asks a person, who
is paid: give it a price and a cap"). A `human` STEP as a public tool stays
refused: a tool's call answers at once.

### 2. A public run with credit may park

`src/runner.ts` `parkRefusalFor`: the `origin === "public"` refusal applies
only when the run has no credit (`RunOptions.credit`).

### 3. The creator's budget, and pay held to it

The invariant: **a public run never owes workers more than its cap.**

- **The budget is the launch's.** A runnable workflow saved `budget:
  "<input field>"` takes its run's cap from that field of the launch's
  input, in dollars, at most the item's `capUsd`. The amount set aside (and
  so the invoice) follows it: base + markup × budget. `src/public-surface.ts`
  (the field and its shape), `src/public-runnable.ts` (the save: the
  workflow's `input:` block has that field as a number, and the item a
  `capUsd`), `src/public-routes.ts` `launch` (read after the input is
  parsed; a number above zero, else `400`). Nothing new is sent: the field
  rides in `input`, so a page, an agent and plain HTTP all launch as today.

- `src/public-runs.ts`: `fund(workflow, runId, micros)`. For a run on file
  with a token and a cap, it adds `micros` to the entry's `pay` when
  `pay + micros <= cap`, saves the file, and answers ok. Otherwise it
  answers why not.
- `src/tasks/tasks.ts` `ensure`: after the `known` early return (so a wake's
  replay never counts twice) and before the task is written, it calls a new
  dep `fund(control, msat)` with the type's `paySats`.
- `src/createStrut.ts`: the `refusal` dep lets through a run that is itself
  a public run with credit. Peer trees and the runs a public run starts stay
  refused. `fund` turns the msat into dollars at the rate now and calls
  `publicRuns.fund`; a run that is not public is never asked.
- Two guards in `ensure` for a funded public run, each closing a way pay
  could be booked and not charged:
  - `copies` above 1 is refused. Answers to an expired task would be paid
    while the step throws and marks no cost.
  - A type with `payOn: "ok"` is refused. Its pay is booked after the step
    returned.

### 4. A public run that waits

- `src/public-runs.ts`: `parked(workflow, runId)` takes the run out of
  `flights` and leaves it on file, so it holds no slot and no room under a
  daily cap. `track`, which every resume calls, counts it again. `admit`'s
  same-key check also finds a run on file. `reconcile` leaves a run whose
  summary is `waiting` alone and uncounted. `outcomeOf` no longer reads
  `waiting` as an error.
- `src/createStrut.ts` `launchDetached`: on `waiting`, a public run calls
  `publicRuns.parked`.
- `src/public-routes.ts`: the launcher's view never says `charge_pending`
  for a waiting run. `src/public-agents.ts`: `waiting` joins `IN_FLIGHT`.
- The launcher's cancel of a waiting public run answers `409`: a worker may
  hold the task. It ends when it is answered or at its deadline. (Not
  built: see "Built differently".)

### 5. The way back

`web/src/app-host.ts`: `purseStorage` is `localStorage`. The visit and the
credit then outlast the tab, so the same browser reads its tasks tomorrow
and spends what a run did not use. This holds for every public app.

### 6. Words

- `docs/tasks.md`, `docs/public.md`, `docs/payments.md`, `specs/API.md` §17.
- `plans/human-steps.md`: a line at §3, §11 and Rejected pointing here.
- `src/concepts/App.md`: how a template is made, so Jamie builds one when
  asked (a type, a priced workflow with a `human` step, a public page).

### Tests

- `public-runnable.test.ts`: free with `human` refused; priced with a cap
  saved; `human` as a tool refused.
- `public-runs.test.ts`: `fund` within and past the cap, and once per task
  across a wake; `parked` frees the slot; a waiting run survives
  `reconcile`.
- An end-to-end test on a server with `FakeWallet`: buy credit, launch with
  a file, the run waits, a worker answers, the run ends, the charge is
  base + markup × pay, the page's visit reads the output.
- The refusals: a free public run, `copies: 2`, a `payOn: "ok"` type, a
  second task past the cap, cancel while waiting.

## Then, on a box: the template

No strut code. Made on openwork through Jamie or the API.

| Thing | What |
| --- | --- |
| Task type `errand` | App `strut/tasks`, open, 500 sats, a 24 hour lease, 72 hours to be answered, one to three photos, an optional note, no hold. Its `check` is `grade/judge` with a rubric that reads the task's instructions. |
| Workflow `post-errand` | Input: `instructions`, `must_show`, `count`, `budget_usd`. Step 1, a model refuses an ask that is harmful or unclear. Step 2, a `foreach` over `count`, all at once, each a `human` with `show: { instructions, must_show }` and `files: ["attachments/*"]`; one nobody answered is passed over. Its output declares the workers' photos as artifacts. |
| Public view | `post-errand` runnable: markup 1.2, `capUsd` 50, `budget: "budget_usd"`, `attachments: true`, `results: "output"`. Tasks (`strut/tasks`) online. |
| App "Post a task" | A public app that grants `post-errand`: the kind, the instructions, a file, what the photo must show, how many, what it costs, Post. Then this browser's tasks with their state and photos. |

The check is the creator's "AI review": the type's rubric tells the model to
hold each photo to the task's `must_show`, so the creator sets it with their
own words.

A new kind of task later is a new type and workflow, and one more name in
the app's `grants.workflows`.

`results: "output"` shows the creator the photos and the note, never the
worker's id.

At 53,420 dollars a bitcoin, 500 sats is 0.27 dollars. A creator who asks
for 10 photos sends a budget of 3 dollars (the page adds room for the rate
to move); the invoice is 3.60 dollars (about 6,700 sats). Ten answered
photos are charged about 3.20 dollars: 5,000 sats to the workers, the rest
the server's. What is left stays the creator's credit for the next task.

## Rulings

Defaults, each the simplest that works. Evan rules.

1. **The reward for one answer is the template's; the budget is the
   creator's.** The creator chooses how many answers to pay for.
2. **The type's check accepts**, held to the creator's own words. Accepted
   is paid is charged. The creator has no veto yet. Staff review as they do
   today.
3. **The template's first step screens the ask.** Refused, the run fails
   and is charged its model cost alone. Staff see and cancel tasks in the
   Workers app.
4. **No refund.** Credit a run did not use stays for a year, for more tasks
   on this server. The page says so before the invoice.
5. **One worker a `human` step in a public run, and no pay-on-OK types.**
6. ~~A waiting task is not cancelled by its creator.~~ **A creator may
   cancel:** the open tasks close and the answers already paid are charged
   ("Built differently").
7. **The visit and the credit are kept in `localStorage`**, for every
   public app.
8. **The server's take is the item's markup.**

## Known limits

- **Dollars and sats.** The price and the cap are dollars; pay is sats. The
  admin leaves room in `capUsd` for the rate to move. Too little room and
  the task is refused after the invoice was paid: the run fails, the credit
  stays.
- **Answers show when the task finishes.** The creator's page reads the
  run's output, which is there once every task was answered or passed over.
  Until then it says how many it waits for.
- **One purse a browser.** Two tabs each save the whole purse; the last to
  save wins.
- **A take-back after the charge.** Staff who reject a paid answer take the
  pay back from the worker; the creator was charged already.

## Not in this plan

- A reward for one answer that the creator sets.
- A refund to an invoice or a Lightning address.
- The creator accepting or rejecting an answer: a review door, pay that
  waits for the OK with an automatic OK after a set time, and a charge taken
  from what was paid. A "no" goes to staff (my recommendation, not ruled).
- The check seeing the creator's own file (a photo of their pet to compare
  with).
- Private details (an address, a door code): the instructions are shown to
  every worker handed the task.
- Tasks by place. (Workers picking from a list of tasks was left out here
  and built after the first use, below.)
- A price and a cap in sats.
- A creator app strut ships, as it ships Tasks, that draws every kind's
  form from its `input:` block. An app grants workflows by name today.
- A task made by a run that a public run started.

## After the first use (2026-12-03)

Evan posted and paid a real errand on openwork, opened it as a worker, put
it down, and could not get it back: a task a worker passed on was never
handed to them again. His words: "if they drop it, cant they just do it
again?" A task type now has `retake` (docs/tasks.md, "Taking a task
again"): on, a worker is handed a task again after passing on it or letting
it run out, never one they answered. The errand template's type is saved
with it. The other rule that showed up there, one task in hand at a time,
is unchanged.

The same day two different errands waited there, a poster to hang and a
menu to photograph, and the worker app could show neither by name: a
worker was handed the older one and reached the other only by answering or
passing on the first. Evan: "why cant we just list the names of the errands
there and the user can just choose?" A task type now has `pick`
(docs/tasks.md, "Picking a task"): on, a worker's page lists the open
tasks they could take, with what each asks (`task/list`), and takes the
one they choose (`task/next { task }`), under the same checks as any take.
Off by default, and never with tests: a type whose workers are handed the
next task keeps its tasks unseen. The errand type's setting and the worker
app's list of errands are box content, made once this is on the box.

## Built differently

- **A creator may cancel.** Cancelling a waiting run already told the task
  store to close what the run had opened (`src/park.ts`, the `task`
  source's `cancelled`), so nothing was added to refuse it. The answers
  paid before the cancel are charged, by the rule.
- **The charge counts every answer that was paid**, not only what a `human`
  step returned. A run cancelled right after an answer, before its wake
  replayed it, had paid a worker and marked no cost. `src/public-runs.ts`
  now adds `unreturned` to what the log spent: the pay of the run's
  answered tasks whose step never ended with a cost (createStrut's
  `unreturnedPayUsd`). That also covers an answer that came in while the
  rate could not be read, which was a known limit.
- **A public run that ends closes its open tasks** (createStrut's
  `endPublicRun`, `tasks.cancelRun`), so no answer can be paid after the
  charge. Only a run that failed or was cancelled has one.
- **The fallback sits inside the subflow.** A `foreach` body's own
  `options` are not read, so `onError` goes on the `human` step in the
  workflow the body runs.
- **The launch names its files.** A file pattern that matches nothing
  fails the task, and a template has no way to say "if there is a file".
  So the workflow takes `files` as a `json` input and the page sends
  `["attachments/*"]` only when the creator attached one.
- **`GET /public` lists an item's `budget`**, so a buyer who reads the
  listing knows the invoice follows that field.
- **The pay sheet's words.** "in this tab, even after a reload" is gone
  from `creditLine`: the credit now outlasts the tab.
- **The template and the app are box content, not in this repo.** Written
  and tried on a local server with the stand-in daemon
  (`scripts/fake-sphinx-daemon.ts`): the workflows `post-errand` and
  `post-errand-one`, the type `errand` and the app `post-task`. There the
  type took no check and the workflow no screening step: there was no
  model.
