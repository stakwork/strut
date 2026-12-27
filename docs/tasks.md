# Human steps, the package that answers them, and Support

People as a step of a workflow: the `human` step, the package that answers
it, the strut services that package builds on (payouts, invites, the pay
door), and Support.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

Strut keeps no task store of its own (it kept one, `src/tasks/`, with the
`task/*`, `grade/*` and most `staff/*` steps and the `strut/tasks` app,
until 2026-12: plans/retire-task-store.md). WORK BY PEOPLE IS A PACKAGE'S:
the one installed package that answers the `human` step
(`provides.human`, below) holds the kinds of work, the tasks, the workers
and their grants, and ships the two pages, a worker's and an admin's. The
admin's page is the box's WORKERS APP (`workers: true` on an installed
package's `admin: true` app, `src/apps/workers-app.ts`), where Support's
tables live. What strut does for that package is below: it asks it, wakes
the runs it answers, pays what it books, invites who it invites, and signs
its people in.

**An admin asks the assistant** (plans/admin-asks-assistant.md,
`src/admin-asks-assistant.test.ts`; 2026-12-13). The package brings the
assistant no tool. Its Concept page names its own steps, and the assistant
runs them BY NAME with `meta/run-step`, in its turn (docs/jobs.md
"A step by name, in the turn"): a read answers at once, a step that
declares `approver` becomes a card (docs/builder.md, run-step). The
package's admin-only step asks strut who its person is with `isAdmin(ctx)`,
exported from `"strut"` (docs/security.md): a page's own mark
(`ctx.app.admin`) says nothing in a job's run, which carries no page.

## Key concepts

- **The `human` step** (`src/steps/core/human.ts`). A workflow's step that
  asks a PERSON and waits: `task` (the kind of work, by name), `show`,
  `files`, `withinHours`, `copies`. It hands the ask to the package that
  answers `human` on this server and parks the run until that package
  wakes it. It fails at once, saying why, in three cases: no package
  answers here (`no_provider:`), the package holds no kind of work of that
  name (`unknown_type:`), and the run may not ask a person
  (`park_refused:`: a single-step run, an agent's tool call, a run anyone
  may start, a run another strut launched with no person's credential, and
  the runs either started). A run anyone may start never waits
  (src/runner.ts), so the public view takes no workflow that reaches a
  `human` step (src/public-runnable.ts). The step's limits (`FILES_MAX`,
  `WITHIN_HOURS_MAX`, `COPIES_MAX`) are in src/human-provider.ts. A settled
  answer's `pay.usd` is marked as the step's cost.
- **A package answers `human`** (`src/human-provider.ts`,
  `src/human-provider.test.ts`). A package that names `provides.human` in
  its `strut.yaml` — `ask`, `settled` and, optionally, `cancel` and
  `declare`, each a step of its own — is handed every `human` step's ask.
  `ask` gets the step's config and its place in the run (`task`, `show`,
  `files`, `withinHours`, `copies`, `workflow`, `runId`, `path`, `job`)
  each time the step runs, at first and after every wake, so it finds the
  ask it made by `workflow`, `runId` and `path`, and answers
  `{ status: "open", id }` (the run parks on `human:<package>:<id>`),
  `{ status: "settled", output }` (the step's output: `answer`, `by`,
  `task`, and `pay`, `answers`, `attachments`) or `{ status: "none" }` (not
  a kind of work of its own: the step fails `unknown_type:`). A throw fails
  the step with the package's message, so `onError` runs. When an ask
  leaves `open`, the package's own step wakes the run with
  `ctx.services.parking.wake(workflow, runId)`; strut asks `settled { id }`
  (answer `{ settled }`) right after a park and for every waiting run at
  boot, so a wake a restart lost happens then, and tells
  `cancel { id, workflow, runId }` when a waiting run is cancelled, or a
  live one whose `human` step had parked (beside a branch still running:
  docs/engine.md "Parked runs"). The steps run behind the package's own
  fence, in its package: `ask` as the run's person with the run's bag,
  `settled` and `cancel` as one step run of the server's own, kept nowhere.
  One package answers on a box (`boxHumanProvider`, read after every
  package write as the git hosts are; a second one's install is `409`,
  `humanProviderProblems`).
