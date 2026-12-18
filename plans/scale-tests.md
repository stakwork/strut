# Scale tests: Jamie hammers a box and fixes what breaks

Status: **plan, 2026-12-16; items 1–6 built 2026-12-17** (see Progress). Written against strut `main` @
c8692ec0. Companion to `app-journeys.md` and `journey-claims.md` (the journey
file, its runner, its claims), which this reuses.

## The story

An admin is about to open their Stadeum to real people. Before that, from
their own Mac, they tell Jamie: *"Smash Book Scanner on dev.stadeum.ai: 40
people on each journey, ramp over 2 minutes, hold 10."*

Jamie says what it will run (which journeys, how many people, roughly what
the apps' model calls cost), and on a yes it starts. A page opens with 24
phone screens in an 8×3 grid, each one a real person's journey, live. Behind
each phone, up to 40 more people do the same journey without a screen.
Under the grid, the box's own vital signs move second by second.

When something gives (a call slows, people wait on each other, a query reads
every record, memory climbs), Jamie does not write a report. It names the
first wall, fixes it in a job (in strut, the package or the app, wherever the
cause is), waits until the fix is live on the box, and runs the same test
again. Then the next wall, until the goal holds: say, p95 under 1 s and no
errors at 960 people.

Afterwards everything the test people did is cleared, and nobody was paid.

## Rulings (Evan, 2026-12-16)

1. **The output is fixes, not a report.** Jamie finds the first wall, fixes
   it, runs again.
2. **What to catch:** the box's health every second, people needlessly
   waiting on each other (a queue of one, an `await` in a loop, a fixed
   delay), and graph queries (slow ones, and ones that read every record).
3. **24 visible phones, up to 40 replays behind each:** up to 960 people.
   Journeys are the scenario language; a strut app needs no custom harness.
4. **Start local.** Peel's strut on the person's Mac drives the Mac's Chrome
   and reaches the target over the peer link. It is built into strut (a
   seeded workflow and its steps), so a box can run it too later. The phones
   never run on the box under test: they would slow the thing being measured.
5. **Test the box itself, before it goes live.** The point is that a Stadeum
   tests its own infra before real users arrive, so there is nobody to
   protect and no copy box is needed (a copy would also carry the treasury's
   seed and every outside token). First target: dev.stadeum.ai.
6. **Test people are never paid, and what they did is cleared after.**
7. **A package clears its own data** (2026-12-17). It names a cleanup step
   in its manifest, and strut calls it with the test's people when the test
   is deleted.

## What is there today

- **Journeys** (`src/journeys/`): a user story per YAML file, played in a
  real browser with personas, fakes (camera, wallet, location) and a
  walkthrough (a frame per step). App journeys play on a throwaway copy of
  strut in this process; web journeys play any URL.
- **Journeys are claims**: each play is Evidence about one app version, so a
  play older than the live version is already known to be stale.
- **The look stream** (`GET /apps/look/stream`, `src/browser/look-stream.ts`):
  an app's page as JPEG frames over a WebSocket, sent only when the page
  paints, at most 5 a second.
- **Peers**: a peer credential reads every GET on the other box; a person's
  own link carries their role there.
- **The app monitor** (`src/apps/monitor.ts`): calls, errors, bytes and
  server time per app, version and step type, per minute.
- **Jobs** change code, open PRs and read CI.
- **The payer** (`src/payments/payer.ts`): the one thing that moves sats out,
  called by exactly three doors.

Missing: any per-second view of the box's health (`/health` reports almost
nothing), the calls a journey's page made (a play keeps its frames and the
model answers, not its calls), any notion of a test person, and a way past
the per-address limits for one test (1,200 `/public` calls a minute and 60
launches a minute per address, so 960 people from one Mac stop there).

## Work items

Items 1, 2–3 and 4–5 are independent; 6 needs them all; 7 needs 6.

### 1. The pulse: the box's health every second

