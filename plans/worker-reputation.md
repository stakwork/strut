# Worker reputation, Sybil resistance and automated QA for human tasks

> **Status (2026-12-01): proposed, nothing built.** Design only. Written
> against strut `main` @6421ed3e (group submission, #963, merged as
> 229626b2). Every claim about strut below was checked against that
> commit. §2 lists what the first draft got wrong and where. Companion to
> `human-steps.md`: it builds on its tests and standing (§7.1–§7.5),
> copies (§7.6), the check at submission (§5.6.7 c), earnings and holds
> (§8.1), invites (§5.8), the staff door (§9.3) and review (§9.6).
>
> **senza-lnd.** The comparisons with stakwork/senza-lnd (@5038d0c9f) are
> as the owner described them. The repository is private and can't be
> reached from where this was written, so each one is marked
> *(senza-lnd: unverified)*.
>
> **Keeping this plan current.** As in `human-steps.md`: each PR that
> builds an item updates its row in §12. Where the build differs from the
> plan, the section gets a **Built differently (#NNN):** note.

## Summary

Strut already has most of what senza-lnd used for quality control: tests
mixed into the queue, grading, standing, copies that must agree, a check
at submission, a verdict on each answer, pay on ok, and per-type holds.
Automating QA and resisting Sybil attacks (one person running many
accounts) needs **four generic primitives**, not a rebuild.

**The core rule:** *a new identity can earn very little before its work
is checked.* Then a hundred fake accounts gain nothing, and trust grows
only from evidence collected under one identity.

1. **A verdict log.** One append-only table that records every verdict:
   who or what decided, in which run, the outcome, and which earlier row
   it supersedes. It is written in the same transaction as the tables it
   explains.
2. **Check methods** each task type picks: tests, copies, the check at
   submission, a group auditor workflow, or staff. Each one writes to
   the log.
3. **A trust state per (identity, type)**, read from the log: *checking*
   (every unit is checked) or *sampling* (a fraction f is checked). It
   follows Dodge's CSP-1. One confirmed defect sends it back to checking.
   The exposure cap follows from it. The existing standing still
   revokes.
4. **A group verdict from the `onGroupSubmit` workflow**: ok or rejected
   on each item, notes on the group as a whole, Green/Yellow/Red, and
   `apply: false` for shadow mode.

The auditor is graded by the same machinery. `workflow:<name>@<version>`
is an actor in the log. Staff QA samples agree or disagree with it, so it
gets a standing like any worker's. Disputes are a log row plus a
staff-queue entry. Identity links are only recorded, starting with invite
lineage.

The Book Scanner pilot is the first user. Nothing in the four primitives
is about books.

---

## 1. What strut has today

Read from `src/tasks/`, `src/payments/` and `src/steps/lib/{task,staff}/`
at @6421ed3e.

| Idea | senza-lnd *(unverified)* | Strut today | Where |
| --- | --- | --- | --- |
| **Identity** | Account | A worker is the actor their sign-in resolves to. For a Sphinx key that isn't linked, that is `secp:<x-only key>`. A key that a person linked to themself through Peel resolves to that person (`people.ts`, `people-and-hosts.md` §2.1). Statuses are `new`, `active`, `suspended`, `banned` (§4.6). Withdrawals go to the Sphinx address the session carries, which strut keeps only when its pubkey is the key that signed in (§8.2). A staff invite is a Sphinx invite for one person, paid for in sats (the starting balance plus the mixer's price) (§5.8). An open type lets anyone signed in take its tasks (ruling 9). | `worker-store.ts`, `people.ts`, `payments/invites.ts` |
| **Tests mixed into the queue** | Control jobs | A sealed `tests` table holds the expected answers. A page can't tell an instance from a real task by its shape or its pay. A worker qualifies on K tests, then a test replaces a real task at `rate`, or at `newRate` for their first `newTasks` real answers. The defaults are K 10, rate 5%, newRate 25%, newTasks 50 (§7.8). Graders: `equal`, `grade/overlap`, `grade/judge`. `staff/test-from-task` turns a real task into a test, by hand. A test graded `fail` takes back its earning while it is held. | `task-tests.ts`, `tasks.ts` §7 |
| **Reputation** | SkillMap | **Standing** per worker and type: the newest `window` (20) graded tests since the grant, with answers rejected in review counted as fails. Once `minGraded` (10) are graded, falling below `threshold` (80%) revokes the grant. **This only exists on types with tests.** A rejection runs the standing check only when `kind.tests` is set. | `task-tests.ts` (`standingOf`, `revokeWhy`), `tasks.ts` `review` |
| **Agreement** | min_confirmations | **Copies:** up to `max` workers answer one task, and `agree` matching answers (by `equal` or a sealed comparator) settle it. Otherwise `onDisagree: more` asks one more worker, up to `max`. At `max`, or with `onDisagree: fail`, the task is `disputed`. Every copy keeps its earning, and `onAgreed` hears each decision. | `task-copies.ts`, §7.6 |
| **Check at submission** | none | `check: { step, config? }` is a sealed step (for example `grade/judge` with a rubric) run on each answer and its files before anything is written. A fail is `bad_answer` and the worker keeps the lease to send again. A check that can't run also refuses the answer, and that is logged once to the console. | `tasks.ts` `checked`, §5.6.7 c |
| **Review** | ReviewedJob | `reviews`: one `ok` or `rejected` verdict per answer, with a reason, by staff or by the run that asked (`task/reply`'s `verdict`, `by: workflow:<name>`). The worker sees the verdict and its reason, never who gave it. Inside the hold, a rejection takes back the earning and `ok` restores it. Past the hold a verdict is `final`. | `tasks.ts` `review`, §9.6 |
| **Pay** | JobRewarder | `payOn: "ok"` books an earning only when its ok comes. `holdHours` is per type, 0 by default (72 before 2026-11-19). Take-back works only inside the hold. In `ledger.db`, a `pay` row can change only by its take-back or by that take-back being undone, and is never deleted. `pay_restores` is append-only. Triggers enforce both. | `payments/ledger-sqlite.ts`, §8.1 |
| **Deliverables** | none | **Groups:** `tasks.group_key` (a book), named by the run's `task/reply`. `task_group_status` keeps one row per status change (`open`, `submitted`, `done`). The worker (`task/group-submit`) and any workflow (`task/group-status`) move a group between `open` and `submitted`, and only staff set `done`. A type's `onGroupSubmit: { workflow }` starts that workflow, detached, on every move into `submitted`. | `task-store-sqlite.ts`, `docs/tasks.md`, #963 |
| **Exposure caps** | none | `limits: { budgetSats?, perWorkerDay? }`, checked in `next`. | `task-store.ts` `LimitRule` |
| **Levels** | none | XP is lifetime earnings in sats. It is shown, and never gates work. | `levels.ts` |

The "optional pay hold" an earlier plan proposed already exists:
`holdHours` per type, off by default.

## 2. Checked against main: corrections to the draft

Each row below is something the draft said that the code on @6421ed3e
contradicts or narrows. The rest of the plan uses the corrected version.

| # | The draft said | The code says | Where |
| --- | --- | --- | --- |
| 1 | `pay` and `pay_restores` are append-only, enforced by triggers. | `pay_restores` is append-only. A `pay` row can't be deleted, but its `taken_back*` columns change: once on a take-back, and once back when that take-back is undone (trigger `pay_take_back_or_restore`). Both tables are in **`ledger.db`**, not the task store's `tasks.db`. | `src/payments/ledger-sqlite.ts` |
| 2 | Changing a review overwrites the old verdict (an upsert on (task, worker)). | It is an upsert, but only **until the hold ends**. After that a second verdict is refused as `final`. With `holdHours: 0`, an answer's verdict becomes final the moment its earning is booked. On a `payOn: ok` type, a rejection books nothing, so it stays changeable, while an `ok` books the earning and is final at once. | `tasks.ts` `review`, `holdEnd` |
| 3 | Standing is per worker and type, from tests plus review rejections. | Only on types **with tests**. A type without tests, such as `book-scan-page`, has no standing at all, and a rejection there counts for nothing. | `tasks.ts` `review` (`if (… kind?.tests) standingCheck`) |
| 4 | A worker is only a public key. Nothing links accounts belonging to one person. | The actor is `secp:<x-only key>` for an unlinked key. A person can link Sphinx keys to themself (`people.db`), and then those keys resolve to that person. Strut also has part of the invite lineage: the invites list reports who made each invite (`by`) and who redeemed it (`takenBy`, only when Tasks granted work by it). That is self-declared and partial, but it is a seed. | `people.ts`, `payments/invites.ts` |
| 5 | Only the run that created a task can review it, so the `onGroupSubmit` workflow can't act on the group. | True for verdicts: `task/reply` refuses a task its own run didn't ask. But **any** workflow can already move any group of the type between `open` and `submitted` (`task/group-status`). So the hook can already send a book back. What it can't do is give per-item verdicts or set `done`, which is staff-only. | `tasks.ts` `reply`, `groupStatus` |
| 6 | `staff/review-group` gives the group a verdict. | It reviews only answers that have **no verdict yet**, and a verdict already given stays. It is admin-only through the staff door (§9.3: a first-party page shown to an admin, never a workflow or an agent's tool). | `tasks.ts` `reviewGroup`, `staff/_door.ts` |
| 7 | `task_group_status` is an append-only status history. | Rows are added and never changed by the code, except that `launched_at` is stamped once the hook has launched. No trigger enforces this, unlike the ledger. | `task-store-sqlite.ts` |
| 8 | Copies are settled by agree, more and max, otherwise disputed. | Also `onDisagree: fail` (disputed at once). The comparator is `equal` or a sealed step. Every copy keeps its earning, and nothing is taken back on disagreement. | `task-copies.ts`, `tasks.ts` |
| 9 | Test instances get no run reply, so tests can be spotted. | Confirmed, and wider: `task/reply` refuses a test (`unknown_task`), and `review` refuses one ("graded, not reviewed"). So on a type whose runs reply, or give verdicts, a test is the answer that never gets one. | `tasks.ts` `reply`, `review` |
| 10 | Answers refused by `check` leave no record. | Confirmed. A fail is thrown as `bad_answer` before anything is written. Only a check that *can't run* leaves a trace, as one console line per type. | `tasks.ts` `checked` |

## 3. The five gaps

1. **New identities are cheap.** On an open type, a new key is a new
   worker. The only thing standing in the way is K qualifying tests, and
   only on types that have them. Nothing ties a new account to an old
   one, except the partial invite lineage and self-declared links (§2
   row 4).
2. **Evidence is lost or scattered.** A changed verdict overwrites the
   old one while the hold lasts (§2 row 2). Refusals by `check` leave no
   record, so probing the check is invisible. No verdict records which
   grader, check or workflow *version* produced it. Grades, reviews,
   copies decisions and group statuses each live in their own column.
3. **The group's auditor can't give a verdict.** The `onGroupSubmit` run
   didn't ask for the pages, so it can't mark them, and only staff set
   `done`. `staff/review-group` is a person's act (§2 rows 5 and 6).
4. **No disputes.** A worker can't contest a verdict. A copies task's
   `disputed` status means its workers disagreed, which is something
   else.
5. **Standing can only revoke**, and only on types with tests. It can't
   change how much of a worker's work is checked, or how much they can
   earn before a check.

---

## 4. Design

Every source of quality evidence appends to one log. A trust state is
computed from the log. Check methods read the trust state to decide what
gets checked, and pay follows the verdicts (`payOn: ok`).

```mermaid
flowchart LR
  subgraph Methods["Check methods (per type)"]
    T["tests + grading<br/>(§7.1–7.4)"]
    C["copies<br/>(§7.6)"]
    K["check at submission<br/>(§5.6.7 c)"]
    G["group auditor workflow<br/>(onGroupSubmit)"]
    S["staff review / QA sample<br/>(§9.6)"]
    D["worker dispute"]
  end
  subgraph Store["tasks.db, one transaction each"]
    TB["existing tables<br/>reviews · tasks.grade · leases.agrees<br/>task_group_status"]
    V[("verdicts<br/>append-only log")]
  end
  T & C & K & G & S & D --> TB
  T & C & K & G & S & D --> V
  V --> TR["trust state<br/>per (identity, type)<br/>checking | sampling(f)"]
  V --> ST["standing<br/>(revoke, existing)"]
  V --> AU["auditor's standing<br/>workflow:name@version"]
  TR -->|what to check,<br/>exposure cap| Methods
  AU -->|gate: may it decide alone?| G
  V -.->|lease id| P[("ledger.db<br/>pay · pay_restores")]
  TB -->|ok books earning<br/>payOn: ok| P
```

### 4.1 The four primitives, and where each comes from

| Primitive | Replaces in senza-lnd *(unverified)* | Builds on in strut |
| --- | --- | --- |
| **1. Verdict log** | ReviewedJob's history, the SkillMap counters, `books_audited / passed / failed` | `reviews` (§9.6), `tasks.grade` (§7.4), `leases.agrees` (§7.6), `task_group_status` (#963), the ledger's append-only pattern (§8.1) |
| **2. Check methods** | Control jobs, `min_confirmations`, the reviewer queue | `tests`, `copies`, `check`, `onGroupSubmit`, staff review: all already on the type |
| **3. Trust state** | SkillMap (thresholds per skill), JobRewarder's gating | Standing (`standingOf`, `revokeWhy`), `newRate`/`newTasks` (an existing ramp), `limits`, `payOn: ok` |
| **4. Group verdict** | The reviewer's per-job approve/reject, auto-approval | `task/reply`'s `verdict`, `reviewGroup`, `task/group-status`, `onGroupSubmit`'s run id `gs-<row>-<at>` |

### 4.2 Primitive 1: the verdict log

One table in `tasks.db`, beside `reviews`:

```
verdicts (
  id          integer primary key,      -- order of writing
  at          integer not null,
  subject     text not null,            -- whose work is judged: a worker's actor, or workflow:<name>@<version>
  type        text not null,
  task        text, lease text,         -- one answer; both null for a note about a whole group
  group_key   text,
  source      text not null,            -- test | review | check | copies | group | qa | dispute | link
  by          text not null,            -- staff actor | workflow:<name>@<version> | <grader step>@<version> | grading | the worker (dispute)
  run_id      text,                     -- the run that decided, when one did
  outcome     text not null,            -- ok | rejected | pass | fail | error | refused | agreed | disagreed | disputed | resolved
  why         text,
  data        text,                     -- small JSON: green|yellow|red, shadow, attempt, sample draw, …
  supersedes  integer references verdicts(id)
) strict;
-- triggers: no update, no delete (the ledger's pattern)
```

Rules:

- **Written in the same transaction as the table it explains.** `review`
  writes its `reviews` upsert and its `verdicts` row together. The same
  goes for `grade` and its test grade, and for copies' `decide` and the
  decision. The check's refusal is a new write: one `check / refused`
  row, written before `bad_answer` is thrown. `reviews` stays the
  *current* verdict that pay and standing read, and `verdicts` keeps
  every verdict that led to it. They can't drift, because neither is
  written without the other.
- **Pay is not in the same transaction.** It lives in `ledger.db` (§2
  row 1). A verdict row names the `lease`, which is the ledger's key, so
  "what did this verdict do to pay" is a join, never a copy.
- **The run is the decision record.** A verdict by a workflow carries
  its `run_id`. "Why was this paid?" is answered by reading that run
  (`meta/get-run`). There is no separate decisions table.
- **Versions are in `by`.** A grader, a check or an auditor is named
  with its version (`grade/judge@v3`, `workflow:book-audit@v7`), so
  every verdict can be traced to the instrument that gave it.
- **Existing tables don't change.** Nothing that reads `reviews`,
  `grade` or `agrees` today has to move. The log is the history beside
  them.
- **Backfill:** one row per existing review, grade and copies decision,
  with `by` as recorded and no version, marked `data.backfill`.

### 4.3 Primitive 2: check methods

A type picks any of these. All of them exist today except the group
verdict (§4.5), and each now also writes to the log.

| Method | What it catches | Writes |
| --- | --- | --- |
| **Tests** (§7.1–§7.5) | A worker who can't or won't do the task, on tasks with a known answer | `test` pass/fail/error, `by` the grader@version |
| **Copies** (§7.6) | One worker's error, when the answer is cheap to repeat | `copies` agreed/disagreed for each copy |
| **Check at submission** (§5.6.7 c) | A bad answer before it earns. The worker retakes it. | `check` refused (new). A pass writes nothing, because the answer's later verdict is the evidence. |
| **Group auditor workflow** | Defects that only show across a whole deliverable (a missing page) | `group` per item and per group (§4.5) |
| **Staff** (§9.6) | Anything, at a person's cost. The ground truth for everything else. | `review` (staff), or `qa` when it was a sample draw |

### 4.4 Primitive 3: the trust state

One state per (identity, type), computed from the log by a pure function
(like `standingOf`). It follows **Dodge's continuous sampling plan
CSP-1**:

- A new (identity, type) starts in **checking**: every unit is checked
  by a method the type names as *independent* (staff, or an auditor
  whose own standing holds, §4.7).
- After **i** clean checked units in a row it moves to **sampling**,
  where each unit is checked with probability **f**.
- **One confirmed defect** sends it back to checking, and the count
  starts again.

A *unit* is a group on grouped types and an answer otherwise. A
*confirmed defect* is a rejection by staff or by the type's independent
method that hasn't been overturned. A Yellow that the worker fixes before
the group is done isn't a defect: fixing it is the point. **Losing a
dispute is not a defect.** Only the original verdict counts, so workers
lose nothing by disputing and the dispute rate stays an honest measure of
the auditor.

```mermaid
stateDiagram-v2
  [*] --> checking: first unit of the type<br/>(new identity, or new to the type)
  checking --> checking: clean unit (run < i)
  checking --> sampling: i-th clean unit in a row
  checking --> checking: confirmed defect (run = 0)
  sampling --> sampling: unit not drawn (prob 1 − f)<br/>or drawn and clean
  sampling --> checking: confirmed defect<br/>(drawn sample, staff, or a later find)
  checking --> revoked: standing under threshold<br/>(existing §7.5)
  sampling --> revoked: standing under threshold
  revoked --> checking: staff grant again
```

The rest of the levers follow from the one state:

- **Sample rate:** 100% in checking and f in sampling. There is no flat
  QA rate.
- **Exposure cap:** in checking, a worker holds **at most one unchecked
  group** of the type. `next` serves no new task of a grouped type while
  one of the worker's groups is submitted with no group verdict. On
  ungrouped types, `payOn: ok` already means nothing is earned before
  its check. `limits.perWorkerDay` and `budgetSats` stay as they are.
- **Pay before review** is dropped. Types that use this plan set
  `payOn: ok` and leave holds off. Every earning waits for its verdict,
  and once given, the verdict is final (§2 row 2).
- **Revoking access** stays with standing (§7.5), which is now computed
  over the log so it works on types without tests too (gap 5, §2 row 3).

The type carries it as `trust: { clearAfter: i, sample: f }`. Defaults:
i = 10 and f = 0.1 for ungrouped types, i = 5 groups and f = 0.2 for
grouped ones. The trust state is shown in Workers (§12 item 2) before it
changes anything.

**Identity, not account.** The state is kept per actor. An identity
cluster (§4.8) reads the strictest state of its members, once clustering
is turned on.

**Later, if ever.** A Beta-reputation score with a lower confidence
bound (Jøsang & Ismail), decay, and per-source weights would give a
smoother ramp than CSP-1. It isn't needed while volumes are small. A
book type sees a few units a week, where CSP-1's counts are easy to
explain and audit. Revisit it only if the two states prove too coarse.

### 4.5 Primitive 4: the group verdict from the hook workflow

A new workflow step, `task/group-verdict`, allowed **only in the run
that `onGroupSubmit` launched for that submission, and only on that
group**. The store checks this from the run's control (as `task/reply`
does), against the `task_group_status` row whose launch made the run (run
id `gs-<row>-<at>`). It is never an agent's tool. The run must still be
the group's newest submission.

```
task/group-verdict {
  type, group,
  outcome: green | yellow | red,
  items?:  [{ task, verdict: ok | rejected, why? }],   // per answer; unnamed answers take the outcome's default
  notes?:  [{ label, why?, data? }],                     // about the group as a whole: "page 47 missing"
  apply?:  true | false                                  // false: shadow, log only
}
```

| Outcome | Per-item verdicts | Group | Worker sees |
| --- | --- | --- | --- |
| **Green** | `ok` on every unreviewed answer (the earnings are booked on `payOn: ok`) | `done`, by `workflow:<name>`: the one move to `done` a workflow may make | the group done, and each page ok |
| **Yellow** | `rejected` with why on the named items. The rest stay unreviewed. | back to `open`, with the notes | the rejected items and the notes, as fix cards in their app |
| **Red** | none | stays `submitted`, and a staff-queue entry is made | "being checked" |

- The verdicts are `review`s by `workflow:<name>@<version>`, so pay,
  standing and the worker's history all read them as they read staff's.
  A staff member can still change a rejection. An `ok` is final once
  booked with no hold.
- **Max 2 Yellows, then Red.** The attempt number is the count of this
  group's earlier `group` rows. On a third failure the step answers Red.
- **Group-level notes** are `verdicts` rows with no task. The worker
  reads them through `task/history`'s groups (the same field as the
  status `why` today).
