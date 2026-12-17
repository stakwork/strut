# Plans in the graph: `Plan` and `PlanStep`

Status (2026-12-17): first cut built (#1386); the chart on the plan's card
built on `feature/plan-chart`.

## The ask

A plan job keeps `plan.md`: a good source of truth for agents, but people
have to read through it to find the work items, and nothing outside the job
can search a plan by its parts. We want plans in the graph, beside the jobs
that carry them out, so anyone can ask:

- What did I plan and never build (safer device tokens for calls, say)?
- What could be done next?
- How is each plan going, at a glance?

These are the plans strut writes. Over time they replace the `plans/*.md`
files people keep in their repositories; strut never reads those (a
backfill may, later).

## Humans first

`plan.md` is where agents work: long and complete. What a person sees, the
Requirements card and the chart of its items, is short and in
plain words, holding only what the person would want to change or check. An
item's title is a few words about what the person gets ("Order page", "A
text for each order"), technical only when the request shows the person
builds software. The card keeps every field it has; the Plan page asks for
it to be short.

## What is in the graph

```
Plan ──IN_JOB──▶ StrutJob (the plan's job) ◀──STARTED── Person
 └─HAS_STEP──▶ PlanStep ──AFTER──▶ PlanStep
                  └─IN_JOB──▶ StrutJob (the item's job)
```

- **`Plan`**: one per job that keeps a `plan.md` with an items block. Its
  title, its text (the file below the block, capped) as the search summary,
  the job's id and the file's path, so the file is always
  `/jobs/<job>/files/plan.md`. Who asked is the job's `Person -STARTED->`.
- **`PlanStep`**: one per item. Its title and a line about it (searched),
  its place in the order, and its state: `planned`, `later` (what the plan
  leaves out), `done` or `dropped`. "Started" is an item that has a job;
  "gone quiet" is read from dates. Nothing else keeps a status.
- Both are seed types on both engines, like `Concept` and `Person`, so the
  Knowledge app shows them as people's things, not strut's records. Keys:
  the job id as hex (`plan_key`), so two job ids never share a plan, and
  the item's id within it.

Questions and options stay in the canvas package (its `Question`,
`Option`); the card keeps them for the person. The plan's "Decided" is
searchable as `plan.md`'s text.

## How it gets there

The plan job writes a YAML block at the top of `plan.md`:

```yaml
---
title: Custom cake orders
items:
  - id: orders
    title: Order page on your website
    state: done
    job: 1792351234567
  - id: texts
    title: A text for each order
    after: [orders]
  - id: delivery
    title: Delivery
    state: later
---
```

At the end of every top-level run of a job, the projector (which already
writes the job's `StrutJob` and its deliverables there) reads `plan.md` when
the job has one, and writes the `Plan`, its steps and their edges, the way
the file says them now: a step no longer listed is deleted, an `after` or a
`job` no longer named loses its edge. The model calls no tool: a tool it is
told to call is one it forgets (plans: the job checklist), and a block in a
file it already keeps is one it does not. A file with no block, or a block
with no items, writes nothing.

The block is the source of `later` items. The Requirements card's `out` is
the person's copy of the same list, and stays as it is.

## Built in this cut

| Delivers | Where |
|---|---|
| `Plan`, `PlanStep`, four edge rules, domain `General` on Neo4j | `src/graph/seed-types.ts` |
| the items block read from `plan.md` (pure) and written to the graph | `src/graph/plans.ts` |
| called for each top-level run of a job | `src/graph/projector.ts` |
| the items block and "short, for the person" | `src/concepts/Plan.md` |
| tests, both engines | `src/graph/plans.test.ts` |

## The chart on the plan's card (built 2026-12-17)

A plan job's card in Jamie draws the plan's items as a small chart under
its title, so a person sees how the plan is going without reading
`plan.md`: each item its title and a mark (done, running, started, not
started, dropped struck through), an arrow from each item to the ones that
come after it, a fork as two rows; the `later` items are one muted line,
"Not yet: a, b". It fits a phone by scrolling sideways, opened at the first
item not done. A tap on an item that has a job opens that job's card under
the chart.

| Delivers | Where |
|---|---|
| `readPlan`: a job's plan back from the graph, items with `after` and job ids | `src/graph/plans.ts` |
| `job/plan { job }` → `{ title, items }`, null with no plan | `src/steps/lib/job/plan.ts` |
| the layout: columns by the longest path, rows kept straight, implied arrows dropped | `kit/src/folds/plan-chart.ts` |
| the drawing, with a line and a fork in the gallery | `src/apps/views/src/components/PlanChart.tsx`, `fixtures/plan.ts` |
| on the card of a job whose files hold `plan.md` | `src/apps/jamie/src/components/JobCard.tsx` (`PlanItems`) |

Read from the graph, which holds the plan a moment after the turn ends (the
projector runs then): the card reads it again every few seconds for half a
minute once a turn ends. "Running" comes from what Jamie already reads of
the item's job (its card in the thread, or opened from the chart); the
chart fetches no job for it.

## Next, not in this cut

- A way to write a plan outside a plan job's turn (Claude Code, the
  orchestrator's small inline plans), and a backfill of `plans/` folders.
- One plan replacing another; an item waiting on another plan's item; what
  an item touches (repositories, Concepts), for conflicts.
- Initiatives over plans, in the canvas; its `Feature` and `Milestone`
  moving onto these types.