`GET /health/pulse?since=<ms>` → `{ samples: [...] }`: the last 10 minutes,
one sample a second, kept in a ring in memory. Behind the one gate (admin
key, a person's session, or a peer credential), never open like `/health`.
The scale runner polls it each second through the peer link.

A sample:

| Field | What |
|---|---|
| `loop` | event-loop delay p50, p99, max (`perf_hooks.monitorEventLoopDelay`) |
| `memory` | heap used, heap limit, RSS, GC pause in the second |
| `cpu` | the process's CPU % |
| `http` | requests in flight, done by status class, p95 ms |
| `runs` | in flight, waiting for a slot (`STRUT_PUBLIC_RUNS_MAX`), wakes pending |
| `waits` | per named queue or lock: how many waited and for how long |
| `graph` | per query (its Cypher with values stripped, as a fingerprint): count, total ms, max ms; the slowest few in full with their plan |
| `refused` | budget refusals by kind (address, person's day, public runs full) |
| `models` | model calls in flight, p95 ms |
| `disk` | free bytes under `dataDir` |

- **Graph timing in one place:** `GraphEngine.query` and `tx`
  (`src/graph/engine.ts`) time every call on both backends. A query over
  200 ms is EXPLAINed once per fingerprint; a plan that scans a whole label
  (`NodeByLabelScan`, `AllNodesScan`) is flagged "reads every record".
- **Waits are named:** every place that makes people queue reports into one
  counter (`waited(name, ms)`): the package build's `oneAtATime`, the
  projector's, the public-run slots, the wake delay, Ladybug's write queue.
  A new queue reports too: that is the convention.
- Useful on its own: an admin (or Jamie) can read it on any normal day.

Where: `src/pulse.ts`, the route in `createStrut.ts`, `specs/API.md`,
docs/server.md.

### 2. A journey play keeps its calls

Every play records the `step_run` calls its page makes: from the page's
requests to `/mcp` and `/public/mcp`, so the same recorder works on a
throwaway copy and on a real box. Kept as `calls.json` beside the
walkthrough, on the same Evidence, so it belongs to that app version.

```json
{ "app": "book-scanner", "version": "v8", "journey": "scan-a-book", "untraced": 0,
  "calls": [
    { "t": 0,    "as": "new-worker", "app": "book-scanner", "type": "run/launch",
      "config": { "workflow": "book-isbn-lookup", "input": { "photo": { "blob": "calls-3f2a….txt" } } },
      "ms": 140, "ok": true, "bytes": 64 },
    { "t": 1200, "as": "new-worker", "app": "book-scanner", "type": "run/get",
      "config": { "workflow": "book-isbn-lookup", "runId": { "from": 0, "path": "runId" }, "wait": 5000 },
      "ms": 2900, "ok": true, "bytes": 1204 } ] }
```

Each call keeps `step_run`'s other arguments too: `app` by NAME (the page
sends this box's signed identity, which no other box takes), `public: true`
for a call on `/public/mcp`, and `input` when the page sent one (what
`{{ input.* }}` in the config is filled from), traced as `config` is.
`t` counts from when the first page opened; `bytes` is the call's own
answer, its message alone in a batch.

- **Values carried forward:** a value in a later call's config that first
  appeared in an earlier answer (a task id) is written as `{ from, path }`;
  the person's own id as `{ person: "actor" }`. Found at record time by
  matching values of 8 or more characters.
- **Untraced values** (in neither the journey file nor an earlier answer,
  such as an id only the throwaway copy had) are marked. A recording with
  any is not replayed as it is (item 6 records it again on the target).
- **Polling is kept**, with its timing: 40 open screens polling every 5 s is
  load too.
- Elsewhere: an app's claims can show what each journey costs the box
  ("42 calls, 1.2 MB").

Where: `src/journeys/` (the driver records; `result.ts` carries it),
docs/apps.md "JOURNEYS".

### 3. Replay a recording as new people

A light client, no browser: for each person, a fresh P-256 key, the real
sign-up (`GET /visitors/challenge`, sign, `POST /visitors/session` carrying
the test's token, item 4), then the recorded calls at the recorded pace,
values carried forward. Each call is timed and its end sorted: ok, refused
(and by which budget), step error, 5xx, timeout.

- Each call is sent with the TARGET's own identity for its `app` (a
  recording names the app; the identity the page carries on the target, its
  public view's for a `public` call), its `config` and its `input`, both
  with values carried forward.
- Up to 40 copies a journey, started across the ramp.
- Runs in the local strut's process through `ctx.services.http`.

Where: `src/scale/replay.ts`.

### 4. Test people

A **test** is a record on the target: `{ id, by, address, until, people }`.
Anyone who signs in carrying its token is one of its test people. Their ids
are ordinary (`p256:…`); the test lists them.

- **Never paid.** The payer's three doors (`POST /earnings/withdraw`, a
  `remote/buy-credit` proposal, a worker's `<package>/withdraw`) refuse a
  test person before the payer is called. Their earnings are still counted,
  so a journey's pay steps work and the test can say what would have been
  paid.
- **Cleared after.** `DELETE /tests/:id` (at the end of a run, or by the
  admin) removes what strut keeps for those people: their sessions, the runs
  they launched and their files, graph nodes they wrote, ledger and earnings
  rows, app state keyed by them, the monitor's call log. The admin's own
  apps, workflows and pages are untouched.
- **A package's own data** (its SQLite under the data root) is the package's
  to clear: a package names a step in its manifest that strut calls with the
  test's people when the test is deleted (ruling 7). A package that names
  none keeps its data, and the test's result says which packages those were.

Where: `src/tests.ts` (the record, the check), the payer's doors, the
cleanup; docs/security.md and docs/payments.md.

### 5. The test pass

An admin of the target starts a test (`POST /tests { minutes, address? }`),
directly or through their own peer link from their Mac, and gets its token.
While it lasts, requests carrying the token from that address skip the
per-address budgets, and its test people skip the per-person daily caps.
`STRUT_PUBLIC_RUNS_MAX` is not lifted: it is the box's real capacity, a wall
worth finding. The box's admins see a line while it runs: "Load test running
until 14:05". It ends at `until`, or when deleted.

Where: `src/tests.ts`, `src/public-routes.ts` and `src/visitors.ts` (the
budgets), the web UI's banner.

### 6. The scale run and the wall

**Step `app/scale`**:
`{ peer, journeys: [{ app, journey, copies }] (≤ 24, copies ≤ 40), ramp, hold, goal?: { p95Ms, errors } }`
→ `{ held, peak, journeys: [{ app, journey, people, p50, p95, errors: { <kind>: n } }], walls, pulse, cost }`.
**Workflow `scale`** (seeded, like `journeys`) wraps it.

1. Starts a test on the target (item 5), unless one is given.
2. For each journey: the newest recording of the target's live version. If
   there is none, it is stale, or it has untraced values, the tile's phone
   plays the journey on the target first and that play is the recording.
3. Each tile's phone plays its journey on the target in the Mac's Chrome, at
   phone size, again and again, while its copies (item 3) replay behind it.
   In a scale run `expect` still holds (a phone that can't see what it
   expects is an error under load); `check` and `judge` are skipped (the
   journeys' claims already say whether the app works).
4. The pulse (item 1) is read every second. The run ends after the hold, or
   early once the goal is clearly broken.
5. `walls`: the moments the numbers turned, each lined up with the pulse
   (which wait grew, which query, the loop, memory) and the slowest calls.
   Memory that does not come back down after the load stops is a wall too.
6. Deletes the test (item 4) unless told to keep it.

**The wall** is a page (`strut/scale`, opened from Jamie's job card): the
8×3 grid, each tile streamed like the look stream (JPEG on paint, at most 5
a second, 390×844) with its journey's people, p95 and errors, and the
pulse's lines under it. Scale pages have their own cap of 24, apart from
`BROWSER_SESSIONS_MAX`.

Where: `src/steps/lib/app/scale.ts`, `src/scale/`, `src/workflows/scale.yaml`,
`src/apps/scale/`, the stream beside `src/browser/look-stream.ts`; docs/apps.md
and docs/browser.md.

### 7. Jamie fixes

A Concept page, `Scale Tests` (beside `Journey Tests`): a posture, not a
recipe.

- Say what will run and what it costs before starting.
- Read a run's walls with the pulse and the slowest calls, then the code
  behind the first wall. Look for the patterns that make people wait or
  scale badly: an `await` in a loop over independent things, a queue of
  one, a fixed delay, a lock held across a network call, a call per item, a
  whole list rewritten to change one row, a lookup with no index.
- Fix it in a job, in the repo that owns the cause (strut, the package, the
  app). Wait until the fix is live on the target, then run the same test
  again.
- Stop when the goal holds, or when the person says so. Say what changed in
  numbers: "p95 4.2 s → 180 ms at 380 people; next wall at 900".

Where: `src/concepts/`; docs/knowledge.md.

## Progress

- **Item 1, the pulse: built (2026-12-17).** `src/pulse.ts`, `GET
  /health/pulse?since=<ms>` (specs/API.md §8.3), docs/server.md and
  docs/graph.md; tests in `src/pulse.test.ts`. As planned, with these
  differences:
  - Graph timing sits one layer below `GraphEngine.query`/`tx`: in
    `Bolt.run` and `txRows` (Neo4j) and every LadybugDB connection's
    statements, plus the model's own Cypher (`graph/query.ts`). Many
    statements never pass `GraphEngine.query` (the node and edge engines,
    the raw Neo4j modules), so the engine alone would miss them.
  - On a LadybugDB file only reads are EXPLAINed: a write's EXPLAIN on the
    read connection takes a write transaction and fails beside an open
    one. Ladybug's whole-table scan is `SCAN_NODE_TABLE` (every node is
    one table), flagged like Neo4j's `NodeByLabelScan`/`AllNodesScan`.
  - `runs` has no "waiting for a slot": a public run past
    `STRUT_PUBLIC_RUNS_MAX` is refused, not queued. It shows `public`
    against `publicMax`, and each refusal is `refused["public-runs.full"]`.
  - Waits named: `package-writes`, `projector`, `public-runs`,
    `public-tools` (the tools' admission, the same pattern as the runs'),
    `wake`, `ladybug-writes`. Refusals: `address.requests`,
    `address.launches`, `address.calls`, `file-link.requests`,
    `person.day`, `public-runs.full`, `public-tools.full`,
    `public-tools.address`, `item.day`.
  - Open question 3 (who reads the pulse) took its default: anyone the
    one gate lets through (the key, a person's session, a peer's
    credential), as item 1 says. Members and visitors are refused there.
  - First reading, on a stakwork pod's strut (LadybugDB): 40 clients on six
    admin read routes for 8 s gave about 105 requests a second, http p95
    about 900 ms, event loop p99 under 25 ms, CPU about 120 %, and about
    240 graph statements a second. The top fingerprint each second was the
    workflow-versions join (`VERSION_OF`), up to 390 ms each and flagged
    `readsEvery` (`SCAN_NODE_TABLE`): the first wall on that box is graph
    reads that scan every node.
- **Item 2, a journey play keeps its calls: built** (job bbd07451, branch
  `feature/journey-calls`). `src/journeys/calls.ts`; docs/apps.md "JOURNEY
  CALLS". Different from the plan:
  - The recorder wraps the fetch the host answers the page with
    (`StrutFetch`), not the browser's network. On a real box it records
    when the page is hosted with a fetch that reaches that box: item 6 hosts
    the target's app that way (over the peer link).
  - A value written in the app's own files (a workflow's name in its code)
    counts as traced, as one in the journey file does.
  - A value over 4096 characters (a photo's base64) is a file of its own
    beside `calls.json`, `{ blob: "calls-<hash>.txt" }`.
  - Only the caller's own id is `{ person: "actor" }`; another persona's id
    is traced only when an answer carried it.
  - A value the page makes itself (a time, a random id) is untraced, and
    stays so when played again on the target: items 3 and 6 decide how to
    treat those.
  - The claims card shows what a play cost the box as a line on its
    evidence ("The page made 42 calls, 1.2 MB.").
  - After review: each call keeps its `app` (by name: the replay builds the
    target's own identity from it, and a two-app journey says which app
    made which call), `public` for a call on `/public/mcp`, and its
    `input`, traced like `config`; `untraced` paths say which
    (`config.<path>`, `input.<path>`). `t` counts from when the first page
    opened, not from the copy's boot. A batch's calls each count their own
    answer's bytes.
- **Item 3, replay a recording as new people: built** (job 4a01585e,
  branch `feature/journey-replay`). `src/scale/replay.ts`; docs/apps.md
  "JOURNEY REPLAY"; tests in `src/scale/replay.test.ts`. Different from the
  plan:
  - `calls.json` says where it was recorded: `recordedOn`, `copy` or a
    box's origin (every play is `copy` until item 6 records on the
    target). A copy's recording, or another box's, with untraced values is
    refused naming the paths (`calls.<i>.config.<path>`). One recorded on
    the target gives each person a fresh value of the same shape for each
    untraced one: a UUID gets a new UUID, an ISO time gets now, anything
    else is sent as recorded.
  - The test token is an optional setting, sent as `x-strut-test` on every
    request (sign-up included). Item 4 names the header it reads. Without
    a token the per-address budgets hold.
  - Refusals are named by the pulse's kinds, read off the words each
    budget answers with (`refusalOf`), since a refusal inside `step_run`
    comes back as the step's error text, not a status. A sign-up refused
    by the address's budget is now counted in the pulse as
    `address.requests` (it was not before).
  - Two ends beside the plan's five: `unreachable` (no answer at all) and
    `skipped` (a call whose carried answer never came, or whose person
    never signed up). `step` also covers a door that said no for another
    reason (401, 404).
  - Calls go at their recorded `t` whether or not an earlier one has
    answered; a call waits only for the answers it carries. Public pages'
    identities are read before anyone starts, so no one waits on them.
  - p50 and p95 are over the calls that ended `ok`.
  - `createStrut({ publicRequestsPerMinute })` sets the per-address budget,
    so a test can meet it.
  - Open: a call that is not `public` (a member's page on `/mcp`) needs
    the app's own page, read with the person's session. A person who just
    signed up with a key is a visitor, not a member, so the target refuses
    it and the call ends `step`. Recordings of member journeys need test
    people who are members (item 4) before they can be replayed.
- **Item 4, test people: built** (job 5d5936d6, branch
  `feature/test-people`). `src/tests.ts`, `src/test-cleanup.ts`,
  `POST /tests`, `GET /tests`, `DELETE /tests/:id` (specs/API.md §8.4);
  docs/security.md "Load tests", docs/payments.md "Test people are never
  paid"; tests in `src/tests.test.ts` and `src/test-people.test.ts`.
  Different from the plan:
  - The record is a file (`<dataDir>/tests.json`), not the graph: nothing
    reads it but strut, and the payer's doors ask it synchronously. The
    token is kept only as its hash.
  - Only a person this box has NEVER SEEN becomes a test person (the plan
    said anyone who signs in with the token). "Seen" is a new `seen` table
    in people.db, written at every visitor sign-in from this release on,
    plus a name, a linked account or earnings: indexed lookups, never the
    graph (a test token only signs up fresh keys). A visitor who signed in
    before this release and left nothing in those is not known.
  - A sign-up never queues (review, 2026-12-17): `known` first, then one
    synchronous check-and-add, so 200 at once all land, none twice.
    `tests.json` is written at most one write in flight and one behind it
    with the latest state, and the sign-in does not wait on it.
  - The payer has more callers than the plan's three doors: `/visitors/
    withdraw` (a browser key's payout, into `payouts.pay`), the payout's
    own sends (`withdrawals.keysend` / `payout`) and the staff's Sphinx
    invites. docs/payments.md lists each and why it is covered.
  - Sessions are signed tokens, so "removing" them is refusing them: a
    cleared person's sessions started before the delete get 401 for 30
    days (a visitor session's life). Signing in again works.
  - The ledger's tables refuse deletes by trigger. `forgetWorkers` is the
    one delete it takes: the triggers stand down inside its transaction and
    are restored before it commits. An owner account's charges for a test
    person's answers stay (the owner's books): item 5 decides whether a
    test's answers should charge an owner at all.
  - A package's cleanup step is `provides.cleanup: <step>` in `strut.yaml`,
    called with `{ people }`; it may answer `{ cleared: n }`. DELETE answers
    `kept`: every installed package that names none. A cleanup step that
    fails answers 502 and keeps the test, so the same DELETE runs again; a
    run still going is cancelled and the DELETE answers 409 until it ended.
  - What a test person creates in the graph is RECORDED AS IT IS WRITTEN
    (review, 2026-12-17): the node and edge writers tell a listener of each
    node or edge a write creates for a caller (`src/graph/written.ts`), and
    the test appends its people's, one line each, to
    `<dataDir>/tests-wrote.jsonl` (re-review: never in `tests.json`, whose
    whole rewrite on every graph write would be event-loop delay the test
    made itself). The file is read only at DELETE, which drops the deleted
    test's people's lines. DELETE erases
    those nodes with their edges and deletes those edges, on Neo4j as on
    LadybugDB, whatever the type: Neo4j keeps `created_by` only on
    `OWN_CREATED_BY` types. No schema change. An upsert onto someone
    else's node finds it and is never recorded.
  - Not cleared (docs/security.md lists why): a run's proposals and jobs, an
    app made here's own SQLite (closed to visitors), and a node an AGENT in
    a test person's run wrote (an agent's tool call stamps its workflow's
    name, not the person).
  - Item 3's open point stands: test people are visitors (ruled for v1), so
    a recording of a member's journey still cannot be replayed.
- **Item 5, the test pass: built** (job 13081cd9, branch
  `feature/test-pass`). `tests.passes(token, address)` in `src/tests.ts`;
  createStrut's `testPass(c)`, handed to `publicRoutes` (`passes`) and
  asked once per request at each door (the `/public` middleware, the
  launch and call routes, `overBudget` for the sign-in routes, `/visitors/
  lnurl` and `llms.txt`, the `/public/mcp` door and its agent tools);
  `pass?` on `PublicLaunchRequest`, `PublicCallRequest`, `ToolCall` and
  `PublicAgentOptions`; `createVisitorBudget(now, exempt)` with
  `inLiveTest` (a LIVE test's people: `isTestPerson` stays true after
  `until` for the payer, so the caps read their own); `budgetRefusal` in `src/pulse.ts`; the banner
  (`web/src/test-banner.ts`, `web/src/components/TestBanner.tsx`,
  `api.listTests`, `/tests` in the Vite proxy). Docs: docs/security.md
  "Load tests" (what the pass lifts, from which address, what it never
  lifts), docs/public.md (every budget names itself; the test pass),
  docs/web.md (the banner), docs/apps.md "JOURNEY REPLAY", specs/API.md
  §8.3, §8.4, §17.2 "Budgets" and the visitor limits. Tests:
  `src/test-pass.test.ts` (an in-process strut: each per-address budget
  passed from the test's address and met from another, with the pulse's
  counts equal to the answers' `budget` fields; DELETE restoring the
  budget; `public-runs.full` during a test; a visitor meeting `person.day`
  inside `step_run` and a test person not, through a replay; the name's
  way back from a step), `src/tests.test.ts` (`passes`: address, token,
  `until`, delete), `src/scale/replay.test.ts` (`sortHttp` by the field; a
  budget met, then lifted by a token), `src/visitors.test.ts`,
  `src/public-runs.test.ts`, `src/public-tools.test.ts` (`budget` on each
  refusal; a pass lifts the share in flight, not the server's limit nor
  the daily cap), `web/src/test-banner.test.ts`. Different from the plan
  or the brief:
  - `POST /tests` with no `address` takes the POST's own (`visitorAddress`);
    one given is stored as `plainAddress` reads it. A test made before
    this release has no address and passes nobody.
  - A request that passes is not counted against its address's budget at
    all, so the address's own requests without the token still have
    their whole minute. Tool calls in flight under the pass are still
    recorded with the address, so they count against a call from the same
    address WITHOUT the token.
  - Refusals carry `budget` beside `error` (and `code`). Inside `step_run`
    the name rides the error result's `structuredContent.budget`. For a
    launch refused by the doors, that meant the runner keeping a thrown
    error's `budget` on the run's `error` (`RunResult.error.budget`, and
    `RunStepResult`'s): a step's error was only `{ message, stack }`
    before. `visitor.refusal` may answer a `BudgetRefusal`, and
    `peerPages.refusal` answers one.
  - `REFUSALS` and `refusalOf` are gone from `src/scale/replay.ts`: it reads
    the JSON body's `budget`, or the JSON-RPC result's
    `structuredContent.budget`; a 429 naming none is `refused`, and words
    name nothing.
  - The sign-in routes' 429 keeps its words (`too many requests from this
    address: try again in a minute`) and adds `budget`; `llms.txt`'s is
    the door's `{ error, budget }`; `/visitors/lnurl` keeps LUD-04's
    `{ status, reason }` and adds `budget`. `PublicDoors.overBudget` now
    answers the refusal (counted) or null, not a boolean.
  - The banner is in the shell's topbar, between the title and the
    actions; it is not on the apps page (`?apps=1`) or a solo page. It
    reads `GET /tests` (unchanged: every test, live or ended) and shows
    the LATEST live `until`; on 403 it stops asking. There is no web
    component test harness here, so `testBannerLine(tests, now)` is
    tested and the component is not.
  - Item 4's open point (whether a test's answers should charge an owner
    at all) was not changed: an owner account's charges for a test
    person's answers stand, as any launch's. docs/security.md says so.
  - Item 3's open point stands (test people are visitors).
- **Item 6, the scale run and the wall: built** (branch
  `feature/scale-run`). `src/scale/run.ts` (`runScale`: the plan, the
  test, the recordings, the load, the pulse, the walls), `phone.ts` (a
  tile's phone), `target.ts` (the box, over the link and at its own
  address), `walls.ts` (the seconds, the goal, the walls, pure),
  `live.ts` (the wall, in memory), `scale.ts` (`ctx.services.scale`),
  `seed.ts`; the steps `app/scale` and `app/scale-wall`; the seeded
  workflow `scale` (`src/workflows/scale.yaml`) and app `strut/scale`
  (`src/apps/scale/`); BrowserService's scale pages (`holdScalePage`,
  `SCALE_PAGES_MAX` 24), `screencast` and `hostApp { visitor }`. Docs:
  docs/apps.md "SCALE RUN" and `src/apps/scale/`, docs/browser.md
  "Scale pages". Tests: `src/scale/run.test.ts` (two struts in one
  process, the target over HTTP on 127.0.0.1, peered), `walls.test.ts`,
  `live.test.ts`. Different from the plan or the brief:
  - `ramp` and `hold` are seconds. The answer adds `stopped` (why it
    ended early), each journey's `version`, `recording` (`target`, `kept`
    or `played`), `plays`, `calls`, `phone` and `failed`, the `test` (its
    id, and `deleted`, `kept` or the DELETE's error) and `wall`, the page
    as a job hands it on (`{ kind: "app", app: "strut/scale", input:
    { run } }`). No test can be handed in: the run always makes its own.
  - Every play, a phone's and a copy's, is new test people (a copy plays
    again at about the recorded pace until the hold ends): the same person
    playing again would meet what they did the first time.
  - Starts are JITTERED: copy k of n at a random point in its slot of the
    ramp, each repeat up to a tenth of its pace early or late, the phones
    within the first 5 s. Evenly spaced and on the recorded clock, every
    journey's copies started together and stayed in lockstep: bursts no
    real crowd makes.
  - A tile clicked is FOCUSED: full height on the left of the grid,
    clicked again it is not, another clicked takes its place. The page
    says so in its reads (`viewer`, `focus`), and the tile's phone streams
    at full size while any page reading has it focused (`resize` on the
    screencast), so the big one is sharp, not a half-size frame blown up.
  - The wall is on the JOB's card from the moment the test is up: a run
    under a job sends it `job.update { kind: "app" }` with the wall's app
    and input, and Jamie's card draws a live page as a row that opens it.
    The run's answer lists the wall among its deliverables (`artifacts`),
    so the card keeps it once the run has ended. It is code, not item 7's
    page: opening the wall is not something Jamie should have to
    remember. With no job, the wall opens with the run's id (`input:
    { run }`), known when the run starts.
  - Scale runs are OFF by default (`STRUT_SCALE=1`, `createStrut({ scale
    })`), and desktop.js turns them on: the ruling's "start local". A box
    seeds neither the workflow nor the wall, and `app/scale` refuses
    there. The box under test needs none of it: what it answers (the test
    pass, the pulse, its public view and claims) is already on every box.
    A box that should run them later sets the variable.
  - Member personas are `admin` and `reviewer` (the copy's box people);
    a journey of an app not in the target's public view, or that opens
    one, is refused too. The view's apps are read from `GET /public-view`
    over the link: `/public/*` counts against the address's budget, which
    the run's own load spends, and the plan step hit it in the tests.
  - A play on a throwaway copy is a MEMBER's page (`/mcp`), so its
    `calls.json` is never replayable by visitors: in practice the first
    scale run of a journey records it on the target. That recording is
    kept HERE (`<dataDir>/scale/recordings/<host>/<app>/<version>/
    <journey>/`), since the target keeps only its own plays; the next run
    on the same version uses it (`kept`). The target's newest play is
    still read first, for when a box's plays are visitors'.
  - The phone hosts the TARGET's own UI (its document and assets), every
    request of the page sent there by `targetFetch`, rather than this
    strut's UI with `from=`: the page's calls then go through the fetch
    the recorder wraps, as a copy's do, and carry the token. The
    visitor's session is put in the page's storage before the UI loads.
  - A journey's `seed:` is not applied on the target: a scale run plays
    the box's real data.
  - The tiles reach the wall through `app/scale-wall`, a read that waits
    for a newer frame, not a socket: an app's page connects nowhere
    (`connect-src data: blob:`). The frames are the screencast's at half
    the phone's size, at most 5 a second at the source (`frameThrottle`,
    which a look that streams now shares).
  - The estimate's `cost` is plays × each journey's last play's `cost`, a
    new field of `calls.json` (`Recorder.appCost`: the apps' model calls
    in the play, real in full mode or as recorded in free mode). A play on
    the target counts none (the model calls are the box's), so a journey
    only ever recorded there is listed under `cost.unknown`.
  - A cancelled run stops its load, deletes its test and ends cancelled
    (`ctx.control`). The pulse is read for 30 s after the load
    (`COOL_MS`) so memory that does not come back down is seen.
  - A live suite plays a phone in a real Chrome (`npm run test:scale`,
    `src/scale/scale.live.test.ts`: the target's own UI through the
    route, recorded there, copies past a 30-a-minute budget under the
    pass, the tile's frames on the wall). It caught two things the
    stand-in could not: Chrome sends a screencast frame only when the
    page paints, and a short journey's page closes before it paints
    again, so a cast now sends the page as it is when it starts and its
    last look when it closes; and a fresh browser-key visitor gets the
    host's first-visit card ("Saved on this browser only") over the app,
    where a journey's steps look, so a phone's person has it dismissed in
    the page's storage, as a returning visitor would.

## Not in v1

- Copy boxes (a box restored from another's backup): not needed before
  go-live (ruling 5).
- Phones on Stadeum (browser-only boxes, more phones, more addresses).
- Destructive tests while the load holds (stop Neo4j, fill the disk):
  allowed before go-live, but later.
- "Holds 960 people" as a claim about the app.

## Open questions

1. **The apps' real model calls.** 960 people means 960 times each journey's
   model cost, on the target's keys. Jamie states the estimate (journeys
   already count a play's cost); is that enough, or should test people's
   model calls be answered from the recordings?
2. **Who may read the pulse.** Any credential that passes the gate, or
   admins and peers only?
