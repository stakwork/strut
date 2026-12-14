# Retire strut's own task store

Status (2026-12-14): strut's deletion (step 2 of the order of work) is
built, in the pull request this plan is in; "Built differently", at the
end, says where the build left the plan. Step 1's three small changes
outside strut are merged (stakwork/stakwork#52, stakwork/strut-teleop#5,
stakwork/stadeum#206). It replaces the plan in strut#1308, which was
written before the boxes were read.

Strut's own task store (`src/tasks/`, the `task/*`, `grade/*` and most
`staff/*` steps, the `strut/tasks` app) is deleted. Work by people is the
business of the package that answers the `human` step: stakwork/stakwork, on
the boxes that have workers.

## The ask

The owner, 2026-12-14:

> We want to remove the built in stuff and stick to the package.

> we need to design the clean migration.

Only the quoted words are the owner's. The rest is proposed. Read against:
- strut `main` @02aad7a2;
- stakwork/stakwork `main` @8ed00c8 and strut-teleop `main` @2314823;
- peel.stadeum.ai and stakwork.stadeum.ai, read on 2026-12-14.

## Where things stand

**The package keeps none of its work in the old store.** Its skills, tasks,
answers, workers and grants are in its own graph. What people earn is in
strut's ledger. It pays out and invites by calling strut, and those parts
of strut stay.

**Nothing live uses the old store on the two boxes that have workers.**
Every version of every workflow, every app's grants and sources, every
custom step, the old store's counts and the public view were read on both:

| | stakwork.stadeum.ai | peel.stadeum.ai |
| --- | --- | --- |
| Worker pages (Tasks, both scanners, Drive) | name the package | name the package |
| Live workflows that ask a person | ask skills the package holds | ask skills the package holds |
| Custom steps made on the box | none call the store | none call the store |
| Runs waiting on the store | none | none |
| The public view | nothing reaches a `human` step | nothing reaches a `human` step |
| Old task types | all 6 off | all 3 off |

Peel's teleop was the last live user. It was brought to strut-teleop `main`
and its `mower-rescue` moved into the package on 2026-12-14.

**No other box has work by people or the package** (the owner,
2026-12-14). So there is nothing left to move anywhere, and nothing to
check elsewhere.

**What the old store still does today:**
- It catches the asks the package does not take: a kind of work the package
  does not hold, a run anyone may start (a public run), and a run another
  strut launched with no person behind it. Those make a task in a store no
  page shows.
- It sits beside the package as code: 18 modules (about 11,900 lines, and
  11,300 more of tests), 22 `task/*` steps, 42 `staff/*` steps, 2 `grade/*`
  steps, 42 routes, a seeded app, and grants on the three agent workflows.

## The stories, after

**A worker** sees nothing change. A link to the old Tasks page
(`strut/tasks`, or `strut/worker` before it), saved in Peel or on an old
invite, opens the box's worker page.

**An admin** sees nothing change in Stakwork. Payments, invites and Support
work as today.

**A workflow** that asks for a kind of work nobody on the server holds fails
at once and says so.

**A server with no package for people's work** cannot run a `human` step.
The step fails at once and says to install a package that answers it.

**A run anyone may start** cannot ask a person. A workflow that reaches a
`human` step is refused when someone adds it to the public view.

**Someone building a worker page** names the package its buttons call
(`worker: <package>` in `app.yaml`). A page that grants a `task/*` step is
refused when it is published, with the line to add.

**The assistant** loses nothing where a package answers: strut#1294 already
took these tools away there. On a server with no package it has no task
tools, because there is no work by people.

## What strut keeps

The package calls these. They are strut's and they stay:

1. **The `human` step.** It asks the package and waits on its answer.
2. **The ledger and the pay door** (`ctx.services.pay`), with customers'
   accounts (`src/payments/accounts.ts`, `deposits.ts`).
3. **Payouts.** The four steps Stakwork's Payments tab uses
   (`staff/payouts`, `staff/save-payouts`, `staff/payout-read`,
   `staff/payout-resolve`) and a worker's own withdrawal.
