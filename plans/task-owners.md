# Task owners: who pays for a task type, and who may use it

> **2026-12-14: strut keeps no task store of its own now** (plans/retire-task-store.md).
> The store this plan built, its `task/*`, `grade/*` and `staff/*` steps and the
> `strut/tasks` app are gone; the package that answers the `human` step keeps
> the work. What stays in strut is in docs/tasks.md. The rest is a record.

Status: part 1 (the money) built, stakwork/strut#1069. Part 2 (access)
built as customers below; it replaces stakwork/strut#1072's design (a people
list per owner with its own roles, and an owner's door for app pages), ruled
2026-12-05: a customer IS a member. Part 3 (a package's customers) built:
the pay door charges a customer's account, a customer adds sats themselves,
and a customer invites people through a package's invite door.

## The decision

A package that runs work for several customers (stakwork/strut-workers'
Customers) needs strut to enforce two things it cannot enforce itself:

- **Money.** A customer deposits sats, and its tasks are paid from them. A
  customer whose balance is spent gets no more tasks made. Until now the
  package kept customers in its own SQLite, deposits were typed in by hand,
  and nothing stopped a customer's tasks from being made and paid while its
  balance in the package read negative.
- **Access.** A customer makes and edits its own task types and reads its own
  types and spend, and nobody else's.

In Stadeum's words (ruled 2026-12-05): a **customer** is a **member** mapped
to a budget and a set of task types. **Workers** are visitors: any of them
does any type they are granted, or one open to anyone. Payouts come from the
customer's budget. Customers never see each other's task types. There is no
customer → worker mapping.

In strut, the customer's id is the member's own id, and it is what a task
type names as its **owner** (`TaskType.owner`), with an **account** in
strut's ledger. Null on a type is the **house**: the admins' types, paid from
the wallet, exactly as before. A box with no customers behaves as it always
did. An admin makes a type for any customer or for none; a customer makes
types for themselves alone.

What a customer is besides — its name, contacts, billing, requests — stays
the package's (stakwork/strut-workers' Customers), keyed by the member's id.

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

1. **A customer is a member with an account.** An admin opens the account
   under the member's own id (`staff/open-owner`); owner ids take up to 128
   characters, since Stadeum's are `<email name>-<cuid>`.
2. **Whose runs make whose tasks** (`ensure`): a customer's type is asked by
   that customer's own runs (the run's principal) or an admin's run; a
   customer's runs ask only their own types, never the house's or another
   customer's. A member who is no customer asks the house's types as before.
   A paid public run pays its own way, as in part 1.
3. **What a customer sees**: the task types door is bound to the run's
   person (`forPrincipal`), so a customer's `task/types` and `task/report`
   read their own types alone, and `task/account` their own account. Everyone
   else sees every type, as before.
4. **A customer makes their own types through Jamie**: `task/set-own-type`,
   a card the customer accepts. The type is theirs, its name one nobody else
   has; what an admin alone sets (owner, starter, a standing, round or group
   workflow, a check, a step grader) is not theirs to set; pay and copies
   change only while none of its tasks are out.

Not built, on purpose: a people list per customer, customer admins, a
separate door for app pages, worker pseudonyms, customers granting workers.
Workers and their grants stay the admins'.

## Part 3: a package's customers

A package that keeps its own task store (stakwork/stakwork: skills, tasks,
leases, invites in its private graph) has customers too, on the same
accounts: a customer is still a member whose account an admin opened, under
their member id. The package keeps everything else a customer has (the
record, which skills they pay for, requests, invites' meaning); the money
stays in strut's ledger. Three existing doors widen; nothing new is added.

1. **The pay door charges a customer's account** (`ctx.services.pay`,
   `requires.pay`, src/payments/package-pay.ts):
   - `account(owner)` → `{ owner, paidMsat, spentMsat, heldMsat, freeMsat }`
     or null; `accounts(owners)` → the same by owner, those with none left
     out.
   - `hold({ owner, ref, msat, label? })` → `{ held, existing }`: sets a
     turn's pay aside from what is free (`ledger.accountHold`, the ref as its
     task). `insufficient_funds:` when short, `unknown_owner:` with no
     account; the same ref again holds once.
   - `release({ ref })` → `{ releasedMsat }`: what the ref set aside and was
     not charged goes back (`ledger.accountRelease`).
   - `book({ …, payer })`: the earning and the charge are one ledger
     transaction (`ledger.pay({ owner })`), the hold under the same ref
     first, then what is free; what neither covers is the house's. The
     answer adds `chargedMsat` and `shortMsat`.
   - `adjust({ …, payer })`: charged from what is free in the same
     transaction, or refused (`insufficient_funds:`), as the task store's
     adjustments are; the answer adds `chargedMsat` (and `shortMsat`, 0).
   - Refs and labels are namespaced by package as the door's rows are
     (`<package>:<ref>`), so a package reaches its own holds alone, and the
     task store's sweep never releases them (they are no task of its store).
   The install card says so: "Pays people: … paid from this server's wallet
   or a customer's account".
