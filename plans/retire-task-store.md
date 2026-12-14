# Retire strut's own task store

Status (2026-12-14): a plan, nothing built. Strut's own task store
(`src/tasks/`, the `task/*` and most `staff/*` steps, the `strut/tasks` app)
is removed. Work by people becomes the business of whichever package
answers the `human` step: stakwork/stakwork, on the boxes that have
workers.

Strut keeps what that package, and the people it pays, rely on: the
`human` step, the ledger and pay door, payouts, invites, sign-in, Support,
and the worker views and hooks.

Companions:
- `plans/admin-asks-assistant.md` (strut#1307): the assistant's tools for
  the package's work. Independent of this plan; either can land first.
- The store's own plans, superseded at the end: `plans/human-steps.md`,
  `task-owners.md`, `visitor-tasks.md`, `worker-progress.md`,
  `browser-workers.md`.
- stakwork/stakwork's README, "Moving a box's tasks here".

## The ask

The owner, 2026-12-14:

> so in the plan do all the old tools get deleted then? If they'll just be
> hidden, why have them at all?

> yes plan it, in a separate plan pr

Only the quoted words are the owner's. The rest is proposed. Read against:
- strut `main` @2ead1a06;
- stakwork/stakwork `main` @3544174;
- the default branches of every repository and package checkout that might
  call in: hive, stakgraph, peel, peel-android, stadeum, stadeum-fleet,
  sphinx, sphinx-voice, jamie, pods, unblockable-browser and the
  strut-packages;
- read-only calls to peel.stadeum.ai and stakwork.stadeum.ai.

## Why

When stakwork/stakwork took over the work, it left strut's store behind:

- **It is hidden, not gone.** strut#1294 stopped offering its `task/*`
  steps to agents wherever a package answers `human`. Everywhere else they
  are still the only task tools.
- **It is a fallback nobody watches.** A `human` step naming a kind of
  work the package does not hold goes to strut's store, where no admin
  page shows it. So does every public run that asks a person.
- **It can pay twice.** The move copies; it leaves the store as it was.
  stakwork's README says "an answer moved here must not be decided in the
  old Stakwork app too, or it is paid twice."
- **It is twice the code:** about 11,600 lines in `src/tasks/` with 11,300
  more of tests, 22 `task/*` steps, 42 `staff/*` steps and 43 routes. Each
  change to work by people has two places it could go.

## The stories

**A worker** on a box with the package sees nothing change. A link to the
old Tasks page (`strut/tasks`, or `strut/worker` from before that), saved
in Peel or on an invite, keeps opening the box's worker page. It does
today too, while Tasks is out of the public view.

**An admin** keeps everything in Stakwork:
- Payments, Support and invites keep working, since they are strut's
  ledger, payouts, invites and Support, which stay.
- What goes is strut's old staff routes, which the uninstalled Workers app
  called.

**A workflow** whose `human` step names a kind of work this server does not
have fails at once, saying so. Today it quietly makes a task in a store no
page shows.

**A server with no package for people's work** cannot run a `human` step.
The step fails at once and says to install a package that answers it.
Agents there get no task tools, because there are none.

**A public run** (one anyone may start) that asks a person is refused, as
a free one already is today. Paid ones are open question 1.

**The assistant** loses nothing on a package box: #1294 already hid
these tools there. Their grants and that filter go.

## What is there today

| | Today |
| --- | --- |
| The store | `src/tasks/`: 18 modules, about 11,600 lines, 30 test files. On disk: `<dataDir>/tasks/tasks.db`, `invites.json`, `tests/` |
| `task/*` | 22 steps: 10 a worker's page calls, 4 a run calls (`reply`, `group-status`, `adjust`, `leases`), 4 for admins and the builder (`types`, `report`, `set-type`, `grant`), 4 for customers (`set-own-type`, `account`, `deposit`, `deposit-read`) |
| `staff/*` | 42 steps, each one request to a `/tasks…` route. 28 are the store, `adjust` with them. Not the store: 4 payouts, 6 customer accounts, 3 invites and `tasks-online` |
| `grade/*` | `grade/judge` and `grade/overlap`: sealed graders that only the store runs |
| Routes | 43 in `src/tasks/routes.ts`. The payouts, invites, owners and online routes are mounted there too |
| Apps | `strut/tasks`, seeded. Its stand-in: while Tasks is out of the public view, its links open the box's worker page (`tasksStandIn`). Renames: `strut/worker` → `strut/tasks`, `strut/staff` → `strut/workers` |
| The `human` step | Asks the package first. It goes to the store when there is no package, when the package says it does not have that kind of work (`status: "none"`), and for any run that may not ask a package's people: a public run (free or paid), a run another strut launched without a person's credential, and the runs those start (`humanAsks.refusal`) |
| Agents | The `orchestrator`, `job` and `builder` workflows grant `task/*`; #1294's filter hides them where a package answers |
| peel, 2026-12-14 | Runs the package. Strut's store: 3 types still on, 3 tasks in progress, 17 answers to review |
| stakwork.stadeum.ai, 2026-12-14 | Runs the package; `stakwork/workers` is not installed. Strut's store: 6 types, all off; 44 tasks in progress and 90 answers to review (81 of them `book-scan-page`) |

The newest task in strut's store on both boxes is from 2026-12-12 19:33
UTC, before the move. Nothing has written to it since.

## What stays

Each item below is used today by the package, a host or the people it
pays. Where it lives inside `src/tasks/`, it moves out first, with no
change in behavior.

1. **The `human` step.**
   - It asks the package and parks on its answer.
   - It refuses a run that may not ask a person, now with no store behind
     the refusal.
   - It keeps its limits (`COPIES_MAX`, `FILES_MAX`, `WITHIN_HOURS_MAX`),
     which move out of `tasks.ts`.
2. **The ledger, the pay door (`ctx.services.pay`) and payouts
   (`ctx.services.payouts`).** Balances never move (ruled 2026-12-10).
3. **Payouts for admins:**
   - the steps `staff/payouts`, `staff/save-payouts`, `staff/payout-read`
     and `staff/payout-resolve`, which Stakwork's Payments tab grants;
   - their routes, `/tasks/payouts*`, which move out of
     `src/tasks/routes.ts`. They can be renamed (`/payouts*`), since only
     those four steps call them.
4. **Invites:**
   - the invite door (`ctx.services.invites`), which the package uses;
   - `/public/i/:code`, and `POST /visitors/session` with an invite code.

   `createInvites` is built inside the store's route setup today and is
   built on its own.
5. **Support:**
   - the `support/*` steps and the Workers app's own SQLite;
   - the Sphinx daemon's push of each DM (`support/receive` on the app name
     `strut/staff`, through the rename to the box's `workers: true` app).

   The welcome to a new worker is wired only to the store's `newWorker`
   hook today. So by the code, a new worker on a package box is never
   welcomed. It moves to strut's worker door: the first call from a person
   with a Sphinx address. It then holds on any box, with or without a
   package.
6. **The worker's bag on an app door.** It carries the payouts door, the
   Sphinx address, the rate and the apps to a package's worker steps.
   Today it exists only when strut's store does (`workerServicesOf` returns
   nothing without `workerTasks`). It is built without the store.
