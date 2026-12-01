# Worker reputation: the foundations

> **Status (2026-12-01): proposed, nothing built.** Checked against strut
> `main` @6421ed3e. Builds on `human-steps.md`: tests and standing
> (§7.1–§7.5), copies (§7.6), the check at submission (§5.6.7 c), pay and
> holds (§8.1), invites (§5.8) and review (§9.6). Generic: nothing here is
> about one kind of task.

## The problem

Workers are paid per task. Some will cheat, and one person can run many
accounts (a Sybil attack). Staff can't check everything, so most checking
has to be automatic, and we need to know when an automatic check can be
trusted.

## Principles

1. **Pay only for accepted work.** An answer earns when it gets an `ok`,
   never before (`payOn: "ok"`).
2. **A new identity can't earn anything unchecked.** Then a hundred fake
   accounts gain nothing. This is the Sybil defence. Linking accounts
   comes second.
3. **Trust is earned per (worker, task type)** from recorded evidence, and
   one confirmed defect loses it.
4. **Every verdict is recorded and never edited**, with who or what gave
   it and which version.
5. **Automatic checkers earn trust the same way workers do.** A checker
   decides alone only once its record shows it can.

## What strut already has

| Piece | Today |
| --- | --- |
| Identity | A worker is `secp:<key>`, or the person a linked key resolves to (`people.ts`). Invites cost sats and go to one person. |
| Pay on accept | `payOn: "ok"` books an earning only on an `ok`. `holdHours` is 0 by default, so an `ok` is final once booked. |
| Verdicts | `reviews`: one `ok` or `rejected` per answer, from staff or from the run that asked. It can be changed until it's final, and the old verdict is lost. |
| Tests | Sealed expected answers, served so a worker can't tell them apart from real tasks, graded by `equal` or a sealed step. |
| Standing | Recent tests plus rejections. Below the threshold, access to the type is revoked. Only on types with tests. |
| Copies | Several workers answer one task, and matching answers settle it. |
| Check at submission | A sealed step refuses a bad answer before it earns. Refusals leave no record. |
| Groups | Tasks grouped into one deliverable. Submitting a group can start a workflow (`onGroupSubmit`), but that workflow can't give verdicts. |
| Limits | `budgetSats` and `perWorkerDay` per type. |

What's missing: a record of every verdict, trust that can do more than
revoke, a way for a workflow to give a group its verdicts, and disputes.

## What we add

Four pieces. Everything else (who gets checked, how much, what gets paid)
follows from them.

### 1. The verdict log

One append-only table in `tasks.db`, enforced by triggers:

```
verdicts (
  id         integer primary key,
  at         integer not null,
  subject    text not null,   -- whose work is judged: a worker, or a checker (workflow:<name>@<version>)
  type       text not null,
  task       text, lease text, group_key text,
  source     text not null,   -- test | review | check | copies | group | qa | dispute
  by         text not null,   -- staff actor | workflow:<name>@<version> | <step>@<version> | the worker
  run_id     text,            -- the run that decided; its journal is the decision record
  outcome    text not null,   -- ok | rejected | pass | fail | refused | agreed | disagreed | disputed | resolved
  why        text,
  data       text,            -- small JSON
  supersedes integer references verdicts(id)
) strict;
```

