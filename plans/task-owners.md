# Task owners: who pays for a task type, and who may use it

Status: built in two stacked pull requests: part 1 (the money) and part 2
(access).

## The decision

A package that runs work for several customers (stakwork/strut-workers'
Customers) needs strut to enforce two things it cannot enforce itself:

- **Money.** A customer deposits sats, and its tasks are paid from them. A
  customer whose balance is spent gets no more tasks made. Until now the
  package kept customers in its own SQLite, deposits were typed in by hand,
  and nothing stopped a customer's tasks from being made and paid while its
  balance in the package read negative.
- **Access.** A customer makes and edits its own task types and reads its own
  tasks, answers and spend, and nobody else's.

Strut holds the generic pieces that control money and access, and never says
"customer". The word here is **owner**: an id a task type names
(`TaskType.owner`), with an **account** in strut's ledger and **members** who
act for it. Null on a type is the **house**: the admins' types, paid from the
wallet, exactly as before. A box with no owners behaves as it always did.

What a customer IS — its name, contacts, billing, requests, the
customer-facing app — stays the package's. The package maps a customer to an
owner id.

Workers are not per owner. A worker stays one server-wide actor with one
balance, grants per task type, and is paid out from the house wallet. Suspend
and ban stay with admins.

## Part 1: the money

### An owner on each task type

`TaskType.owner` (`task_types.owner`), saved and returned through every path
that saves a type: `PUT /tasks/types/:name` (`staff/save-type`),
`task/set-type`'s admin-approved card (`mergeType`; the card says "Paid by"),
`TaskTypeInput.owner`. Left out, a save keeps the type's owner (a page that
does not know the field never clears it); null is the house. A type may name
only an owner whose account is open (`unknown_owner`).

### Accounts in the ledger, in msat

`src/payments/accounts.ts`, kept by both ledger stores (`ledger-sqlite.ts`,
`ledger-memory.ts`), one conformance suite (`accounts.test.ts`):

- `accounts(owner, paid, spent, held)`: running totals, never deleted, no
  expiry. `free` = paid − spent − held.
- `account_entries`: append-only. `deposit`, `adjustment` (+ or −, a − never
  overdraws), `hold`, `release`, `charge`, `refund`.
- `account_holds(task, owner, type, msat, left_msat)`: what each task set
  aside, once.
- `account_types(type, held, spent)`: what a type's tasks hold and were
  charged, read by the budget check.

An admin opens an account (`PUT /tasks/owners/:owner`, `staff/open-owner`).

### Who pays

`payerFor` in `src/tasks/tasks.ts`, generalized from #1023's `funds` hook,
decides for each task, in order:

1. **A paid public run** (plans/visitor-tasks.md): its own credit, as before.
   The owner's account is not touched.
2. **The type's owner**: its account.
3. **The house**: the wallet, as before owners.

The task records the account in `TaskRecord.payer` (`tasks.payer`), so a later
change of the type's owner never moves money that was set aside.