7. **The kit and the views:**
   - `useTask`, `useKept`, `useWorker`, `useTaskHistory`, `useWithdraw`,
     `useTaskFileUrl` and the rest;
   - strut/views' `WorkerPage`, `TaskForm`, `TaskPhotos`, `PayInfo` and the
     words.

   They call the worker package's steps (`<package>/<job>`). A page whose
   app names no `worker:` falls back to `task/<job>` today; it gets the
   box's provider package instead (open question 3). The kit's copy of the
   answer schema becomes the only one strut keeps.
8. **An app's `tasks:`.** They go to the package's `declare` only. An app
   that declares `tasks:` on a server with no package is refused at
   publish, saying why. The package-side helpers in `app-types.ts` stay.
9. **Journeys.** `seed.task_types` goes to the package's
   `provides.journey`, as it already does where there is one.
10. **The stand-in.** `strut/tasks` and `strut/worker` links keep opening
    the box's worker page, as a redirect, once the app is gone.
11. **The data on disk.** `<dataDir>/tasks/` stays where it is. The
    package's `migrate` reads it directly, with no strut code. Archiving it
    is an admin's call, later.

## What goes

- `src/tasks/`, apart from what moves out above.
- All 22 `task/*` steps.
- 38 of the 42 `staff/*` steps: the store's 28, the 6 customer accounts,
  the 3 invites and `tasks-online`. Only the 4 payouts steps stay.