- Written **in the same transaction** as the table it explains (`reviews`,
  a test's grade, a copies decision), so the two can't drift. `reviews`
  stays the current verdict that pay and standing read.
- A check's refusal is now recorded (`check`, `refused`), so a worker
  probing the check shows up.
- Pay lives in `ledger.db`. A verdict names the `lease`, which is the
  ledger's key, so its effect on pay is a join.
- Existing reviews, grades and copies decisions are backfilled once.

### 2. The trust state

One state per (worker, type), computed from the log by a pure function.
It follows Dodge's continuous sampling plan (CSP-1):

- **Checking.** Every unit is checked by staff before it's accepted. A
  new worker starts here.
- **Sampling.** After **i** units in a row accepted the first time, a
  unit is accepted by the type's checker, or without one if the type has
  none. Staff check each unit with probability **f**.
- **One confirmed defect** sends the worker back to checking.

A unit is one answer, or one group on types that group their tasks. A
confirmed defect is a rejection that wasn't overturned. Losing a dispute
isn't one.

The other controls follow from the state:

- **What staff check:** everything in checking, a fraction f in sampling.
- **Exposure:** with `payOn: ok`, nothing a worker in checking does is
  paid before staff accept it. On grouped types they also hold at most
  one unchecked group at a time.
- **Access:** standing still revokes, now computed from the log, so it
  works on types without tests too.

The type sets `trust: { clearAfter: i, sample: f }`. Default i = 10,
f = 0.1. Linked accounts (below) take the strictest state of the group,
once linking is on.

### 3. Verdicts from a workflow

A new step, `task/verdict`, lets a workflow give verdicts on tasks it
didn't create. It's allowed only in a run the type's `onGroupSubmit`
launched, and only on that group. It's never an agent's tool.

```
task/verdict { type, group, outcome: accept | return | escalate,
               items?: [{ task, verdict: ok | rejected, why? }],
               notes?: [{ why }],      // about the group, not one task
               apply?: boolean }       // false: log only
```

- **accept:** items `ok`, group `done` (the one move to `done` a workflow
  may make). If the worker is in checking, or the checker hasn't passed
  its gate (below), this only logs, and staff give the `ok` that pays.
- **return:** named items `rejected` with reasons, group back to `open`.
  The worker sees them in their history and fixes them. After 2 returns,
  the next failure escalates.
- **escalate:** group stays `submitted` and goes to staff.
- **`apply: false`** writes log rows and nothing else, so a new checker
  can run beside staff.

### 4. Disputes

`task/dispute { type, task | group, why }` is a worker step on their own
answers. It writes a `dispute` row and puts the case in the staff queue.
Staff settle it with a new review, which supersedes the old verdict. A
dispute the worker wins counts against the checker that gave the verdict.

### Identity links, recorded only

`identity_links (actor, signal, value_hash, first_seen)`, append-only.
The first signal is invite lineage: who invited whom, recorded when a
grant comes from an invite. Device IDs and image overlap come later, once
there's a real case. No clustering until then.

## When an automatic checker can decide alone

A checker is any workflow or step that gives verdicts, named by version.
It's a subject in the log like a worker. Every unit staff also judged
gives it a `pass` (staff agreed) or a `fail`.

A checker decides alone, for workers in sampling, once:

- **N units with 0 false accepts.** 0 in N bounds the false-accept rate
  at about 3/N (95% confidence): N = 30 gives about 10%, N = 300 gives
  about 1%. Each type sets N to the risk it can carry.
- **It catches all of a known-bad set** of seeded defects.
- **Under 10% of good units are wrongly returned or escalated**, counting
  disputes the worker won.

Only workers in sampling rely on a checker alone, so a checker's misses
reach the work of trusted workers only.

**A new version is tested by replay.** Run it on units staff have already
judged, and it gets its record in minutes rather than waiting for new
work. Live shadow running (`apply: false`) stays on to catch drift.

## How a type uses this

Each type picks the checks that fit its work. The foundations are the
same for all of them.

| If the work… | Use |
| --- | --- |
| has an answer known in advance | tests (already built) |
| is cheap to repeat | copies (already built) |
| can be judged on its own | a check at submission, or a checker workflow |
| is a deliverable of many tasks | groups, with a checker on `onGroupSubmit` |
| is high value | invite-only, `payOn: ok`, and the trust state |

## Build order

1. **The verdict log.** Table, triggers and backfill. `review`, grading,
   copies and the check's refusal write to it.
2. **The trust state**, computed from the log and shown in Workers. It
   changes nothing yet.
3. **`task/verdict` and `task/dispute`.**
4. **Trust acts:** what staff check, the exposure limit, and checkers
   deciding alone once they pass.

Invite lineage is recorded from step 1.

## Decided

- No pay holds. `payOn: ok` plus checking makes them unnecessary.
- One trust state, not separate controls for sample rate, exposure and
  pay timing.
- Losing a dispute doesn't count against a worker.
- No separate decisions table: the run is the record.
- Beta-reputation scoring is deferred until two states prove too coarse.

## Open questions

1. Which identity signals can Peel provide, and on what privacy terms?
2. Should a copy that disagreed keep its earning? (Today it does.)
3. Tests get no run reply or verdict, so on types whose runs reply, a
   worker can spot them. Fake the reply, or accept the leak?

## References

Cited from memory.

- Douceur, *The Sybil Attack* (2002).
- Friedman and Resnick, *The Social Cost of Cheap Pseudonyms* (2001).
- Dodge, *A Sampling Inspection Plan for Continuous Production* (CSP-1),
  1943.
- Hanley and Lippman-Hand, *If Nothing Goes Wrong, Is Everything All
  Right?* (the rule of three), 1983.