- **The kinds of work an app declares** (`tasks:` in app.yaml;
  `packageTaskProblems`, `declareToPackage` in src/human-provider.ts). A
  worker's page names the package whose work it is (`worker:
  <publisher>/<name>`), and the kinds of work it declares are handed to
  that package's `declare` step at every publish (`{ app, title, tasks }`,
  answer `{ created, changed }`, its throw refusing the publish). An app
  that declares `tasks:` and names no package, or one that does not answer
  `human` here or takes no declarations, does not build. A page that
  grants a `task/*` step is one written for the old store and does not
  build either (src/apps/apps.ts). A journey's `seed.task_types` go the
  same way: to the package that answers `human` on the copy
  (`provides.journey`, src/journeys/copy.ts), and a journey that names any
  with no such package in reach does not open.
- **A package's worker steps** (`provides.worker`, src/packages/,
  docs/packages.md; `src/packages/worker-steps.test.ts`). A step the
  package lists there, `worker: true`, runs on a signed-in visitor's call
  from a worker's page with the server's services behind the package's
  fence, plus the caller's own doors: their PAYOUTS DOOR
  (`ctx.services.payouts`) and the Sphinx address their session carries
  (`WORKER_ADDRESS`, src/payments/payouts.ts; createStrut's
  `workerServicesOf`). The kit's worker hooks (`useTask`, `useWorker`,
  `useKept`, …) call `<package>/<job>` for the package the page names
  (`<meta name="strut-worker">`); a page that names none has no worker
  steps and a hook throws `no_worker:` (kit/src/folds/worker-steps.ts).
- **Work a person starts** (`HumanStart`, `HumanStarts`, `firstAsk`, src/human-provider.ts;
  2026-12-12). Some work begins with the worker (a document in front of
  them to scan), and its workflow's first step asks them for it. The
  package that answers `human` holds `ctx.services.humanStart`, which its
  fence binds from the server's own `humanStarts` (on the shared bag, taken
  off every package step's) to the package and the call's person; on a
  journey's copy, which runs the server's registry, that is the copy's own,
  so the run starts there. Its step
  called by that person starts a run of such a workflow with
  `start({ workflow, task, key? })`, AS THE WORKFLOW'S OWNER (actor and
  principal: its owner, else the publisher of its active version, as
  strut's own standing launches bill), never the worker. Only a workflow
  whose first step is the `human` step of `task`, waiting on nothing, with
  every other step waiting on it (`firstAsk`): a person's call starts
  nothing but the ask they answer, and pays for nothing before they hand
  it in. It answers `{ workflow, runId, path }`, the ask the run will
  make, so the package hands that task to the person who started it; `key`
  dedupes in flight as `run/launch`'s does. Refused (`human_start_fenced:`)
  for a package that no longer answers `human` here and a call with no
  person; `not_started_by_a_person:` for any other workflow. Before it, a
  package kept one task of such work waiting, started by the admin, each
  taken one putting out the next a second later: one person at a time.
- **Old Tasks links** (`src/apps/tasks-link.ts`, `boxWorkerPage`). Links to
  the page strut once shipped (`strut/tasks`, and `strut/worker` before it:
  `src/apps/renamed.ts`) are on invites sent before and saved in Peel. They
  open the box's worker page: the public app of the package that answers
  `human` whose app.yaml says `worker: <that package>`, the first by name
  (`standIn` on the public routes and the public view's door). A boot
  deletes a `strut/tasks` app a box still has and takes it out of the
  public view. Tested in src/packages/worker-steps.test.ts.
- **Levels** (plans/worker-progress.md; `src/payments/levels.ts`, the
  ledger's `payeeEarned`). A person's XP is everything they ever earned
  here, in whole sats: accepted pay less what was taken back (a held
  earning counts; a payout never lowers it; an invite's starting sats are
  not pay). Their LEVEL is a threshold on it (`LEVEL_SATS`, `levelOf`).
  Their payouts door's `view()` answers `xp { sats, level, fromSats,
  toSats? }` wherever the server has a ledger, and a package's worker page
  shows it (docs/apps.md, `LevelCard`). Shown, never a grant.
- **Withdraw** (`src/payments/payouts.ts`, `src/payments/payout-routes.ts`,
  `src/payments/payout-routes.test.ts`, `payouts-door.test.ts`). A worker
  withdraws what passed its hold: the page asks for an AMOUNT, through its
  package's withdraw step, and strut keysends it to the Sphinx address the
  worker's SESSION carries — never sent by the page — through the payer's
  THIRD DOOR, with nobody's yes per payment. The step reaches it through
  the caller's own PAYOUTS DOOR on that call's bag (`ctx.services.payouts`,
  `payouts.of(actor, address)`: `view()` is the ledger's balance, `payout`,
  `xp` and `rate`; `withdraw({ msat })` the payout), bound to them and that
  address and taking no invoice. Checks, in order: an address whose pubkey
  is the actor's root key (`no_address`), the switch (off until an admin
  turns it on), a wallet that can keysend, solvency (the wallet holds what
  every worker is owed), then the ledger's reserve — the minimum (1,000
  sats), one payout on its way per worker, the amount and its fee cap in
  what is withdrawable, the worker's and the server's UTC day (1,000,000
  and 10,000,000 sats). The worker pays the routing fee, at most its cap;
  the payout leaves their balance when it is RESERVED. A payout still
  pending a day after it was sent is stale and is cancelled: the minute's
  check asks the daemon once (`POST /keysend/:id/cancel`) and reads it
  from then on; cancelled, it fails and the reserve goes back with
  nobody's yes. Only when the wallet cannot cancel does it wait for staff
  (`paid` with the fee they give, or `drop`, which gives the reserve
  back). AN ADMIN'S SIDE is four routes, full scope only: `GET
  /tasks/payouts`, `PUT /tasks/payouts/settings`, `POST
  /tasks/payouts/:key/read` and `…/resolve` (their paths kept from the
  store's routes file, where they were defined until 2026-12). The box's
  Workers app reaches them through the `staff/payouts`,
  `staff/save-payouts`, `staff/payout-read` and `staff/payout-resolve`
  steps and the staff door (`STAFF_ROUTES`, src/steps/lib/_admin-door.ts):
  only an admin's page shown to an admin. A `sphinx` sign-in keeps the
  address (`keptSphinxAddress`, src/visitors.ts) when its pubkey is the
  key that signed; any other sign-in has none, and a withdrawal answers
  `no_address`. To try it locally without a mixer: docs/running.md,
  "Payments locally".
- **Withdraw with no Sphinx address** (`plans/browser-workers.md`, ruled
  2026-12-03; `toInvoice` in src/payments/payouts.ts, `payout` in
  withdrawals.ts, src/payments/lightning-address.ts, `POST
  /visitors/withdraw` in createStrut, `src/payments/browser-withdraw.test.ts`).
  A worker who signed in with their BROWSER's own key (`key`, an actor
  `p256:<hex>`) withdraws to any Lightning wallet. The page still calls
  its package's `withdraw { msat }` and names no destination: its HOST page answers
  that call with a sheet of its own (docs/web.md, WithdrawSheet), which
  takes a Lightning address or an invoice and posts it to `POST
  /visitors/withdraw`, signed by the key that signed the worker in over a
  fresh visitor challenge (`payoutMessage`: `strut-payout:<challenge>:<invoice>`,
  or `…:<address>:<msat>`). The session says who; the signature says the
  key's holder asked for this destination, so a stolen token moves no
  money. Only a `p256:` actor passes (`browserKeyOf`); a Sphinx sign-in
  keeps its keysend.
  What differs from the keysend, in `pay`: the amount is the INVOICE's (one
  with no amount, or run out, is `bad_invoice`); the wallet need only pay
  an invoice, so an NWC wallet can; the payout's `key` is the invoice's
  PAYMENT HASH, so one invoice is one payout (a second use, by anyone,
  after a failure too, or one an admin's Withdraw paid, is `bad_invoice`);
  the row's `address` is what the worker gave, the invoice or the Lightning
  address; and the send is `withdrawals.payout`, kept on file and read as an
  invoice's send is, with the keysend's two hooks. There is no cancel: past
  its invoice's expiry plus the margin (`STALE_AFTER_EXPIRY_MS`) it is
  stale, read no more, and waits for staff (`payouts.list`'s `stale` reads
  the pending list for it). A person's drop gives the reserve back, so one
  dropped that settles later was paid twice, as an admin's is. A read of a
  failed invoice sends it again while the invoice lasts, as the daemon does.
  A LIGHTNING ADDRESS (`name@wallet.com`, LUD-16 over LUD-06) is asked for
  an invoice through `guardedHttp` (no private address), and only after
  their payouts door says this worker may withdraw that amount now; the invoice must
  be for exactly the amount and carry the hash of the metadata the address
  gave (`bad_address` otherwise). The door's `payout.to` is `"lightning"`
  for such a worker, and `on` needs only the switch and a wallet.
- **Invites** (`src/payments/invites.ts`, `src/payments/package-invites.ts`;
  `invites.test.ts`, `package-invites.test.ts`). The invite as a way in is
  strut's: the link, the person's account and sign-in, the starting sats,
  cancelling, and who came in by it. What an invite is FOR is its maker's,
  a package that asks for the invite door (`requires.invites`,
  `ctx.services.invites`: `create`, `list`, `cancel` on an admin's call
  from the package's own page, or a customer's for their own; `take` on a
  person's). A SPHINX invite is the daemon's, through the payer; its link
  is `/public/join#…&a=<the app's URL>`, and the first person whose call
  hands the package its token takes it, for good. A WEB invite
  (`peel: false`) is strut's own: its short link (`/public/i/<code>`)
  redirects to the app with `invite_code`, the page signs in with the
  browser's own key (`POST /visitors/session`), and every browser that
  opens the link is the same person, whose keys sign their withdrawals,
  until it is revoked. The notes strut keeps of each invite (who made it,
  the app it opens, who took it, a web invite's keys) are in
  `<dataDir>/tasks/invites.json`, where they have always been: that file
  is in use, whatever else is in the folder. OLD INVITES, made by no
  package while strut kept a task store, count as the box's human-provider
  package's (`strutOwn`): its admin lists and cancels them, and a person
  who opens one comes in by it on the package's page. Their notes name
  the old Tasks page, whose links open the box's worker page (above).
- **Support: the staff's chat with workers** (`plans/support-chat.md`;
  rebuilt as an app by `plans/people-and-hosts.md` §4, §5, item 5; specs/API.md
  §22 "Support"). Workers DM the treasury daemon's account, "Support", from
  Peel; staff answer from the Workers app's Support tab. Support has NO
  service and no route: its tables are the Workers app's own SQLite (its
  `db/001-support.sql`; the test package's in
  `src/apps/__fixtures__/workers-package/`: `conversations` keyed by the
  worker's pubkey, with the worker's actor `secp:` + the pubkey without its
  first byte, `seen_key`, `status`, `assignee`, `welcome_due`,
  `welcomed_at`; `messages` keyed by strut's own `key`, unique by Sphinx
  `id` and by `client_id` for Support's own sends, with the daemon's `seq`
  last applied; `files`, a message's bytes; `settings`, one row, with a
  trigger that keeps `welcome_since`, ruling 8). The DAEMON pushes each DM
  record to `support/receive` through the Workers app's `hosts: { sphinx: {
  steps: [support/receive], unlinked: true } }` (`plans/people-and-hosts.md`
  §3), as the contact the record is about; the sender's name comes on
  `x-strut-account-name` (§1). It keeps a batch of one contact's records
  in one transaction (a savepoint each: one that cannot be kept is
  skipped and named, never the call; one kept before changes nothing;
  an older `seq` never undoes a newer), reopens a conversation a worker
  writes to again, marks a welcome due for a `contact` record newer than
  `welcome_since`, tells the app's channel `support`, and starts
  `support-outbox` (`src/workflows/system/support-outbox/`, one step,
  `support/send-due`, launched with `key` so one runs at a time) while a
  welcome is due. The PAGE reads with SQL (`useSql`; lib/support.ts), reads
  again on the channel and every 30 s, and writes its own columns with SQL
  (seen — only when something is unread, since each write is a kept
  `step:sqlite/exec` run —, done, taken through `:actor`, the welcome,
  payout lines). The tools that touch the daemon (`src/steps/lib/support/`,
  `_shared.ts` beside them): `support/send` (kept as `sending`, sent, kept
  as answered; Retry sends a failed one, or one stuck `sending` a minute
  with no id, under its id), `support/delete`, `support/file` (3 MB
  pieces; when a worker's file is not kept in SQLite — e.g. over the 25 MiB
  inline-push cap — falls back to fetching it on demand from the daemon's
  `GET /dm/:id/file` up to 100 MiB via `sphinx.file`, cached transiently in
  memory across piece reads), `support/set-photo`, `support/send-due`. They send through the
  `sphinx` capability (src/payments/sphinx-dm.ts over the message token):
  on an admin first-party page's bag (`adminServices`), on an installed
  package's own Workers app's (`packageAdminServices`, `workers: true`
  alone), and on a run the box's Workers app launched (`sendsAsSupport` in
  `launchDetached`), nowhere else; never on a package's own step unless
  its package says `requires.sphinx: true` (the fence, below). PAYOUT
  LINES: the withdrawals' `paid` hook calls `payoutLine` with the Workers
  app's database and the capability, while that database holds Support's
  tables as strut's steps write them (`strutSupportDb`; the welcome too). THE WORKERS APP (src/apps/workers-app.ts)
  is where Support lives: an installed package's `admin: true` app whose
  manifest says `workers: true`. On a box that ran strut's own
  `strut/workers` (until 2026-12), a boot deletes that app's record alone,
  and the package's install moves its database (Support's tables) and
  viewers' state into the package's app before its own migrations run.
  The same holds from one package's Workers app to another's: the install
  of one that comes first by name takes the database (Support's history,
  the customers) and viewers' state of the Workers app it replaces, and
  the old package is then uninstalled by hand (docs/apps.md). The
  daemon's push names `strut/staff` (its name before 2026-11-25) or
  `strut/workers`; the host door's `host.app` (createStrut `hostAppName`)
  maps either to the Workers app. A worker who already had Peel never adds
  Support (Peel ignores an invite on an account it has; a Share link
  carries none), so no key exchange marks their welcome due, and none is
  sent: the welcome by address that strut's own task store sent such a
  worker went with the store. Support as first built kept its files in
  `<dataDir>/support/`, which a boot deletes (ruling 7). Tested by src/apps/support.test.ts (a strut on a
  port, the stand-in daemon pushing to it).
- **A package's own steps as Support** (2026-12-10, the second seam of
  moving the work by people out of strut; docs/security.md "A package's steps
  sending as Support"). So that strut's `support/*` steps and its two
  Support hooks can be deleted once the package runs, a package may be
  Support itself. Three pieces, none naming a task or a worker: (1) its
  `strut.yaml` says `requires.sphinx: true` (shown at install), and its
  OWN steps then hold `ctx.services.sphinx` where strut's `support/*`
  steps do — an admin's call from its own Workers app, a run that app
  launched — when the call or run is for one of its own apps and the step
  is not an agent's tool (src/packages/fence.ts `keepsSphinx`); (2) the
  daemon's push, which always names `support/receive` on `strut/workers`,
  runs the Workers app's package's OWN `support/receive` when it ships
  one (the app door resolves a step package-first, as `runStep` does,
  src/apps/tools.ts), else strut's; the push's bag holds no `sphinx`, as
  before, so the package's step starts a run for its app
  (`runs.launch`, which carries its app) to send; (3) `on: [{ event:
  payout.paid, workflow }]` runs the package's workflow for each worker's
  payout paid, with `{ event, key, worker, msat }`, as the workflow's
  owner and for the box's Workers app when that is the package's, so it
  holds `sphinx` and the app's database and writes its own line
  (src/packages/on.ts, docs/packages.md). No event for the welcome: that
  is the package's own business once it owns the workers. Strut's
  `support/*` and `payoutLine` are unchanged for a Workers app with
  Support's tables and skip one without them. Tested by src/apps/support-package.test.ts (the test package
  `__fixtures__/support-package/`, `acme/desk`; a strut on a port, the
  stand-in daemon pushing to it): the push reaches its own
  `support/receive` and its welcome run sends; an admin's call of its own
  step sends and a member's is refused; a paid payout runs its
  `payout-line` for its app, which sends.
- **Customers' accounts** (`src/payments/accounts.ts`, `deposits.ts`, the
  pay door's `payer`, `account`, `accounts`, `hold` and `release` in
  `src/payments/package-pay.ts`). A customer is a member with an account
  in the ledger under their own id (`isCustomer`). A package charges one
  with `payer` on `book` and `adjust`, and sets pay aside with `hold`. The
  steps and routes that opened an account, credited it by hand and took a
  customer's own deposit were the task store's and went with it: nothing
  in strut opens an account now, until the pay door gains those calls
  (plans/retire-task-store.md, "After this plan").

## Files

### `src/human-provider.ts`

Who answers the `human` step: `provides.human`, the ask and its answers,
the park target, the box's provider, work a person starts, the step's
limits, and the kinds of work an app declares.

### `src/steps/core/human.ts`

The `human` step.

### `src/payments/payout-routes.ts`, `src/steps/lib/staff/`

The four payout routes and the four `staff/payout*` steps that reach them
through the staff door (`_door.ts`).

### `src/payments/invites.ts`, `src/payments/package-invites.ts`

The invite service and a package's door onto it.

### `src/apps/tasks-link.ts`

Where an old Tasks link opens.

### `src/steps/lib/support/`

Support's steps (`_shared.ts` holds its tables' reads and sends).