- **When a task is made** (`ensure`): its pay × the most answers it may ask
  (its copies, or the type's `copies.max` when a disagreement asks one more)
  is set aside from the account in one ledger transaction, together with the
  type's `limits.budgetSats` (what its tasks hold and were charged, in all).
  Short: `insufficient_funds:`; over the budget: `limit_reached:`. Either way
  nothing is made and the step's `onError` runs. A replayed step finds its
  task and sets nothing aside twice.
- **When an answer is booked** (`book` → `ledger.pay({ owner })`): the
  worker's earning and the owner's charge are one ledger transaction. The
  charge takes the task's hold first, then what is free; what neither covers
  (the type's pay rose after the task was made, or an answer was restored
  after its hold was released) is the house's, recorded as `shortMsat`.
- **Released**: what an expired or cancelled task set aside, copies a task
  did not need, a rejected answer of a type that pays on OK. Released when the
  task leaves `open` (`tell`), after a booking and after a rejection; the
  minute's sweep reads the open holds a page at a time as a backstop.
- **Refunded**: a take-back (`ledger.takeBack`) gives the charge back in the
  same transaction; a restore (`ok` after a review's rejection) charges it
  again.
- **Adjustments** (`staff/adjust`, a group review's adjustment) on an owner's
  type are charged to its account from what is free, or refused
  (`insufficient_funds`) before anything is paid.
- A test served in a real task's place, and a standing type's pick-up, are no
  run's: their answers are charged to the type's owner from what is free.

The balance is the hard stop. `budgetSats` stays an optional per-type cap: for
an owner's type it is checked atomically when the pay is set aside; the check
when a task is handed out (`limitsReached`) is unchanged.

Model checks and grading stay billed as before (`deps.principal ??
kind.changedBy`): they are billed to an actor in dollars, and an owner's
account is sats. Billing them to an owner is left for later.

### Deposits

- **Lightning**: `POST /tasks/owners/:owner/deposits { sats }`
  (`staff/owner-deposit`) asks the wallet for an invoice; `PendingDeposit`
  carries the owner; once it settles, `ledger.deposit({ owner })` writes the
  wallet's `deposits` row and the owner's `deposit` entry in one transaction.
  Read with `GET /tasks/owners/:owner/deposits/:paymentHash`
  (`staff/owner-deposit-read`); the minute's check credits one paid after the
  page closed.
- **By hand**: `POST /tasks/owners/:owner/credit { kind, sats, key?, why? }`
  (`staff/owner-credit`): a `deposit` for money that came some other way, an
  `adjustment` (+ or −, with why) for a correction.

### The books

The wallet should hold what every owner has not spent (free and held) beside
what workers are owed. `GET /earnings?wallet=1` adds `owedToOwnersMsat`, and
`coverMsat` is now balance − owed to workers − owed to owners. A deposit by
hand raises what is owed without raising the wallet: the cover shows the
admin by how much to top it up.

## Part 2: access

### Membership

`owner_members(owner, actor, role)` in the task store (`task-store.ts`,
`task-store-sqlite.ts`): which actors act for an owner, `admin` (also changes
who acts for it) or `member`. Admins manage it through
`/tasks/owners/:owner/members` (`staff/owner-members`,
`staff/set-owner-member`, `staff/remove-owner-member`); an owner's own admins
through its door (`owner/set-member`, `owner/remove-member`).

### Only an owner's own runs make its tasks

In `ensure`, before anything is set aside, a task of an owner's type is made
only when the run's principal (`StepContext.principal`, passed by the `human`
step) is one of the owner's members, or the run is an admin's
(`TasksDeps.adminRun`: createStrut's `personIsAdmin`, where a launch with the
key or an automation is the admin's and a member's page, a peer's, a host's
or a public run is not). A paid public run asks an owner's type only when the
owner opted the type in: `TaskType.publicRuns` (`task_types.public_runs`).
The house's types are as before.

### The owner's door

`OwnerTasksCapability` (`TasksService.owner`), behind the `owner/*` steps
(`src/steps/lib/owner/`). It rides the worker steps' own bag on an app door
(`OWNER_TASKS`, createStrut's `workerServicesOf`), never the shared one, and
each step runs only as an app page's own call, for the page's viewer. Every
call checks the viewer is a member of the owner it names.

- **Type saves** (`owner/save-type`): the name is forced under `<owner>/`,
  the owner forced to it. `owner`, `starter`, `standing`, `round`,
  `onGroupSubmit` and `check` are refused (a type's workflows and a check's
  model calls are the server's to pay); `app` must be one of the shared
  worker apps (`TasksDeps.workerApps`: Tasks and the apps the house's types
  are drawn by); graders and comparators are `equal`. A new paid type is
  invite-only, since a paid open type needs tests an admin makes; once a type
  exists, its pay and `open` are changed by an admin, on `task/set-type`'s
  card, and so is asking more workers when answers disagree (a higher
  `copies.max`, or `onDisagree: "more"` where it was not): a task sets aside
  pay for the most answers its type could ask when it was made, and an
  answer past that would be the house's to pay. A save keeps what an admin
  set (`standing`, `round`, `onGroupSubmit`, `check`), since the type is
  saved whole and the door sends none of it.
- **Reads** (`owner/types`, `owner/tasks`, `owner/task`, `owner/file`,
  `owner/report`, `owner/account`, `owner/mine`): the owner's types, tasks,
  answers, files, numbers and money alone. Test instances are never shown.
  Workers are pseudonyms: `w-` and an HMAC of the owner and the actor under a
  salt the task store makes once (`task_meta`), so they are stable, differ
  from owner to owner, and say nothing of the actor. Who reviewed an answer
  or took an earning back (staff actors) is left out.
- **Workers and grants** (`owner/workers`, `owner/grant`, `owner/revoke`):
  the server's active workers as pseudonyms with their level; grants and
  revokes on the owner's own types alone, recorded as by the member.
- **Money** (`owner/account`, `owner/deposit`, `owner/deposit-read`): the
  account, its entries, and a Lightning invoice that credits it.
- **Not on the door**: suspending and banning workers, payouts, the house's
  types, other owners. Worker grants stay global, and so do payouts from the
  house wallet.

## What strut-workers does next

- Move its Customers onto owners: open an account per customer
  (`staff/open-owner`, the customer's slug as the owner id), set each linked
  type's `owner` (from `customer_types`), and move each customer's
  `customer_deposits` in once as `staff/owner-credit` deposits (key: the
  row's id, so a rerun writes nothing). Then drop `customer_types` and
  `customer_deposits`.
- Read balances and statements from strut (`staff/owners`, `staff/owner`),
  not from `staff/numbers` sums; take Lightning deposits with
  `staff/owner-deposit`.
- Keep in the package what strut does not need: the customer's name,
  contacts, billing and requests.
- Add each customer's people as owner members (`staff/set-owner-member`; the
  customer's own admins then manage the rest with `owner/set-member`).
- Build the customer-facing app (a second app in the package) on the owner
  door: grant it `owner/*`; it reads `owner/mine` to pick the customer, and
  makes types with `owner/save-type` (named `<owner>/…`, drawn by Tasks).
- Its workflows that ask people run as the customer's members (a member's
  page launching them), or as an admin's; a type a paid public run should
  reach is saved with `publicRuns`.

## Known limits

- A task's pay is set aside at the type's pay when it is made; a rise after
  that is charged from what is free, and the house covers what is short.
- An answer restored after its hold was released is charged from what is
  free; the house covers what is short.
- `pick` lists show a task's `show` to every eligible worker, whoever owns
  the type.
- The house's cut (a fee on each charge or each deposit) is not decided.
- Model checks, graders and comparators stay billed to the grading principal
  (an actor, in dollars), not the owner's account (sats); the owner's door
  allows `equal` alone and no `check`, so an owner cannot make the server
  pay for model calls.
- The owner's door lists the server's whole active worker pool as
  pseudonyms, so a member can grant from it; inviting a new worker to an
  owner's type is still an admin's (`staff/invite`).
- A member does not give verdicts through the door; the run that asked does
  (`task/reply`'s `verdict`), or an admin.