2. **A customer adds sats themselves**: `task/deposit { sats }` →
   `{ paymentHash, invoice, sats, expires }` and `task/deposit-read
   { paymentHash }` → `{ status: pending | paid | expired, sats }`. They are
   `staff/owner-deposit(-read)` bound to the run's person through the task
   types door (`forPrincipal`, as `task/account`): the invoice credits the
   caller's own account, another's deposit reads as `not_found:`, and anyone
   who is no customer is refused (`not_a_customer:`).
3. **A customer's own invites** (`ctx.services.invites`, `requires.invites`,
   src/payments/package-invites.ts): `create`, `list` and `cancel` answer a
   customer calling from one of the package's own pages (never an agent's
   tool) as they answer an admin, for the invites they made alone (the
   invite's note keeps them as its `owner`). A Peel invite's starting sats
   (the payout settings' default, at most `INVITE_SATS_MAX`) are taken from
   their account before the wallet pays (a − adjustment keyed
   `invite:<short>`; `insufficient_funds:` when short) and `create` answers
   `chargedSats`. They go back (a + adjustment, keyed `…:back`) once the
   wallet has them again: the daemon cancelled the invite (the customer's
   cancel, staff's, or `spent` when its person had Peel already) or never
   paid for it (`failed`), found by a cancel, a `spent` or a listing; or the
   wallet made no invite at all.

What the package keeps in its own terms: a customer's balance is the account
under their member id — deposited `paidMsat`, spent `spentMsat`, in progress
`heldMsat`, available `freeMsat` — and a turn's hold and its earning share
one ref, the turn's name.

## What strut-workers does next

- Move its Customers onto owners: open an account per customer
  (`staff/open-owner`, the customer's member id as the owner id), set each linked
  type's `owner` (from `customer_types`), and move each customer's
  `customer_deposits` in once as `staff/owner-credit` deposits (key: the
  row's id, so a rerun writes nothing). Then drop `customer_types` and
  `customer_deposits`.
- Read balances and statements from strut (`staff/owners`, `staff/owner`),
  not from `staff/numbers` sums; take Lightning deposits with
  `staff/owner-deposit`.
- Keep in the package what strut does not need: the customer's name,
  contacts, billing and requests.
- A customer works through Jamie: their task types, their spend
  (`task/report`) and their balance (`task/account`).

## Known limits

- A task's pay is set aside at the type's pay when it is made; a rise after
  that is charged from what is free, and the house covers what is short.
- An answer restored after its hold was released is charged from what is
  free; the house covers what is short.
- `pick` lists show a task's `show` to every eligible worker, whoever owns
  the type.
- The house's cut (a fee on each charge or each deposit) is not decided.
- Only task types and accounts are a customer's alone. A member's other
  tools still reach box-wide: runs (`meta/list-runs`, `meta/get-run`,
  `meta/search-runs`), workflows and apps by any name (`meta/publish-workflow`,
  `app/publish`), and Concept pages. Not decided.
- An admin's run is any run nothing marks as a person's: a launch with the
  key, the console, an automation. A customer who could make such a run
  (an automation a host lets a member create) would ask any customer's
  types.
- A customer's invite whose sats come back is credited by a + adjustment,
  so it reads as paid in (`paidMsat`), beside the − adjustment that took it
  as spent; the balance is right, the two totals both carry it.
- No house fee on deposits or charges, no per-skill budget on a package's
  holds, and no customer withdrawing unspent sats (staff refund by hand).