- `grade/judge` and `grade/overlap`.
- The `/tasks…` routes, apart from payouts.
- The `strut/tasks` app and its seed. Its links stay, as a redirect.
- The `task:` park source, once no run waits on one (the gate below).
- In the three agent workflows: the `task/*` grants and their `approve`
  entries. Also #1294's filter in `src/agent-tools.ts`, and the line in
  `src/job-seed.ts`.
- In `createStrut`:
  - the options `tasks` and `tasksApp`;
  - a host's own `services.tasks` (no host brings one; nothing outside
    strut calls the store);
  - `STRUT_HOST_CONFIG`'s `tasks.principal`.
- The web UI's link from a run waiting on `task:<id>` to the Workers app.
- The text:
  - `App`'s "Worker apps", "Tasks a visitor pays for", its account-widget
    lines and its journey example on `strut/tasks`;
  - `Workflow Builder`'s "When a workflow asks a person";
  - `Orchestrator`'s WORK FOR PEOPLE paragraph.

  Each becomes one generic line: work by people is a package's, and its
  page says how. Also `docs/tasks.md` (down to what stays), `specs/API.md`
  §14, and a status line on each of the store's five plans.

## What goes with the store

These are features only the store has, which the package left out. Each
needs a yes before it goes:

| Feature | Used today | Default |
| --- | --- | --- |
| Customers: a member's own kinds of work, paid from their own account (`task/set-own-type`, `account`, `deposit`; `staff/owner*`) | stakwork has none (2026-12-12). Its Workers database kept the old tables, which nothing reads | Goes |
| A budget and a daily cap on a kind of work | Not in the package | Goes. The package can add them when someone asks |
| Rounds, and groups of tasks | The package left them out for good | Goes |
| Holding pay before it can be withdrawn, and taking it back | Left out on purpose | Goes |
| Adjustments (`task/adjust`, `staff/adjust`) | One strut-teleop journey fixture uses `task/adjust`; the real workflows use the package's `pay` | Goes; the fixture moves to `stakwork/stakwork/pay` |
| A check that is a step (`grade/judge` on a type) | The package judges with a workflow | Goes |
| A public run asking people, paid for by its launcher (`plans/visitor-tasks.md`) | Only the store does it. It was built for openwork, which is being deleted | Open question 1 |
| XP and levels (`plans/worker-progress.md`) | The package's `me` sends none, so its worker page draws no level | Goes with the store; a package may send `xp` later |

## The gate: on every box, before the release that removes it

1. **No box runs work by people on strut's store alone.** On each box,
   strut's `/tasks/types` must have no type with tasks, or the package must
   be installed and the box moved. Peel and stakwork.stadeum.ai run the
   package. Every other box is checked; an admin with the key reads one
   route.
2. **Everything is moved.** In Stakwork, `migrate { dryRun: true }` moves
   nothing more on the box, and each type's `notMoved` is accepted.
   - On stakwork.stadeum.ai that covers the 44 in progress and 90 to
     review.
   - On peel, it covers the 3 types still on in strut's store. They are
     switched off first.
   - Nothing in strut's store is decided by hand meanwhile: that is how an
     answer gets paid twice.
