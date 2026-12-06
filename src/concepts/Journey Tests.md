---
description: "Running an app's user journeys when a person asks (\"run the tests\", \"run the book scanner tests\"): the `journeys` workflow, each journey as a claim about its app, how to hand the result over, and each failure's choice between fixing the app and updating the test, with the one you would pick."
parent: Job
---
A JOURNEY is a small YAML file kept with an app, `journeys/<name>.yaml`:
a one-line `claim` (what a person can do) and the steps they take. The
App Concept's Journeys section says how one is written. Each journey plays
on a THROWAWAY copy of this strut — the apps it opens, their workflows,
test people, a fake camera and wallet — so nothing live is touched, and
pay, tasks and data are the copy's own.

Each journey is a CLAIM about its app, recorded when the app is
published: its `claim` is the claim, and playing it is the check. A play
is evidence about the version it played, so each claim has a status on
the app's live version: `supported` (its newest play passed), `refuted`
(it failed), `stale` (its newest play was of an earlier version: run the
tests again) or `unknown` (never played). Asked what an app's journeys
are, or whether they pass, without a run: hand over its claims (`{ kind:
"claims", app: "<name>", title }`), which show each one as it stands.

Tests of something that is not an app here: a Concept under this one says how.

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

It answers `{ mode, recorded, passed, failed, notPlayed, cost, apps }`:
`passed` and `failed` count this call's plays, and each of `apps` lists
its journeys as `{ journey, claim, status, verdict, walkthrough,
played?, notPlayed? }` — the status on the live version, where it stopped
(`verdict`), and the play's walkthrough, a frame per step.

Hand over each app's claims: an artifact `{ kind: "claims", app:
"<name>", title }` per app. It shows each journey's claim, its status and
its walkthrough, played in place. Do not list the walkthroughs again.

Nothing runs on its own and nothing waits on the result: a failure warns,
and never blocks a publish or going live.

## Reading the result

Say the count first ("5 passed, 1 failed") and what it cost. Then, for
each failure, its claim and its `verdict`: the step where it stopped,
what was expected and what was seen.

A journey with `notPlayed` said nothing about its app, and its claim
keeps the status it had. Say why:

- "free mode has no recorded answer": free mode had no recording for one
  of the app's model calls. Run that journey once in full mode.
- "not played (setup)": the throwaway strut or its browser did not start.
- "not played (live-data)": the live-data guard. A step in the app's
  closure keeps data at a fixed path outside strut (a database, a
  ledger), which a journey would reach on the live server. It is named
  with the path. That is a fix to the app's backend: keep the data under
  the data root (`ctx.dataRoot` in a step, `$STRUT_DATA_ROOT` in a
  script).

`recorded: false`: this server keeps no claims. The statuses are this
call's plays alone, nothing is kept, and there is no claims card: hand
over each failed journey's walkthrough instead (`{ kind: "walkthrough",
url: <its walkthrough>, title }`).

## Each failure: fix the app, or update the test

Every failure offers two choices. Offer both, and say which you would
pick and why:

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