4. **Invites.** The invite service and the package's door to it, the invite
   link (`/public/i/:code`) and a web invite's sign-in.
5. **Support**, the `support/*` steps.
6. **The kit's worker hooks and strut/views' worker screen.** They call the
   package the page names.
7. **An app's `tasks:`**, handed to the package when the app is published,
   and a journey's `seed.task_types`, handed to the package on the copy.

Three pieces of 3 and 4 are wired up inside the code being deleted. They
are kept, and move beside the code they belong to in `src/payments/`:

- the four payout routes, which are defined in the old store's routes file.
  Stakwork's Payments tab calls them through the four steps, so they keep
  their paths (`/tasks/payouts*`) and nothing about them changes;
- the invite service, which is switched on as part of setting up the old
  store's routes;
- the wallet a worker's page call carries (their payouts door and Sphinx
  address), which strut builds only when the old store exists.

Nothing a person sees changes with those three. The `human` step's limits
(`COPIES_MAX`, `FILES_MAX`, `WITHIN_HOURS_MAX`) and the helpers that hand an
app's `tasks:` to a package (`src/tasks/app-types.ts`) move out the same way.

**The files on disk stay where they are.** `<dataDir>/tasks/invites.json` is
the invite service's own file and is in use: it holds every web invite's
sign-in, the package's invites included. `tasks.db` is read by nothing after
this; it stays as the record of what was there. Nobody archives that folder
whole.

## What goes

- `src/tasks/`, apart from what moves out above, and its tests.
- All 22 `task/*` steps and both `grade/*` steps.
- 38 of the 42 `staff/*` steps. The four payout steps stay.
- Every `/tasks…` route but the four payout routes.
- The `strut/tasks` app and its seed. Its links become a redirect to the
  box's worker page. A box that still has the app drops it at boot, and
  takes it out of the public view so the redirect answers.
- In the `human` step: the fall-through to the store. It asks the package or
  fails with one of three messages (no package; the package does not hold
  that kind of work; this run may not ask a person).
- In the public view: the rule that let a priced workflow ask people, and
  what counted their pay against the run (`fund`, `parked`, `unreturned` in
  `src/public-runs.ts`).
- In the three agent workflows: the `task/*` grants and their `approve`
  entries. Also strut#1294's filter in `src/agent-tools.ts`.
- In `createStrut`: the options `tasks` and `tasksApp`, and a host's own
  `services.tasks`. No host sets any of them.
- The kit's default of `task/<job>` for a page that names no package, and
  the web UI's link from a run waiting on `task:<id>`.
- The welcome the store sends a worker who already had Peel
  (`welcomeWorker`). Support's own welcome to a new contact is not the
  store's and stays.
- **In the package:** `migrate`, its helper `_move.ts` and their tests
  (about 1,400 lines). Every box that had tasks has moved, so it has
  nothing left to do.
- The text: `App`'s "Worker apps" (down to how a page names a package and
  uses the hooks), "Tasks a visitor pays for" and its journey example;
  `Workflow Builder`'s "When a workflow asks a person"; `Orchestrator`'s
  WORK FOR PEOPLE paragraph. Each says work by people is a package's, and
  that package's own page says how. Also `docs/tasks.md`, `specs/API.md`
  §14, the area's row in `AGENTS.md`, and a status line on the store's five
  plans (`human-steps.md`, `task-owners.md`, `visitor-tasks.md`,
  `worker-progress.md`, `browser-workers.md`).

## Known, and accepted

- **`book-scan-page` on stakwork.stadeum.ai is retired** (ruled
  2026-12-14). Its 81 answers waiting for an OK are not moved and are never
  paid. The retired scanner's app and workflows on that box (`book-scanner`,
  `book-scan-page`, `book-ledger` and some never-run candidates) stop
  working. They are the box's content, for its admin to delete.
- **Nine unfinished `book-scan-beta` scans** by one worker on that box stay
  behind. The skill is switched off in the package.
- **Who took an old Sphinx invite.** The move copied each worker's grants,
  so everyone who came in by an old invite has their work. Strut's own note
  of the taker was only in the store. Two small effects, for old invites
  only: one that was taken by someone who already had Peel reads
  "cancelled" in the admin's list instead of "used by" them; and if strut's
  cancel of such an invite never went through, a second person could come
  in by it.
