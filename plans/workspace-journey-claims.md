# Workspace journey claims — a web app's journeys are claims about its node

> **Status (2026-12-04): approved and built** on `feature/workspace-journey-claims`,
> one strut pull request and one in the pods package. Extends `journey-claims.md` (an app's
> journeys as its claims, stakwork/strut#1076) to the journeys strut plays
> for a PACKAGE: a workspace's, played on its pod by the pods package
> through the web target (`ctx.services.journeys.web`). Then the HTML
> report goes (`app/journey-report`, `src/journeys/report.ts`).

## Problem

A workspace's journeys are played by the pods package and written up by
`app/journey-report`: an HTML page in the job's folder whose frames are
`<img>`s with no token, so opened by its file token, or drawn by Jamie,
it shows no screenshots. Nothing is kept either: no claim, no evidence,
nothing knows a journey held yesterday and fails today.

An app's journeys already are claims (#1076). A workspace is not an app
here: it is the `stadeum/code` package's `Workspace` node, and its
version is a commit per repository. Strut must take it as a subject
without naming the type: packages extend strut without changing it.

## What changes

| Today | As a claim |
|---|---|
| a journey's `claim:` line | a `Claim` ABOUT the node: `{ kind: "node", name: "Workspace/stadeum" }` |
| its steps | the claim's one `Check`, named by the file: external (nothing in strut plays one alone), `manual` |
| one play | `Evidence` ABOUT the node, sourced to the run that played it, the version on that source (the Concept shape): a hash of the commits, the commits beside it |
| `app/journey-report` | the node's claims: Jamie's claims card, `GET /claims?kind=node` |

## Work items

1. **`node`, the sixth subject kind** (src/graph/claims.ts, claims-schemas.ts).
   A node a package keeps, named `<Type>/<name>`: the live node of that type
   with that `name`. Strut names no type. Claims and evidence are ABOUT the
   node itself and the version rides on the evidence's source, as a
   Concept's does. Its active version is the newest any evidence about the
   node recorded, so a claim is `stale` once a later play saw other commits
   without it. The two edge rules (`Claim —ABOUT→ <Type>`, `Evidence
   —ABOUT→ <Type>`) are registered the first time a node of that type gets
   a claim. No door writes one; `GET /claims?kind=node&name=<Type>/<name>`
   reads them.
2. **A web run recorded as claims** (src/journeys/runner.ts, verify.ts,
   claims-authoring.ts). `journeys.web({ …, node: { type, name } })`:
   before playing, the folder's journeys are recorded as the node's claims
   (`reconcileNodeClaims`: exact, as an app's), and after, each result is
   written as its claim's evidence (`journeyCheckResult`: a step-0 result
   writes nothing). Strut records only what it played itself. The answer
   gains `claims`: the rows `app/verify` answers. Without `node`, or where
   there are no claims, nothing is recorded, as today.
3. **Reading them** (`journeys/claims { node }` → `{ node, journeys: rows }`)
   and Jamie's card: a `{ kind: "claims", node: "Workspace/stadeum" }`
   deliverable draws the same rows as an app's.
4. **The pods package** (its own PR): the `journeys` workflow (a fresh pod,
   the saved journeys, each repository at its default branch) passes
   `node`; the `journeys` tool in a job's own pod does not. No report:
   the answer is the counts, the results and the claims, and `asCheck`'s
   locator is the first failure's walkthrough. The Workspace Journeys page
   says to hand over the workspace's claims.
5. **The report goes**: `app/journey-report`, `src/journeys/report.ts` and
   their tests, once pods no longer calls them.
6. **Docs and tests.** docs/knowledge.md (the sixth kind), docs/apps.md
   (web journeys as claims), specs/API.md; unit tests on the name and the
   rows; graph tests (Ladybug in `npm test`, Neo4j in `test:graph`):
   recorded, played through `web` over a stand-in browser, refuted then
   supported, stale on other commits, retired on a changed file.

## Decided

- **(person, 2026-12-04) Q1, the subject:** a generic `node` kind, any
  package's node by type and name; strut names no type. (Not a
  `workspace` kind in core.)
- **(person, 2026-12-04) Q2, stale:** once a later play of the node saw
  other commits without it, as an app's goes stale on a new version.
- **(person, 2026-12-04) Q3, what is recorded:** only the `journeys`
  workflow's plays (a fresh pod, the saved journeys, the default
  branches). A job's own pod holds its unmerged edits; its `check: true`
  stays the job's claim.

- *(plan)* Strut records only what it played (`web` with `node`), never a
  result a caller hands it: the evidence is observed.
- *(plan)* A claim's check is external, named by the journey's file: no
  step plays one journey of a node alone. `manual`, as an app's.
- *(plan)* The evidence's source is the run that played it (its
  `StrutRun`), so a status reads one play, never the node's history.
- *(plan)* No compatibility step. The pods change runs on a strut without
  this one (its plays are then not recorded, and it says so), but the old
  pods calls `app/journey-report`, which goes: merge pods first, or both
  before strut is promoted.

## Next, not in this pull request

- Recording at save (`journeys { save: true }`), so a saved journey shows
  `unknown` before its first play.
- Claims a person writes about a node.