3. **No run waits on strut's store** (parked on `task:<id>`). `migrate`
   wakes the ones it moves to ask the package. Any run still waiting is
   listed and cancelled by its owner.
4. **Strut's old invites.** One nobody opened gives no invite-only work in
   the package (its README, "What is not here yet", item 3). The admin
   accepts that, or sends new ones from Stakwork.
5. **`stakwork/workers` is uninstalled everywhere.** Already true on peel
   (2026-12-13) and stakwork.stadeum.ai (read 2026-12-14).

## Outside strut

- **The Sphinx daemon** (sphinx `wasm/daemon/src/push.ts`) posts each DM as
  `support/receive` to the app `strut/staff`. That keeps working: Support
  and the rename stay. No change.
- **stakwork/stakwork:**
  - `migrate` keeps reading the files on disk. Its test of the move builds
    a box on strut's store (`package.test.ts`, "moving a box's tasks
    here"), so the fixture is written as files instead (`tasks.db`,
    `invites.json`).
  - `_answer-schema.ts`'s unused `WORKER_APP_STEPS` goes.
- **strut-teleop:** the journey fixture `rescue-phone-sim.yaml` uses
  `stakwork/stakwork/pay` instead of `task/adjust`.
- **stadeum:** `scripts/promote.sh` stops promoting `stakwork/strut-workers`.
- **stakwork/strut-workers** (`stakwork/workers`) is archived. Nothing
  installs it.
- **peel and peel-android:** nothing. Workers' saved `strut/tasks` and
  `strut/worker` links keep opening through the redirect.
- **Hive, stakgraph's lab host, stadeum-fleet and the other packages:** no
  calls in. Their tests' `tasksApp: false` and `staff: false, worker:
  false` are already ignored options.

## Work items, in order

1. **strut, moving out what stays** (one pull request; removes nothing,
   changes no behavior):
   - the payouts routes and the invite service, out of
     `src/tasks/routes.ts`;
   - the worker's bag, without the store;
   - the `human` step's limits;
   - the package-side helpers in `app-types.ts`;
   - the kit's answer schema as the one copy;
   - Support's welcome, on strut's worker door.

   Tests: a package's worker step on a strut whose store is turned off
   still withdraws and still knows its viewer's address. Stakwork's
   Payments tab reads payouts.
2. **The packages and stadeum:** the teleop fixture, the package's move
   test on file fixtures, its dead code, and `promote.sh`.
3. **The gate** on each box, run by an admin. The results go in the
   removal's pull request.
4. **strut, the removal** (one pull request):
   - The store, its steps, routes and app; the grants and #1294's filter.
   - The `human` step asks the package or fails, saying why.
   - The kit's default is the box's provider.
   - The redirect for the old Tasks links.
   - The pages and docs, and a status line on the store's five plans.
5. **Boxes take the release.** `<dataDir>/tasks/` stays on disk.

## Open questions, each with a default

1. **A public run that asks people and pays them from what its launcher
   set aside.** Only the store does it; openwork, which it was built for,
   is being deleted. Default: it goes, and a public run cannot ask a
   person. Otherwise the package takes paid public runs, through what
   strut already hands it (`funds`).
2. **Customers.** Default: they go. The package builds them when Stakwork
   has one.
3. **A page that uses the worker hooks but names no `worker:`.** Default:
   the host fills in the box's provider package, so a page written for
   strut/tasks works on any box that has one. Otherwise `worker:` is
   required, and a build without it is refused.
4. **A `human` step on a server with no package.** Default: it fails at
   once with the message above. Strut ships no stand-in provider.
5. **The data on disk.** Default: kept. An admin archives it later.

## Not in this plan

- `plans/admin-asks-assistant.md`: the assistant's reads and cards on the
  package's work.
- Moving Support's steps into the package (stakwork's README, "What is not
  here yet", item 4). Support stays strut's here.
- The ledger, pay and payouts: strut's for good.