- **What only the store had:** rounds and groups, holding pay and taking it
  back, a budget and a daily cap on a kind of work, a check that is a step,
  a paid public run that asks people, and a member's own kinds of work
  paid from their own account. The package left the first
  three out on purpose. It builds the others when someone asks.
- **A busy worker's requests count with everyone else's at their address.**
  The store gave an active worker a budget of their own (240 requests a
  minute). Now a worker's page counts against the public view's budget for
  its address, 1,200 a minute, as any visitor's does. Many workers behind
  one address share it.
- **A worker who already had Peel gets no welcome from Support.** That one
  welcome was the store's, so a box with the package does not send it today
  either. Someone who joins by a new Peel invite is still welcomed: that is
  Support's own.

## Order of work

1. **Outside strut, first.** The package's checks run against strut `main`,
   so these merge before strut's deletion does (the package's tests of
   `migrate` build the old store through strut's routes, and fail without
   it):
   - stakwork/stakwork: `migrate`, `_move.ts` and their tests go (the tests
     build the old store through strut's routes), with the admin page's
     grant of `migrate` and the unused `WORKER_APP_STEPS`. Its README stops
     saying strut answers what it does not hold.
   - strut-teleop: one journey fixture (`rescue-phone-sim.yaml`) uses
     `stakwork/stakwork/pay` instead of `task/adjust`.
   - stadeum: `scripts/promote.sh` stops promoting `stakwork/strut-workers`,
     and that repository is archived.
2. **Strut: the deletion**, one pull request. Proved by:
   - a package's worker step on a strut with no store still withdraws and
     still knows its person's address;
   - Stakwork's Payments tab reads and saves payouts;
   - a package's web invite signs its person in, and an old Tasks link opens
     the box's worker page;
   - a `human` step with no package, with a kind of work nobody holds, and
     in a public run each fail with their message;
   - the package's whole suite against the branch.
3. **The boxes take the release.** After it, peel.stadeum.ai and
   stakwork.stadeum.ai are checked by hand: a worker takes and hands in a
   task, an admin OKs it and it is paid, a withdrawal goes out, and a new
   invite signs its person in.

## After this plan

- **Customers** (the rework of stakwork/stakwork#18). It is built on the
  pay door. The calls it still needs there (opening an account, a hand
  deposit or refund, Add sats, the statement) are its own change to strut.
- **Support's steps into the package**, as its README lists.

## Decided

- **The payout routes stay as they are** (the owner, 2026-12-14: "that is
  fine"). The package uses them.
- **Nothing deprecated is left behind** (the owner, 2026-12-14). The one
  thing kept for the old store is the redirect of old Tasks links, because
  workers have them saved. Otherwise no option or alias stays:
  - a worker page names its package, and one that grants a `task/*` step
    is refused when published. Strut does not fill the package in;
  - the options `tasks` and `tasksApp` go outright;
  - the package's `migrate` goes with the store.
- **No other box is checked**, since none has work by people.

## Built differently

- **XP and levels stay.** `src/payments/levels.ts` is the payouts door's,
  not the store's: a worker's level is worked out from what the ledger says
  they earned, and the package's page shows it. Nothing was lost.
- **An app that declares kinds of work (`tasks:`) and names no package is
  refused when it is built**, as one that grants a `task/*` step is. There
  is nowhere for its kinds of work to go.
- **A journey that seeds kinds of work (`seed.task_types`) and reaches no
  package that takes them is refused**, with the reason, before it starts.
- **The live test of the `journeys` workflow is kept**
  (`src/journeys/workflow.live.test.ts`). It ran on the Tasks app; it runs
  on the starter templates now.
- **Small things that went with the store:** the kit's check that an app
  grants `task/next` and `task/submit` (`taskAppProblem`), the invite
  service's `type` and `types` on a new invite (a package's invite names
  its app), and the store's clock option, which is `payments.now` for the
  payouts and the books that still read it.