- **In checking (§4.4),** a Green from the auditor doesn't set `done`.
  It records the verdict and adds a staff QA entry, and staff's review
  makes the group done. In sampling, Green is final, and a draw of f adds
  a QA entry after it.
- **Shadow (`apply: false`)** writes the log rows (`data.shadow: true`)
  and nothing else: no review, no status change, no pay. Staff keep
  reviewing by hand, and their verdicts are what the shadow verdicts are
  graded against (§4.7).

```mermaid
stateDiagram-v2
  [*] --> open: first answer named in the group
  open --> submitted: worker Finish (task/group-submit)
  submitted --> auditing: onGroupSubmit launches the auditor
  state auditing {
    [*] --> decide
    decide --> green
    decide --> yellow: fixable defects, attempt ≤ 2
    decide --> red: systemic, suspicious, or 3rd failure
  }
  auditing --> shadow_log: apply false (log only)
  shadow_log --> submitted: staff review by hand
  green --> done: sampling: items ok, group done<br/>(f drawn for staff QA after)
  green --> staff_qa: checking: verdict logged,<br/>staff confirm
  staff_qa --> done: QA ok
  staff_qa --> open: QA finds defect<br/>(confirmed defect: trust → checking)
  yellow --> open: rejected items + notes<br/>(fix cards)
  red --> staff_queue
  staff_queue --> done: staff approve
  staff_queue --> open: staff send back
  open --> submitted: worker resubmits (attempt + 1)
  open --> dispute: worker disputes a verdict or note
  done --> dispute: worker disputes a rejected item
  dispute --> staff_queue
  staff_queue --> open: dispute upheld for the worker<br/>(superseding review)
  done --> [*]
```

