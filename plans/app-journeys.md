# Plan: core user journeys as real tests

Status: **approved 2026-12-04**; items 1–2 on branch `feature/app-journeys`,
one pull request. Items 1 (the runner) and 2 (running on request, the report,
the convention, the live-data guard) are built; 3–4 are this server's.
Since then a journey is a CLAIM about its app and the report is gone for app
journeys: `journey-claims.md`.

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
  steps ask a model (a few cents a journey). "Run the tests" uses
  full by default.
- **v1 runs on request**: the person asks Jamie to "run the tests"; Jamie
  answers with a report. Each failure offers two choices: **fix the app**, or
  **update the test**.
- **Failures never block going live.** When automatic runs come later, a
  failure warns.
- **Every new app ships with journeys**: the App page's Journeys section,
  `journeys/home.yaml` in the templates, `app/build`'s checks and warning.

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

## Contracts

- **Step `app/journey`**: `{ app, journey?, version?, path?, job?, mode?: free | full, model? }`
  → `{ results: [{ journey, claim, layer, pass, failed?: { step, verb, expected, seen },
  choices?: [fix-app, update-test], notJudged,
  needsFullRun?, walkthrough, cost }] }`.
- **Workflow `journeys`** (seeded): `{ apps?, journeys?, mode? }` (`full` by
  default) → `{ passed, failed, cost, report: "journeys-report/index.html", url, mode, results }`,
  each result app/journey's with its `app` and `frames`; `report.json` beside the page.
- **Data root**: `ctx.dataRoot` in a step, `STRUT_DATA_ROOT` in an `exec`
  script or an agent's bash — the server's data folder (`dataDir`) on a live
  run, the journey copy's own in a journey.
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
| every verb, `judge`, `check` | `play.ts`, `model.ts` |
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

### 2. Running on request, the report, the convention, the live-data guard — built

| Delivers | Where |
|---|---|
| the data root: one folder per run for data strut does not manage | `StepContext.dataRoot` (src/core.ts, set in src/runner.ts from `services.dataDir`); `STRUT_DATA_ROOT` in `exec` (set last, over the config's `env`) and an agent's bash |
| the live-data guard: a journey refuses to start, naming each step and path | `src/journeys/guard.ts`; `openCopy` reads the closure off the server first (`closureOf`) and refuses before any copy is made; failed `{ step: 0, verb: "live-data" }` |
| the seeded `journeys` workflow | `src/workflows/journeys.yaml`, `src/journeys/seed.ts`; steps `app/journey-list`, `app/journey` (+ `journeys: [names]`, answers `{ app, results }`), `app/journey-report` |
| the report: `journeys-report/index.html` and `report.json` | `src/journeys/report.ts` |
| the shipped Concept page **Journey Tests** under Job | `src/concepts/Journey Tests.md` |
| the App page's Journeys section (the worker-app loop in it) | `src/concepts/App.md` |
| `journeys/home.yaml` in the templates; `app/build`'s checks and warning | `src/apps/templates/*/journeys/`, `src/journeys/files.ts` `checkJourneys`, `src/apps/build.ts` |
| Tasks' own journeys, the worked example | `src/apps/tasks/journeys/` (answer and get paid; "In your hand" and Continue; nothing for the uninvited) |

Checked by `src/journeys/tasks-journeys.live.test.ts` (`npm run
test:journeys`, a real browser): the `journeys` workflow on `strut/tasks`
gives a report with a line and frames per journey, all three passing in free
mode (the worker is paid 50 sats inside the copy, checked with task/report);
a deliberately broken journey fails at its step with both choices in the
report; the templates' journeys pass on an app made from each. Without a
browser (in CI): `guard.test.ts` — a fixture app whose custom step writes to
a fixed path outside strut is refused before it plays, naming the step and
the path, and the same step on the data root (and an exec script on
`$STRUT_DATA_ROOT`) writes only inside the copy, and into the server's data
folder on a live run; `report.test.ts` — the workflow over a stub
capability, its report, and app/build's journey checks.

**Differs from the plan as written:**

- The guard reads code, it does not trace it: an absolute path counts when it
  (or its folder) exists on the machine, outside the system's folders. A
  path to a script is code and allowed, and the script is read one level
  deep. A path built at run time from pieces is not seen.
- The data root is the server's data folder itself (`STRUT_WORKSPACE`), so
  `<root>/book-scanning` is where book scanning already keeps its data
  (item 3 changes no live path).
- A journey can write its own task types and workflows (`seed.task_types`
  items written out, `seed.workflows` from fixtures), so an app's journeys
  need nothing on the server; Tasks' journeys use this.
- `open: .` names the app the journey is kept with, so a template's journey
  needs no name.
- `app/build` warns on an app with no journeys only for an agent (the
  app/build step, app/publish on the meta surface): strut's seeded apps and
  a person's builds are not told.
- `GET /apps` lists Tasks when a task type names it, not only when a Workers
  app is installed (a journey's copy has task types and no Workers app).
- Jamie's recommendation between fixing the app and updating the test is in
  its reply (the Journey Tests page says how to pick), not in the HTML.
- The Worker Apps page is this server's, not strut's: the worker-app loop is
  in the App page's Journeys section here.

### 3–4. Book Scanner's app and end-to-end journeys — on the server, after 2

## Decided

- **(person)** Failures never block going live; they warn. Each carries two choices.
- **(person)** v1 runs on request; automatic triggers after v1.
- **(person)** Free deterministic checks where they suffice; the apps' real AI is worth a few cents a journey, so full mode is the default when the person asks.
- **(person)** First slice: book scanning, app journeys then end-to-end.
- *(plan)* Data is always a throwaway strut, never the server's live data.
- *(plan)* The driver is app/look's, not a second browser stack; journeys are YAML.
- *(plan)* AI lives in `judge`, plus the apps' own model calls in full mode.
- **(person, 2026-12-04)** No `ai` verb and no tap healing: a journey passes only on what its file says, never on a model's guess at which button was meant (built in item 1, cut on review).
