# Plan: core user journeys as real tests

Status: **approved 2026-12-04**; items 1–2 on branch `feature/app-journeys`,
one pull request. Item 1 (the runner) is built; item 2 is next.

## What v1 is

- **A journey is one small YAML file kept with its app**, `journeys/<slug>.yaml`:
  a one-line `claim` and the steps a person takes. A person or an AI writes
  it; it is published with the version and goes wherever the app goes.
  Fixtures (photos, files) sit in `journeys/fixtures/`.
- **Two layers.** App journeys test one app; end-to-end journeys test apps and
  backends together (book scanning: Book Scanner ↔ Tasks ↔ Workers ↔ the book
  workflows and ledger, holds, reviews and pay). An end-to-end journey lives
  with the app it starts in.
- **One runner plays any journey**: app/look's browser and host, on a
  throwaway copy of strut holding the apps and backends under test, test
  people, a fake camera with fixture photos, a fake wallet, and pay counted
  only inside the copy. Nothing live is touched.
- **Two modes.** `free`: deterministic, the apps' model calls answered from
  recordings, `judge` steps not judged. `full`: the apps' real AI, `judge`
  and `ai` steps ask a model (a few cents a journey). "Run the tests" uses
  full by default.
- **v1 runs on request**: the person asks Jamie to "run the tests"; Jamie
  answers with a report. Each failure offers two choices: **fix the app**, or
  **update the test**.
- **Failures never block going live.** When automatic runs come later, a
  failure warns.
- **Every new app ships with journeys** (item 2).

## A journey file

```yaml
claim: A worker scans a book from Tasks, a reviewer sends one page back, the worker retakes it, and is paid for each page
layer: e2e                       # app | e2e
as: new-worker                   # worker | new-worker | uninvited | reviewer | admin (+ journeys/personas.yaml)
viewport: phone                  # phone 390×844 | small-phone 320×568 | desktop
seed:
  task_types: [book-scan-page]   # copied from the server, the invited personas granted them
fakes:
  camera: [fixtures/cover.jpg, fixtures/page-1.jpg]   # or: deny
steps:
  - open: strut/tasks
  - tap: Scan book
  - expect: { app: book-scanner, text: [My books] }
  - shoot: 2
  - as: reviewer
  - tap: { text: Send back, near: "Page 2" }
  - judge: The worker is told the retake was received and nothing else is asked of them
  - check: { step: task/report, expect: { "types.book-scan-page.spentSats": 150 } }
```

| Verb | What it does |
|---|---|
| `open` | open an app (with its `input`) as the current persona |
| `tap`, `fill`, `press`, `wait`, `scroll` | by visible words or `{ selector }`; `tap` takes `near` |
| `back` | `app` (the app's back arrow) or `host` (the host's Back) |
| `shoot: n` | the fake camera hands over its next n photos through the host's camera sheet |
| `as` | switch persona (`worker@2`: a second session of the same person) |
| `reload` | reopen the page, the persona's saved state kept |
| `network` | `offline`, `slow` or `normal` |
| `expect` | `app`, `text`, `no_text`, `selector`, `debug`, `no_errors`; free and strict, waits up to its timeout |
| `check` | a step or workflow run on the copy, compared by dot path; free |
| `judge` | a model reads the screenshot and words against the sentence; full mode only |
| `ai` | a model picks what to tap; full mode only. A `tap` that finds nothing in full mode asks it too and is reported **healed** with the selector to write — the file is never rewritten |

## Contracts

- **Step `app/journey`**: `{ app, journey?, version?, path?, job?, mode?: free | full, model? }`
  → `{ results: [{ journey, claim, layer, pass, failed?: { step, verb, expected, seen },
  choices?: [fix-app, update-test], healed: [{ step, suggested, why }], notJudged,
  needsFullRun?, walkthrough, cost }] }`.
- **Workflow `journeys`** (item 2): `{ apps?, journeys?, mode? }` (`full` by
  default) → `{ passed, failed, healed, cost, report: "journeys-report/index.html", results }`.
- **Choices on a failure**: `fix-app` or `update-test`; Jamie offers both and says which it would pick.

## Work items

### 1. The journey runner — built (`src/journeys/`, docs/apps.md "JOURNEYS")

| Delivers | Where |
|---|---|
| journey file schema and parser | `journey.ts` |
| `app/journey` step | `src/steps/lib/app/journey.ts`, `ctx.services.journeys` (`runner.ts` `createJourneys`) |
| throwaway strut: apps, closure from the release lock, seeds, personas | `copy.ts` |
| host fakes: camera, wallet, location, haptics; network | `fakes.ts`, BrowserService `hostApp` |
| driving across app frames, `back: host`, `reload` | `driver.ts` |
| every verb, `judge`, `ai`, `check` | `play.ts`, `model.ts` |
| free and full modes, recordings | `recorded.ts` |
| a walkthrough per journey | `runner.ts` (`Recording`) |

Checked by `src/journeys/journeys.live.test.ts` (`STRUT_TEST_JOURNEYS=1 npm run test:journeys`):
a launcher opens a camera app as the page, the journey shoots two fixture
photos, a workflow saves them and its runs are checked, the host's Back
returns — passing in free mode; a broken camera app fails at its step with a
frame of where it stopped. Unit tests: `journey.test.ts`, `play.test.ts`,
`recorded.test.ts`.

**Differs from the plan as written:**

- Recordings of the apps' model calls are kept by the server
  (`<dataDir>/journeys/recordings/<app>/<journey>.json`), not as cassettes in
  the app's directory: a published version's directory never changes. They
  are made at the step level (`llm`, `agent`), keyed by where the call is, not
  with `src/cassette.ts`, which records `ctx.services` calls and does not see
  the AI SDK's. A model called from an `exec` script is not recorded: it runs
  in both modes.
- The copy runs the SERVER'S steps as they are now (its registry), and copies
  workflows at the versions the release lock names. An app from a package is
  copied as published files under its name; it is not reinstalled from its
  package.
- An app reached only by a hop must be named: in `apps`, or by an
  `expect: { app }` (both are read).
- `seed.graph` is refused for now: a throwaway strut has no graph.
- An app's channel socket is not relayed in a journey.

### 2. Running on request, the report, the convention, and the PR — next

The seeded `journeys` workflow and its report; the shipped Concept page
**Journey Tests** under Job; the App and Worker Apps pages' Journeys
sections; `journeys/home.yaml` in the templates and `app/build`'s journey
checks; app journeys for `strut/tasks` as the worked example. Ends with the
pull request for items 1–2.

### 3–4. Book Scanner's app and end-to-end journeys — on the server, after 2

## Decided

- **(person)** Failures never block going live; they warn. Each carries two choices.
- **(person)** v1 runs on request; automatic triggers after v1.
- **(person)** Free deterministic checks where they suffice; the apps' real AI is worth a few cents a journey, so full mode is the default when the person asks.
- **(person)** First slice: book scanning, app journeys then end-to-end.
- *(plan)* Data is always a throwaway strut, never the server's live data.
- *(plan)* The driver is app/look's, not a second browser stack; journeys are YAML.
- *(plan)* AI lives in `judge` and `ai`, plus the apps' own model calls in full mode. A healed step never rewrites the file.
