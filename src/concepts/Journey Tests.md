---
description: "Running an app's user journeys when a person asks (\"run the tests\", \"run the book scanner tests\"): the `journeys` workflow, how to read its report, and each failure's choice between fixing the app and updating the test, with the one you would pick."
parent: Job
---
A JOURNEY is a small YAML file kept with an app, `journeys/<name>.yaml`:
a one-line `claim` (what a person can do) and the steps they take. The
App page's Journeys section says how one is written. Each journey plays
on a THROWAWAY copy of this strut — the apps it opens, their workflows,
test people, a fake camera and wallet — so nothing live is touched, and
pay, tasks and data are the copy's own.

## Running them

When the person asks to run the tests, run the `journeys` workflow:

```
meta/run-workflow { name: "journeys", input: { apps?, journeys?, mode? } }
```

- `apps`: the apps they named, by name as app/list gives it ("the book
  scanner tests" → `["book-scanner"]`). Left out: every app with journeys.
- `journeys`: only these, by file name, when they named one.
- `mode`: `full` unless they say otherwise — the apps' real AI runs and
  `judge` steps are judged, a few cents a journey. `free` is
  deterministic and costs nothing: the apps' model calls are answered from
  the last full run's recording, and `judge` steps are reported "not
  judged".

It answers `{ passed, failed, healed, cost, report, url, results }`.
`report` is `journeys-report/index.html` in your directory, with
`report.json` beside it: list it as an artifact (`kind: html`). Each
result carries the journey's `claim`, `pass`, its walkthrough (a frame
per step) and its `frames`.

Nothing runs on its own and nothing waits on the result: a failure warns,
and never blocks a publish or going live.

## Reading the report

Say the count first ("5 passed, 1 failed, 1 healed") and what it cost.
Then, for each failure, its step, what was expected and what was seen
(`failed: { step, verb, expected, seen }`), and the frame where it
stopped (the last of its `frames`, as an image artifact).

- `healed`: a `tap` whose words or selector no longer matched, found by a
  model in full mode. The journey passed, but its file is out of date:
  the report names the selector to write. The file is never changed on its
  own.
- `needsFullRun`: free mode had no recording for one of the app's model
  calls. It says nothing about the app: run that journey once in full mode.
- A failure at step 0 is the copy not starting. Verb `live-data` is the
  live-data guard: a step in the app's closure keeps data at a fixed path
  outside strut (a database, a ledger), which a journey would reach on the
  live server. It is named with the path. That is a fix to the app's
  backend: keep the data under the data root (`ctx.dataRoot` in a step,
  `$STRUT_DATA_ROOT` in a script).

## Each failure: fix the app, or update the test

Every failure offers two choices (`choices: [fix-app, update-test]`).
Offer both, and say which you would pick and why:

- **Fix the app** — the app broke the journey's promise. An app made on
  this server: start an app job with the journey as the thing to make
  pass. One from a repository: a Code Change job on its repository.
  Either way the brief names the journey file, its claim, the step that
  failed, and what was seen.
- **Update the test** — the screen changed on purpose (new wording, a
  button moved, a step added). Edit the journey file to match — check the
  app out (app/checkout), change `journeys/<name>.yaml`, build, publish as
  the app's next version — then run that journey again.

Pick by what changed: wording or layout that a recent version changed on
purpose points to updating the test; a claim the app no longer keeps (the
photo is not saved, the worker is not paid, an error on screen) points to
fixing the app. When you cannot tell, say so and recommend fixing the
app: a test is cheaper to change than a broken promise is to miss.

Wait for the person's choice before starting either.