### 4.6 Disputes

A dispute is **a log row plus a staff-queue entry**. There is no new
state machine.

- `task/dispute { type, task | group, why }` is a worker step (`worker:
  true`, the worker's own answers and groups only). It writes `source:
  dispute, outcome: disputed, by: <worker>`, `supersedes` pointing at
  the row disputed.
- The staff queue in Workers lists disputes with no later row that
  supersedes them. Each one shows the original verdict, the instrument
  that gave it, its run, and the worker's note side by side.
- Staff resolve a dispute with a **superseding review** (the existing
  `review`, which writes its own log row) and a `resolved` row. Within
  what `review` allows (§2 row 2), a rejection overturned to `ok` books
  the earning on `payOn: ok`.
- A lost dispute changes nothing for the worker (§4.4). A dispute the
  worker wins is a *failure of the instrument* that gave the verdict
  (§4.7). Repeated frivolous disputes are a staff matter (status, note),
  not a score.

### 4.7 Grading the auditor with the same machinery

`workflow:<name>@<version>`, and any `grader@version`, is a **subject**
in the log like a worker. Each staff QA review of a unit the auditor
decided writes a row about the auditor: `pass` if staff agree, `fail` if
they don't. The same goes for each dispute won against it. That gives it
a standing and a trust state by the same functions.

- **Gate before an auditor decides alone**, checked over its shadow and
  QA rows. Defaults for books:
  - ≥ 30 units checked by staff with **0 false accepts** (a Green that
    staff rejected);
  - **≥ 99% recall** on the known-bad set;
  - **< 10%** of clean units sent to Yellow or Red, counting disputes
    the worker won.
- **A new version starts over.** A new `@version` is a new subject, back
  in shadow until it passes the gate. A version that falls under the
  gate later goes back to staff-confirmed (checking) automatically.
- **A daily known-bad set.** An automation (`automations.md`) runs the
  auditor every day on a fixed set of known-bad units: confirmed
  defects, plus defects injected into copies of clean units (a dropped,
  duplicated, cropped or swapped page). It writes `qa` rows about the
  auditor and alerts when recall drops.
- **Automatic tests from agreed copies.** When copies agree (`onAgreed`)
  on a type with tests, the agreed answer becomes a test *candidate* (not
  ready), for staff to accept in Workers. This is senza-lnd's
  `auto_control_job` *(unverified)*. Its workers are never served it, as
  `fromTask` rules already.

### 4.8 Identity links: record only

`identity_links (actor, signal, value_hash, first_seen)`, append-only.

- **First signal: invite lineage.** When a grant comes from an invite,
  record (invitee, `invite`, hash of the inviter) at grant time. Today
  this is only reported as `takenBy` on the invites list (§2 row 4).
- **Later signals, each only once there is a case for it:** a Peel
  device or attestation ID (open question 1), and image-hash overlap
  reported by an auditor (`source: link` rows).
- **Clustering waits for a real case.** When it comes, accounts that
  share a signal by exact match form one cluster, and the trust state
  and `limits` read per cluster.
- **The main Sybil defence is not linking.** It is §4.4's rule that new
  work is checked before it earns. An open type with tests puts K
  qualifying tests in front of every new key. A high-value type is
  invite-only (each invite costs sats and goes to one person), with
  `payOn: ok`, checking for every new identity, and `perWorkerDay`.

### 4.9 Test leakage

A test instance never gets a run reply or a verdict (§2 row 9), so on a
type whose runs reply, a worker can spot one. **Default: fake the
reply.** `test-from-task` copies the source task's reply onto the test.
The instance serves it once answered, and on a type whose runs give
verdicts, its grade is shown as that verdict (pass as `ok`, fail as
`rejected` with the run's usual why). The alternative is to accept the
leak on such types.

---

## 5. Three example task types

| | Bounding boxes | Nutrition-label photo | Book scan |
| --- | --- | --- | --- |
| **Access** | open, K = 5 | open with small K, or invite-only | invite-only in the pilot |
| **Check methods** | tests graded by `grade/overlap`. `copies: { max: 2 }` | `check` with a `grade/judge` rubric. The same barcode shot by other workers (copies by key). A random staff sample. | per-page `check`. The group auditor workflow. Staff. No copies. |
| **Trust state** | i = 10, f = 0.1 | i = 10, f = 0.1 | i = 5 books, f = 0.2. In checking, at most 1 unchecked book. |
| **Limits** | `perWorkerDay` | `perWorkerDay`, plus an image-reuse index in the workflow | `perWorkerDay`, `payOn: ok` |
| **Uses** | 1, 2, 3 | 1, 2, 3, identity links (image overlap) | 1, 2, 3, 4, disputes, identity links |

**Book-specific known answers stay in the book auditor**, not the
platform:

- **Same edition scanned before.** An approved scan of the same ISBN is
  the answer key for page count and page text. Store approved scans by
  ISBN from the pilot on.
- **Random-page challenge.** Ask the worker to re-shoot page N within a
  set time. Ask only on a sample: workers in checking, Red books, and
  suspicious hashes.

## 6. Gaming, and what answers it

| Attack | Answer |
| --- | --- |
| Many fresh accounts | Each starts in checking: nothing is earned before a check, and at most one unchecked group at a time. Invites cost sats. Qualifying tests on open types. |
| Good work while checked, bad when not | Sampling is random and invisible. One confirmed defect returns the worker to checking. |
| Probe the check at submission | Refusals are now logged (`check / refused`), per worker. |
| Spot tests | A faked reply on test instances (§4.9). |
| Dispute everything | Disputes cost nothing in trust, but staff see each worker's record. A worker's lost disputes are a staff matter. |
| Learn the auditor's blind spots | A daily known-bad set, and staff QA rows grading the auditor itself. |
| Reuse images across accounts | The auditor's image index. Overlap is recorded as an identity signal. |

## 7. Build order

1. **strut: the log and the group verdict.** The `verdicts` table with
   its triggers and backfill. `review`, `grade`, copies' `decide` and the
   check's refusal write to it in their own transactions, so review
   history is kept and refusals are logged. `task/group-verdict` with
   `apply: false`. `task/dispute` and the staff queue entries. Invite
   lineage recorded at grant time.
2. **strut: the trust state from the log**, shown in Workers per worker
   and type, alongside standing computed over the log. **No outcome
   changes** (no exposure cap, no sample draws yet).
3. **Books in shadow.** The auditor as `book-scan-page`'s `onGroupSubmit`
   workflow with `apply: false`, the daily known-bad set, and tighter
   capture. Staff keep reviewing, and their reviews grade the auditor.
4. **Books live once the auditor passes its gate (§4.7).** New workers
   are fully checked, and trusted workers are sampled.
5. **Other types.** The trust state sets sampling and the exposure cap.
   Automatic test candidates from agreed copies.

Steps 1 and 2 are code changes in stakwork/strut. Steps 3 and 4 are
workflows and the Book Scanner app on the server that runs the pilot.

## 8. Open questions

1. **Which identity signals can Peel provide?** (a device or attestation
   ID, and under what privacy terms). *Default: invite lineage only
   until Peel says.*
2. **Take back a disagreeing copy's earning?** Today every copy keeps
   its earning. *Default: keep that, and record the disagreement in the
   log, where it counts toward trust.*

## 9. Decided

- **The spot-check rate is per worker, set by the CSP-1 ramp**, not a
  flat 10%.
- **Books stay invite-only in the pilot.**
- **At most 2 Yellow resubmits, then Red.**
- **There is no 300-book go-live gate.** There have been about 43 books
  ever, a few a week, so 300 would take a year or more. The gate is on
  the auditor alone (§4.7), and per-worker safety comes from the ramp.
- **One trust state** replaces separate reputation, sample rate,
  exposure cap and pay-before-review levers.
- **Disputes don't lower a worker's score.**
- **Test leakage: fake the reply** (§4.9).

## 10. Rejected

- **A separate decisions table.** The run is the record (§4.2).
- **Beta/LCB scoring now.** Deferred to "later, if ever" (§4.4).
- **Rewriting `reviews` as the log.** Pay and standing read the current
  verdict. The log is kept beside it, so nothing that reads `reviews`
  moves.
- **Pay holds for new workers.** `payOn: ok` with checking makes them
  unnecessary.

## 11. References

Cited from memory and not re-checked.

- J. R. Douceur, *The Sybil Attack*, IPTPS 2002.
- E. Friedman, P. Resnick, *The Social Cost of Cheap Pseudonyms*, J.
  Economics & Management Strategy, 2001.
- A. Jøsang, R. Ismail, *The Beta Reputation System*, Bled eConference,
  2002.
- H. F. Dodge, *A Sampling Inspection Plan for Continuous Production*
  (CSP-1), Annals of Mathematical Statistics, 1943.
- J. A. Hanley, A. Lippman-Hand, *If Nothing Goes Wrong, Is Everything
  All Right?* (the rule of three), JAMA, 1983.
- P. G. Ipeirotis, F. Provost, J. Wang, *Quality Management on Amazon
  Mechanical Turk*, HCOMP 2010.
- D. Conway, *Preserving Imperfection*, 2013.
- H. Yu et al., *SybilGuard*, SIGCOMM 2006.
- Q. Cao et al., *SybilRank* (Aiding the Detection of Fake Accounts in
  Large Scale Social Online Services), NSDI 2012.

## 12. Work items

| # | Item | Repository | State |
| --- | --- | --- | --- |
| 1 | Verdict log, check refusals logged, `task/group-verdict` (with shadow), `task/dispute`, invite lineage | stakwork/strut | proposed |
| 2 | Trust state and standing over the log, shown in Workers | stakwork/strut | proposed |
| 3 | Books in shadow: the auditor, the known-bad set, tighter capture | the pilot's server | proposed |
| 4 | Books live behind the auditor gate | the pilot's server | proposed |
| 5 | Other types: sampling and caps from trust, automatic test candidates | stakwork/strut and each type's server | proposed |
