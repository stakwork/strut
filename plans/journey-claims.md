# Journey claims — a user journey is a claim about its app

> **Status (2026-12-04): approved and built** on `feature/journeys-as-app-claims`,
> one pull request. Companion to `app-journeys.md` (the journey file and
> its runner, unchanged here), `claims.md` (the layer this reuses) and
> `job-claims.md` (the last subject kind added the same way).

## Problem

A journey file has a one-line `claim:` and the steps that test it, and the
runner plays it on a throwaway strut. But the line was only a caption: no
`Claim`, `Check` or `Evidence` was ever written, nothing knew whether a
journey held on v1, holds on v2 or is out of date since v3, and the result
lived in an HTML report in a job's folder. That report also drew no
screenshots anywhere: Jamie draws an HTML file from its safe elements and
drops an `<img>` that is not inline, and opened by its token the page asks
for each frame without one (401).

## What changes

| Journey today | As a claim |
|---|---|
| `claim:` line | a `Claim` ABOUT the app (`{ kind: "app", name }`) |
| its `steps:` | the claim's one `Check`: `app/journey { app, journey }`, the file's own name |
| one play | `Evidence` ABOUT the app version played; supports when it passed; its content says where it stopped; its locator is the walkthrough |
| a report | the app's claims: supported or refuted on the live version, `stale` once another is published, `unknown` before the first play |
| `journeys/` kept with the app | the app's claims list, recorded at publish and at boot, as a workflow's `claims:` block is |

The runner, the journey file, the web target and the pods package do not
change.

## Work items

1. **`app`, the fifth subject kind** (src/graph/claims.ts, seed-types.ts,
   claims-schemas.ts). The app's graph nodes already have a workflow's shape
   (`StrutApp —ACTIVE_VERSION→ StrutAppVersion`, keyed by name and tree
   hash), so the reader's row is the workflow's with the app's names. Seeded
   edges, add-only: `Claim —ABOUT→ StrutApp`, `Evidence —ABOUT→
   StrutAppVersion`, `Evidence —HAS_SOURCE→ StrutAppVersion`. `GET /claims`
   reads `kind=app`; no door writes one (item 2).
2. **An app's claims are its journeys** (claims-authoring.ts
   `reconcileAppClaims`, src/journeys/claims.ts). The active version's
   `journeys/*.yaml`: one claim per file (its `claim:` text), one check
   (`app/journey`, named by the file, policy `manual`). Exact, not additive:
   a file removed, or its `claim:` or name changed, retires the old claim
   (its evidence stays with it) and records the new one. Run at boot for
   every app, after each app publish, and before every check of the app. The
   speaker is the app's publisher, else `yaml`.
3. **Checking an app** (verify.ts `verifyApp`). An explicit pass over the
   app at its active version: each of its claims (or the journeys named)
   plays its journey. Evidence is ABOUT that version and sourced to it, as a
   publish check's is; a second play of the same version appends
   (`app:<name>#<n>`), so the newest measurement decides. The check runs
   under the caller's job when there is one (its frames land in the job's
   files, which Jamie reads), else in its own artifacts, kept under
   `check:<id>`. A play that says nothing about the app writes nothing and
   says why: the throwaway strut or browser would not start (step 0
   `setup`), the live-data guard refused it (step 0 `live-data`), or free
   mode had no recording for a model call. Observed, unless a `judge` step
   asked a model (full mode): then asserted.
4. **"Run the tests"** (`app/verify`, the `journeys` workflow). One step:
   record, check, and answer each journey's claim with its status, verdict
   and walkthrough. No HTML report. With claims off (a plain-files
   workspace) it plays the journeys and answers the same shape, recording
   nothing.
5. **The app's claims in Jamie** (`app/claims`, a `claims` deliverable).
   Jamie hands over `{ kind: "claims", app }`; the card shows each claim's
   status, its verdict and its walkthrough, played in place through the
   job's run (Jamie runs the tests in a job). A walkthrough played under no
   job is the kept check run's file, which an app's page may not read: it
   opens beside the chat. The `Journey Tests` and `App` pages say so.
6. **Docs and tests.** docs/knowledge.md (the fifth kind), docs/apps.md
   (journeys), specs/API.md (`GET /claims?kind=app`); unit tests on the
   check result and the steps, graph tests (Ladybug in `npm test`) on
   recording, checking and status.

## Decided

- **(person, 2026-12-04)** A user journey is a claim about its app; the HTML
  report is replaced by the claims panel.
- **(person, 2026-12-04, app-journeys.md)** Journeys run on request; a
  failure never blocks going live. So a journey's check is `manual`, and a
  new version makes its claim `stale` until someone runs the tests. I had
  suggested a free-mode play after each publish: left out, because strut's
  own apps are published at every boot, and the ruling stands.
- *(plan)* No door writes an app claim: they are its journeys. One retired
  by hand comes back at the next publish or boot, as a workflow block's does.
- *(plan)* `app/journey-report` stays for workspace journeys (the pods
  package calls it); app journeys no longer write a report. (It went with
  `workspace-journey-claims.md`.)

## Next, not in this pull request

- **Claims on a workspace's journeys** — built: `workspace-journey-claims.md`.
  The web target already answers as a
  check (`asCheck` in the pods package). A `Workspace` is the strut-code
  package's node, not one of strut's types, and its version is a commit per
  repository: claims there follow the Concept shape (evidence ABOUT the
  node, the version on the evidence's source). Then `app/journey-report`
  goes.
- **A play after each publish**, if wanted: change the check's policy to
  `on_change` and call `verifyApp` from the publish hook in free mode.
