# The web UI

The Preact UI under `web/`: the shell, the canvas, flyouts, the app host and the store front.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| Web UI      | Preact + Vite + system-canvas-react. Vanilla CSS, no Tailwind              |

## Key concepts

- **Run retention** (docs/engine.md): the workflow flyout's footer has a
  Retention control (`RetentionSetting` in `WorkflowFlyout.tsx`): none / window
  (`1h`) / runs (`20`), plus "Fleet default: <value> (STRUT_RETENTION)"
  when it sets none (the variable the server read it from: `fleetRetentionEnv`). Save publishes a new version with `retain:` changed
  (`handleSetRetain` in app.tsx; disabled while the canvas has unpublished
  edits). A run whose summary has `parts.log.evictedAt` shows a "log evicted" badge in
  the runs list (a run that died with its process, `crashed`, also gets a red "crashed" badge), and its view (no events) a note saying only the summary is kept.
  With `parts.log.archive` too (plans/run-archive.md) the badge is
  "archived" and the run opens like any other: the events read restores the
  log on the server, the canvas says "Restoring this run's log from the
  archive…" until it answers (`runLogLoading` in app.tsx), and the runs
  list is read again so the badge goes. A log the bucket cannot give back
  shows the server's reason in that note (`runLogError`, the 503's
  `error`); a click on it reads the log again.
- **Flyout has two modes**: when no run is selected, clicking a
  canvas node opens the step editor (edit id, type, config). When
  a run is selected, it opens run results (input, output, error,
  duration). No backdrop — flyout stays open when clicking between
  nodes for smooth transitions. Clicking is always **inspect**;
  entering a container's children is the **arrow's** job (below).

- **Container nodes & navigation** (`flow-to-canvas.ts` +
  `app.tsx`). `subflow`/`foreach`/`loop` steps that target a child
  workflow (`stepWorkflow()` resolves a name — a subflow's
  `config.workflow`, or a foreach/loop whose `body` is a subflow)
  get a navigable **ref arrow** (`childRefForStep` sets
  `node.ref = "wf:<name>"`; `refCorner: "topRight"` so it clears the
  left-aligned name label). The arrow means different things by mode
  (we use system-canvas's `externalNavigation` so a ref click only
  fires `onNavigate`, never the lib's internal drill):
  - **Edit view** → **go-to-definition**: `handleNavigate` switches
    the selected workflow (the target is a standalone, separately
    editable workflow — not an inline sub-canvas).
  - **Run view** → **drill into this run's nested execution**: a
    read-only sub-canvas built from the child's steps + the run's
    events **re-keyed** to the nested path prefix. Subflows execute
    inline under one `runId` with hierarchical event paths
    (`wf/subflowId/childId`, `wf/foreachId#i/...`), so
    `viewEvents` strips the `<prefix>/` and re-prefixes with the
    child workflow name — the existing path-based status overlay +
    flyout lookups then work unchanged at any depth. A `runDrill`
    frame stack + breadcrumb bar handles back-navigation. foreach/
    loop frames carry an **iteration count + selected `iter`**
    (`framePrefix` appends `#<iter>`), surfaced as a dropdown in the
    drill bar (`countIterations` derives N from the events).
  - **Container I/O is the "summary"**: a leaf's flyout shows its
    `input → output`; a container's shows its aggregate (subflow:
    child input → child result; foreach: items array → results
    array). The runner emits these as the container's `step.start`
    input (`subflow` → `config.input`, `foreach` → resolved
    `items`); `loop` has no natural input.

- **`canvas` and `flyoutEvents` are derived** (`useMemo`) from a
  **view context** — root (`selectedWf` + `localSteps` + `events`)
  or the deepest `runDrill` child (its workflow + steps + re-keyed
  events). There is no imperative `rebuildCanvas`; setting
  `localSteps`/`events`/`runDrill` recomputes the canvas. A
  `running` flag drives the pending-status overlay during a live
  streamed run (events are still empty at run start).

## Files

What each file and folder in this area is, in the order of the tree.

### `web/package.json`

preact, system-canvas, vite

### `web/vite.config.ts`

preact preset, dev proxy to :3000 (/workflows, /steps, /chat, /llm, /health)

### `web/src/main.tsx`

entry: renders <App/>. A tab a host signed in whose session has ended shows `SignInExpired` in its place, and, when that session was live at load, tells the host (./embed `reportSignedOut`) so it opens the page again with a new ticket

### `web/src/app.tsx`

shell: sidebar, topbar, canvas, events panel, dialog/flyout orchestration. `&solo=1` renders one thing ALONE, nothing of strut's around it, for a native host's web view (Peel): `?app=` an app's page (AppHost), or `?artifact=<path>` one served file in the viewer — a job's file or a run's artifact, here or behind `/peers/<id>` hops (`isServedFilePath`; any other path says it is not a file strut serves); `artifact` without `solo` is ignored; `?store=1` the store front (Store.tsx). `App` picks the solo page or the `Shell`, so nothing of the shell's (its loads, the `/runs/active` poll) runs behind one. `?install=<name>[&index=&index_url=]` (the store's link, store-links.ts) opens the Publish dialog's Packages tab, Find, on that package, the index followed first when this strut does not yet; the params are dropped from the URL once the dialog closes

### `web/src/api.ts`

typed fetch wrapper for all API endpoints (+ run SSE tail; chat: sendChat/streamChat/getChat reattach)

### `web/src/flow-to-canvas.ts`

Flow → CanvasData; one theme category per palette entry; childRefForStep/stepWorkflow (container nav)

### `web/src/helpers.ts`

normalizeSteps, formatJson, etc.

### `web/src/step-colors.ts`

the step palette: PALETTE + paletteKey(type) — the ONE place a step's color is decided; the canvas nodes and the run overview's bars both read it

### `web/src/actor.ts`

displayActor: an actor id's first `-` segment for the UI (storage keeps the whole id); what shows for an actor with no name

### `web/src/names.ts`

people's NAMES in the UI (plans/people-and-hosts.md §1): `actorLabel(actor, name)` (the name, else `displayActor`) and `createNameCache(fetch)` — each actor asked once per page, the actors wanted in one tick in one `GET /people` (`api.getPeople`), 200 a read; a read the server refuses (a member's session: names are an admin's read) stops the asking, and every actor shows as before (pure; tested)

### `web/src/components/Who.tsx`

`Who { actor }`: an actor as the UI shows them — the name, else `displayActor`, the whole actor in the tooltip — over one page-wide `names.ts` cache; `useActorLabel(...actors)` for a string (a title). Every place the UI shows an actor uses one or the other: a job's starter, a workflow's owner and its claim, a run's actor, a version's and a release's publisher, a chat's starter, a notice's `by`, a member's own name

### `web/src/page.ts`

pickPage: which page the UI shows from the address and the session (`api.pageSession`, `GET /auth/session`) — a SERVED box's app alone as a visitor's page whatever the address (`<meta name="strut-serve">`, `ServedBox`; `?shell=1` with the key or a session goes on, nothing deployed yet is `unserved`; plans/app-repos.md §4.2), the store front, ANOTHER strut server's public app alone (`?app=<name>&from=<base>`, ./remote-app; `refused` with why for a `from` it does not open), an app or a file alone, the apps beside a rail (`?apps=1`, and a MEMBER's page, plans/member-rights.md; `member` on it pins nothing), or the shell; orderApps orders the rail and its grid (pure; tested)

### `web/src/context-meter.ts`

the chat header's "351k / 1M": formatTokens + contextMeter (warns from 80%) over `ChatMeta.context` (pure; tested)

### `web/src/attachments.ts`

the chat composer's files read for `POST /chat` (a PNG/JPEG past 1568 px scaled down first; the server's limits checked early)

### `web/src/automation-form.ts`

the Automations editor's flat form state ⇄ trigger draft (pure; no calendar math — the server owns that)

### `web/src/earnings.ts`

Earnings' pure parts (plans/paid-runs.md §8; tested): fmtUsd / fmtSats, subjectLabel, the ranges, priceLine, withdrawBlocked (why Withdraw is off), maxWithdrawMsat, readWithdrawInvoice (the invoice read with src/payments/bolt11.ts and its fee cap from fee.ts — what the person confirms is what the route checks; the network left to the wallet; `shortOfWorkers` given what workers are owed), withdrawRefusal (a refusal said for a person), and what workers are owed (plans/human-steps.md §8.1: showsWorkers — none on a strut that never paid one — workersOwedSub, workersAcceptedLine, workersDayMsat, coverLine; and what was paid to them, plans/human-steps.md §8.2: workersPaidSub, workersOutLine, sendPurposeNote; shortOfWorkersRefusal and withdrawRefusal's `short_of_workers` / `balance_unknown`, which say why the Withdraw dialog is off)

### `web/src/store-links.ts`

the STORE FRONT's pure parts (plans/marketplace.md §7; tested): parseStoreView / storeQuery (what `?store=1&pkg=|concept=|q=` names), the DEEP LINK out of the store — `installLink(strut, { pkg, index: { key, url } })` → `<strut>/?install=<name>&index=<key>&index_url=<catalog url>`, `parseInstallLink` (the shell's side), `indexIdOf` (the id a strut files a followed index under: its host), `normalizeStrutUrl` — and the folds the page draws from the open reads: `appsOf` (the hits' apps first, by title), `conceptRoots` (the tree's roots with how much sits under each), `conceptChildren` (the pages under each page, by name: what the tree opens a level at a time), `canWords`

### `web/src/store-run.ts`

the store's RUN FORM, its pure parts (plans/paid-runs.md §10 "The store"; tested): `priceWords` / `priceBadge` / `priceNotes` (free, fixed, metered, both; the reserve; what recent runs were charged), `runFields` (a workflow's `input:` block as the Run popover draws it — run-inputs.ts `bindingsFromInputBlock` — or a step's input JSON Schema), `inputOf` (the values as an input: empty left out, numbers and JSON read, a required one asked for), `httpCallResult` (a publisher's HTTP answer in the shape `callPaying` reads: 2xx its body, 402 `{ payment_required }`, else an error with its code and `Retry-After`), `newLaunchKey` (one per press), the runs a tab launched (`loadRuns` / `rememberRun`, `RUNS_KEPT`), `runFileUrl` (a run's file on its publisher, the run token as `?t=`), the sessionStorage keys per publisher

### `web/src/store-purse.ts`

what a page holds per publisher's server (browser glue over ./visitor-pay and ./store-run) — the store's Run form, and a remote public app hosted here (./remote-app), which share it in one page: `storePurse(base)` — the purse (credential, spares, invoices shown) and the runs launched there in this page's `sessionStorage` (`strut.store.purse:<base>`, `strut.store.runs:<base>`), one claim keeper per server resumed at load (`api.liveClaim`), one sheet at a time (`payInTurn`); `payWith` — show a challenge's sheet with its invoice claimed from that moment, a top-up replacing the credential it carries from

### `web/src/package-release.ts`

the Packages tab's pure parts (plans/packages-ux.md): pickerGroups (the workflows a package may take, by category — an installed package's, a seed's and a service's left out), sidebarGroups / nameInGroup / installedTitle (the sidebar's groups: an installed package's workflows a group of its own, drawn from `GET /packages` and never written — its segment as the label, its version beside it, each workflow by its name inside the package), comesAlong (what a dry build carries beyond the picks, the picks it leaves to the host, and `needs` — its `leftToInstaller`, shown once as "Needs on the installing strut"), picksFromRelease (what a release held, as the names here; a Concept the release carried alone, `alone` on its items, picked alone again), packageLabel, nextVersion (the last number up by one), PACKAGE_NAME, PACKAGE_SEGMENT (tested)

### `web/src/icons.tsx`

inline SVG icons

### `web/src/storage.ts`

crash-safe localStorage wrapper (UI prefs, session state)

### `web/src/step-depends.ts`

dependsForSave: what the step editor saves as `depends` — a checked list, `[]` when the step had an explicit `depends` and nothing is checked (a parallel step stays parallel; unchecking every dep means none), omitted when it never had one (still implicitly sequential)

### `web/src/peer-flag.ts`

the topbar's "Open to peers" selector over a workflow's top-level `peer:` (a local edit Publish writes, like params): readPeer / applyPeer (off = the key removed) / peerToOption / optionToPeer / peerTooltip / PEER_OPTIONS — lets a person choose off, `peer: true`, or `peer: person` directly (pure; tested)

### `web/src/step-attempt.ts`

latestAttempt: a step's events from its last `step.start` / `step.skipped` on — a resume continues the same log, so a re-run step's earlier `step.error` is still in it; the canvas status and the run flyout read only the latest attempt (pure; tested)

### `web/src/(folds)`

run-overview, transcript, accessed-nodes and artifact-view are the KIT's (`kit/src/folds/`), imported as `@strut/kit/folds` — vite.config.ts aliases it onto the source, tsconfig `paths` (web's and the root's, for the tsx test run) the same

### `web/src/walk-graph.ts`

foldWalk: graph_walk's progress outputs → nodes/edges/current/next — the kit's `foldWalkProgress` (kit/src/folds/walk/graph.ts) under the names the chat uses; tested against the real walk

### `web/src/elicitation.ts`

the builder's open question (meta.elicitation, ACP's flat schema) → FieldDesc[] for ConfigField + form helpers (pure; tested) — over the kit's one copy, `@strut/kit/folds` answer-form.ts, which strut/views' TaskForm draws a task's answer with too

### `web/src/embed.ts`

deep links when iframed (Hive, Stadeum): replaceUrl() posts ?wf/run/v/chat/job/app/input to the host's origin; `openInHost()` posts `{type: "strut:open", app, input?}` there when SoloApp follows a link to another app with `&open=page` (false with no host to post to, and the page goes there itself); `reportSignedOut()` posts `{type: "strut:signed-out"}` there when the session a host's ticket bought has ended (./main), so the host signs the person in again; `embedPage()` is the host's own page for the app (`?embed_page=`, on that origin, only while framed), which ./components/SoloApp hands the app as `strut/page` in its host context (specs/API.md §14.3) so it can give a link to paste. On a strut with a key the host's origin is the one the SERVER vouches for, `vouchedEmbedOrigin()` — the page's `<meta name="strut-embed-origin">`, written beside the HTML's `frame-ancestors` from the `embed_origin` that came with a live sign-in ticket or that the session keeps (src/auth.ts "The host that frames it"), empty for none — never the bare param; ./api `tradeTicket` sends it with the ticket so the session keeps it. A strut with no key (mcp's `/lab`, whose gate in front decides who loads the page) writes no meta: location reports go to `?embed_origin` as given, and `embedPage()` gives no host page

### `web/src/visitor-pay.ts`

a VISITOR's page paid for by its HOST (plans/paid-runs.md §10, specs/API.md §17.6), pure and tested: the PURSE (`VisitorPurse`: the visit, the credential sent, `spare` credentials paid for and not sent, `pending` invoices shown and not settled; `loadPurse` / `savePurse` over a Storage, `creditSettled`), `newVisit` (the tab's visit secret, sent as `x-strut-visit`), `visitorHeaders`, `createClaimKeeper` (every invoice shown claimed until it settles or ends — `CLAIM_GRACE_MS` past it — whether or not its sheet is open, a settled one into the purse; `resume` after a reload), `keptCreditResult` (a paid launch the server then refused: the error, and that the payment is kept), `launchOf` / `paymentRequiredIn` / `refusesCredential`, `callPaying` (the page's `tools/call` as it is — or, with `launch: { workflow }`, any call the caller says is a launch: the store's Run form over plain HTTP; a `run/launch` answered `payment_required` first sent again with a spare, else handed to the host's payer and sent again with the credential the purse then holds — `Authorization: L402 <macaroon>:<preimage>` on the request, never in the call; cancelled → a plain `payment_cancelled` error; a payer's `{ error }` (a challenge that does not check out, ./challenge) → that error, nothing paid; a credential the DOOR refused dropped and the call sent once more — `refusesCredential`: a result's `code: invalid_token` with `status: 401`, else an error that BEGINS `invalid_token:`; never a step's failure whose text mentions it, which keeps the credential and is never sent again), `payInTurn` (one sheet at a time: a second priced launch waits, then goes again with what the first bought), `waitForClaim` / `claimAnswerOf` (`POST /public/credit/claim` until settled or expired), the sheet's words (`formatUsd`, `formatSats`, `creditLine`, `invoiceQrText`, `secondsLeft`)

### `web/src/visitor-signin.ts`

a VISITOR's sign-in, the host page's side (plans/app-repos.md §5.3): the providers — `key` (a non-extractable WebCrypto P-256 key made at the first sign-in, kept as the CryptoKeyPair in this site's IndexedDB), `nostr` (`window.nostr` signs a NIP-98 event for `POST /visitors/session`), `lnurl` (the code, then asked every 2 s until the wallet signed), `sphinx` (`signInWithSphinx`: the seller's challenge, one `sign_in` through ./native-pay `signInAsk`, then `method: "sphinx"` with the wallet's `address` when it kept one: `readSignInReply` keeps it only when its pubkey is `key`; and the account's `alias` as `name`, kept as the visitor's own name, plans/people-and-hosts.md §1) — every one against the SELLER, this server or another one whose public app this page hosts (`from`, ./remote-app), `usableMethods` (what this browser can do; `sphinx` only with a native host that signs in), the session's token kept in this site's localStorage PER SELLER (`strut.visitorSession:<base>`) and sent as `Authorization: Bearer` (`x-strut-visitor` on `/public/mcp`, beside a credit token; another server's never with the UI header nor a cookie), `visitorInfo` (`GET /visitors`), `visitorChannelTicket`, `signOutVisitor` A WITHDRAWAL signed by this browser's key (plans/browser-workers.md): `signedInWithKey(from)` (the session's actor is `p256:`), `payoutMessage` (the server's, held equal by withdraw-to.test.ts), `withdrawTo(to, from)` — the key READ and never made (`browserKey(false)`: a browser that lost it is told so), a fresh challenge, its signature over the challenge and the destination, `POST /visitors/withdraw` with the visitor's token — throwing the server's refusal as a sentence; and `savedPayoutAddress` / `savePayoutAddress`, the Lightning address last used at that seller, in localStorage beside the session.

### `web/src/words.ts`

the WORDS strut draws around a visitor's app (plans/i18n.md): the sign-in sheet, the camera, the account widget, SoloApp's Back bar and loading lines, AppHost's overlay — those alone; the rest of strut's UI is an admin's, in English. `pageLocale(href, browser, storage)`: the language the person PICKED here (`localStorage["strut:locale"]`, `LOCALE_STORAGE_KEY`), else the link's `lang=` when it is a tag, else the browser's, else `en-US`. Only a pick is kept, never a link's `lang=`: Peel reopens a worker's app by the link its invite gave, `lang=` and all, and a pick has to outlast it (Peel keeps a visitor page's storage per site). `getHostLocale()`, `setHostLocale(locale)` (a page's picker, through app-host.ts's `strut/locale/set`: canonicalized, kept, every subscriber told) and `subscribeHostLocale`; `hostContextFor` (app-host.ts) hands it to every framed app as the host context's `locale`, so the app and the sheets over it speak one language, Peel's web view included. `HOST_WORDS` (`{ en, es, "zh-Hans", "zh-Hant" }`, English the type, as kit/src/folds/words.ts); the sheets read theirs through use-host-words.ts (`useHostLocale`, `useHostWords`, `useHostFormats`), so a pick changes them in place. `signInNote` (native-pay.ts) and `workerOf` (account-widget.ts) take the words, English by default. Tested by words.test.ts.

### `web/src/account-widget.ts`

the ACCOUNT WIDGET's pure logic (tested in `account-widget.test.ts`), the one place that decides what the widget shows. `initialState` reads `app.yaml`'s `account:` (build.json / `GET /public/apps/:name`, `{ corner, style }`; `handle` starts collapsed; an unknown value falls back to top-right, pill). `parsePlacement` validates an app's `strut/account/placement` params (`{ corner?, collapsed? }`, nothing else: an unknown corner or field, or a non-boolean, is refused, so `hidden`/`opacity` never get in). `createPlacementController` holds the one `AccountState` (a corner and a `collapsed` flag; no value in it hides the widget) and RATE-LIMITS the app: a change is applied at once when the last applied one is older than `PLACEMENT_INTERVAL_MS` (500), else held — merged with any held one, so the latest wins, one timer — and applied when the interval is up; a held change that returns to what is shown is dropped; the visitor's own click (`user`) applies at once and drops what the app held. Also `appIdentityOf` (the document's `strut-app-token`, which `step_run`'s `app` is), `creditOf`, `workerOf` (`task/me` → held / withdrawable / may withdraw, null when not a worker's answer, and `blocked`: why there is no Withdraw while something is withdrawable or on its way — a payout out, `payout.why` (no_address: sign in with Peel; off; no_wallet / no_keysend; not_here), the worker's day cap, or the minimum, said with the routing fee on top from src/payments/fee.ts as `payoutMaxMsat` counts it; nothing when there is nothing to withdraw; in the words and formats it is given, ./words, English by default). `drawsAccount(declared, { hostSuppressed, remote })`: false when the host client suppresses the widget (`?account=none` or `host_capability` `account: false`, even for a `from` app) or — for this server's apps alone — when the version declares `style: none` (an app that draws its own account screen); AppHost then makes no placement controller, renders no AccountWidget and offers the page no `strut/account`, while still handing `connectAppHost` the app's identity, which the host's withdraw sheet calls `task/me` with.

### `web/src/components/AccountWidget.tsx`

strut's own account widget over a VISITOR's app (rendered by AppHost for `visitor`/`from`, never a member's view; outside the frame, `z-index` 4 under the sheets, `.account-widget` in components.css). A pill that opens a panel: who is signed in (`visitorInfo`; Sign in is `AccountApi.signIn`, the SAME flow as the page's `strut/visitor/sign-in` — SignInSheet, Peel's wallet first — Sign out is `signOutVisitor`; either restarts the frame, bumping AppHost's `restart`, so the page starts as the new viewer), the credit (`AccountApi.credit`: `GET /public/credit` with the purse's L402 credential, this server's or `from`'s; "No credit" without one, and for a WORKER — `task/me` answered — the row only when they hold some, their page being about what they earn), and, for a signed-in visitor, the worker section: the host's own `step_run` of `task/me` AS THE APP'S VIEWER (`AccountApi.run`: `tools/call step_run { type, config, app: <identity> }` over the relay's visitor MCP client, the identity read from the served document, so the app's grants and the visitor rules apply exactly as for the page's `useWorker`). Refused (not granted, not a worker) the section is not drawn; held and withdrawable are shown, and Withdraw (`task/withdraw` for the most one may ask) only when `payout.on` and `maxMsat` > 0; otherwise `workerOf`'s `blocked` sentence in its place (`.account-note`), so a worker with sats below the minimum is told why rather than shown no button. Side effect, as with `useWorker`: the first `task/me` of a signed-in visitor on an app that grants it writes them as a `new` worker. Placement is the controller's (above); collapsed it is a 28 px dot that opens on a click. `app-host.ts` offers `experimental["strut/account"]: { v: 1 }` in `ui/initialize` for a visitor's page and answers the REQUEST `strut/account/placement` (the bridge allows one handler per method, so there is no notification form), refusing invalid params with the error and answering what the widget will show. The widget is not drawn in Peel natively: the same overlay shows in Peel's web view and plain browsers. For a worker whose `task/me` says `payout.to: "lightning"` (`WorkerView.lightning`) Withdraw opens the host's WithdrawSheet (`api.withdraw`) in place of the step, and its hint and notes name no Peel balance.

The HOST'S CAMERA (components/CameraSheet.tsx, `.camera-sheet` in components.css, `z-index` 6 over the frame, the widget and the other sheets): AppHost's `onCapture` (app-host.ts answers `strut/camera/capture`, docs/apps.md "THE CAMERA") opens a full-screen viewfinder — `getUserMedia({ video: { facingMode } })` in strut's own page, which may use the camera where the app's opaque-origin frame may not — naming the app that asks and the page's `title`; the shutter draws the frame at `photoSize` (the longest side at most the page's `maxSide`) and the video stops on it at once, Retake or Use photo shown while the JPEG is made behind it (a phone's web view takes seconds to encode one; the review screen used to wait for it, the live picture moving meanwhile); only Use photo answers the page, with that JPEG as base64, waiting for it only if it is not done yet — or, when the page asked with `review: false`, the shutter answers it at once (one tap a photo). Its chrome takes the brand where the frame carries it (SoloApp's `.app-solo` holds the brand's variables): the bars fade from the brand's page color, the shutter and Use photo are its accent with the accent's text, the live picture stays on black; without a brand, black and white. Every shot flashes white (`.camera-flash`, keyed per shot), and the shutter stays off until the video's first frame (`loadeddata`), since a tap before it took nothing. No tap highlight or tap focus ring on the sheet's buttons: Android's web view drew a square round the round shutter. The page's `actions` (up to two buttons, `.camera-action`) sit left of the shutter on the live viewfinder only — gone while a shot is looked at — and a tap answers `{ action: id }` and closes the sheet. Cancel, another capture, or the page going away answers null. The camera stays on while the person looks at a shot, so Retake is the live picture again at once (it used to start the camera again); the stream is HELD across sheets (../camera-stream.ts `sharedCamera`): a sheet that closes disables its tracks, the next one with the same facing and size enables them again with no new `getUserMedia` — so the browser asks for the camera once, not once a photo (Safari asked again for each, a book's every page) — and the tracks stop after two minutes with no sheet, when the page is hidden or left, or when another facing is asked for. SCAN MODE (the page's `scan`, docs/apps.md "THE CAMERA"): `.camera-scan` over the live picture — a reticle (`.camera-reticle`, wide for barcodes, square for QR only, `scanTarget` in web/src/code-reader.ts) with a moving line and the rest dimmed, and a hint saying what to point at (`words.scanHint`); once the first frame is in, the frames are read every `SCAN_EVERY_MS` (120 ms after the last read ends) by `codeReader` (web/src/code-reader.ts: the browser's `BarcodeDetector` when `getSupportedFormats` covers every format asked for, else `barcode-detector`'s ponyfill over zxing-cpp in WebAssembly, both imported only then, the `.wasm` served from strut's own assets through `prepareZXingModule`'s `locateFile`, never a CDN; prepared once per page, `wasmReader`: zxing-wasm compares its overrides shallowly, so a new `locateFile` each scan would compile the `.wasm` again, and a failed load is forgotten so the next scan retries); the first code of a format asked for is outlined where the viewfinder shows it (`coverPoint`, the `object-fit: cover` mapping), the reticle and hint turn green with "Found: <value>", the phone vibrates once (`pageHaptics()?.play("heavy")`, app-host.ts's player: Peel's handler, else `navigator.vibrate` on a touch screen; nothing where neither is, as on iOS Safari; no sound), the shutter is off, and `SCAN_HOLD_MS` (450 ms) later the sheet answers `{ code }`. A reader that cannot load leaves the plain camera. The shutter works throughout, for a photo when nothing reads. Tested by web/src/code-reader.test.ts; seen end to end in a phone-sized browser with a canvas stream standing in for the camera (an EAN-13 ISBN and a QR code read through the WebAssembly reader, the shutter's photo still answered). ONE TAP A PHOTO, IN SIGHT (2026-12-04, web/src/camera-pile.ts): with `review: false` the sheet used to close at each answer and open again at the page's next ask, so a shot only blinked the viewfinder and a first-timer thought it had failed. Now AppHost keeps it up after such a photo (`staysOpen`): the ask's state turns `waiting` (shutter and actions off, Cancel closes), the page's next ask takes the same sheet over (`ask` counts them; a new one re-arms `handing`/`busy`), and `CAMERA_KEEP_OPEN_MS` (1 s) with no ask closes it; the camera never blinks between pages. Unless the page asked `pile: false`, each shot is drawn into a 300 × 400 card (`cardCrop`, the middle cut to an upright page, a JPEG data URL made at once) that flies from a large card in the middle of the viewfinder (`flyFrom`, FLIP: the card is laid out in `.camera-pile`, 48 × 64 right of the shutter where `.camera-actions-balance` was, and animates from `--fly-x/-y/-s` to no transform, `camera-pile-fly`, 640 ms: a beat large, then into the pile with a bump) and lands on the pile, the last `PILE_MAX` (3) kept, the two behind askew; under reduced motion the card only fades in. The title is keyed by its words so the next page's comes in (`camera-title-in`). Each shot plays a light haptic and a code read the heavy one, unless the page asked `haptics: false`. Tested by web/src/camera-pile.test.ts (the pure parts); seen in Chrome with a fake camera (the Dissertation Scanner, four pages: one sheet throughout, the pile, all four saved), and the flight's keyframes checked in WebKit (a WKWebView: the custom properties inside `translate`/`scale(calc())` resolve). `.camera-pile` is `flex: none`: a narrow bar squeezed it out of a page's shape.

### `web/src/app-host.ts`

strut's UI as an MCP Apps HOST (plans/apps.md §7.3): the host context carries the page's address as `"strut/page"` when the host has one (`page`: the full UI's `?app=<key>`, `appPageAddress` in ./app-links, or a framing host's `embed_page`), for the kit's `useShareLink`; ext-apps' `AppBridge` over a `PostMessageTransport` on the frame's window, wired to the MCP SDK's `Client` + `StreamableHTTPClientTransport` at `/mcp` with the UI's credential (`apiHeaders`: the session cookie or the key, `x-strut-ui: 1`), a 401 from this server's door telling the page its session ended as any UI request's does (./api `watchedFetch`: an app left open overnight makes no other request; a peer's door is not watched, its 401 being the peer's) — the bridge relays the page's `tools/call` by itself, as it is. `ui/message` → the builder chat (`appMessage` names the app), `ui/open-link` → for a strut deep link (`strutLink`: same origin and mount, `?wf/run/job/hold/app/input/artifact`) the host's `onNavigate` — which in the canvas area and alone opens a served file, another app or a job's hold address in the SIDE PANEL (`panelTarget`, components/AppWithPanel.tsx, plans/jamie-app.md §4) — and a new tab otherwise, `?input=` → `ui/notifications/tool-input` after the page's `initialized` and again in place when it changes (`appToolInput`; a link to the page on screen resends it, `namesApp`; a peer's page's `?app=<name>` is `@<peer>/<name>` and its `?artifact=<path>` `/peers/<peer><path>`, `peerAppLink`), a theme change → `host-context-changed`. Nothing hand-rolled. app-links.ts holds the pure parts (`strutLink`, `appMessage`, the app link helpers, `panelTarget` — which links open in the side panel — and `frameableHold`, the hold addresses the panel frames) and their test (app-host.test.ts): the root test run installs no web/node_modules, so a web test may import nothing that needs them For an app it shows to a signed-in viewer (not a visitor's page) it also CARRIES CHANNELS (plans/app-channels.md §3; a peer's app's ticket names the peer, and the strut relays the socket there, §4): `experimental["strut/channels"]` in `ui/initialize`, and the kit's `relayChannels` with a ticket from `POST /apps/:name/channel-ticket` and a `WebSocket` to `/channels` (`api.channelTicket`, `api.channelSocketUrl`), closed cleanly with the frame. For a VISITOR's page the relay names the visit and pays (plans/paid-runs.md §10): one purse per browser in this page's `localStorage` (`strut.visitor:<base>`, never a frame's; a purse an older page left in `sessionStorage` moves over once — a run may wait days for a person, plans/visitor-tasks.md §5, so the visitor who comes back another day still reads the runs they launched and spends what those did not use), its headers on every `/public/mcp` request (the transport's `fetch`); one `createClaimKeeper` that claims every invoice shown until it settles or ends, sheet or no sheet; once connected, `bridge.oncalltool` is `callPaying` over the client, its payer the host's `onPayment` (AppHost's sheet, handed the keeper's promise), and while a launch waits on it `notifications/progress` for the page's `progressToken` every 15 s, so the frame's 60 s request timeout never fires. Before the payer sees a challenge it is CHECKED (./challenge: junk is the page's error, nothing shown nor paid), its invoice claimed from that moment, and in a native host's web view the host's wallet asked first (./native-pay `walletAsk`, specs/WALLET.md §1.2). In a native host's web view, an app whose version requests a wallet — a member's page or a visitor's, a stranger's included — gets the APP's own connection relayed there too (the kit's `relayNativeWallet`, specs/WALLET.md §1.1), its identity naming the seller (`sellerOf`: `from`, or this server's base under the UI's mount), the same seller a purchase and a sign-in name. A visitor's page of ANOTHER strut server (`from`, ./remote-app, specs/API.md §17.9): the relay posts to `<from>/public/mcp`, its purse is that server's (./store-purse `storePurse(from)`, never this server's `strut.visitor:` one), its claims go there, its `ui/open-link` is read against that server's UI (`remoteHere`) and a link to another app there is hosted here too (`remoteAppLink`), and `ui/initialize` reports the clipboard alone (`strangerMcpPermissions`). Every page's `ui/open-link` opens `http(s)` and `mailto` alone (never a `javascript:` URL). The claim keeper watches an invoice until its DECODED end; a call pays at most once (./visitor-pay `paidAgainResult`). LOCATION (docs/apps.md "LOCATION"): for an app whose version declares `geolocation`, on this server (never a remote page), the page is offered `experimental["strut/location"]` and its `strut/location/read` is answered by THIS page's `navigator.geolocation` (`readPosition`, nothing while the page is not on screen): the browser's prompt names the site, and WebKit, which refuses the app's sandboxed frame, lets the top page ask. PICTURES (docs/apps.md "PICTURES", ./host-images.ts): for an app whose version declares hosts under `csp.resourceDomains` (`AppHostOptions.resourceDomains`, which components/AppHost.tsx reads off the version's build.json, or a public app's listing), on this server (never a remote page, whose hosts would then be sent this site's name), the page is offered `experimental["strut/image"]` `{ v: 1, hosts }` and its `strut/image/load { url }` is answered by THIS page's `fetch` (`createImageLoader(hosts)`): the frame's own request carries no Referer, this page's carries its origin (`referrerPolicy: "strict-origin"`, never the path or query), which a map's tile server asks for. Only an https URL under a declared host (`imageUrlAllowed`, asked before anything is fetched), a GET with `credentials: "omit"`, a response that is a picture of at most `IMAGE_MAX_BYTES` (4 MB), and a redirect that leaves the declared hosts is refused; at most `IMAGE_IN_FLIGHT` (8) at once per page, the rest in turn, past `IMAGE_WAITING_MAX` (512) waiting a new one fails; every failure is an answer (`refused` | `failed`), never a throw. Tested by host-images.test.ts with a stand-in `fetch`. HAPTICS (docs/apps.md "HAPTICS"): `pageHaptics()` finds the page's device once (`hapticsDeviceOf(window)`: Peel's `strutHaptics` handler, else a phone browser's `navigator.vibrate`) and keeps ONE player for every frame on the page; with a device, every page is offered `experimental["strut/haptics"]` and its `strut/haptics/play` is answered `{ played }` here. LOCALE (plans/i18n.md): every page is offered `experimental["strut/locale"]` (`{ v: 1 }`, a stranger's page too: it changes only the language); `strut/locale/set { locale }` (`parseSetLocaleParams`, a BCP 47 tag) sets and keeps the page's language (./words `setHostLocale`) and answers `{ locale }`, and every framed page is sent the new `locale` in a `host-context-changed` (`hostContextFor`, the theme kept).

### `web/src/challenge.ts`

a priced launch's CHALLENGE checked before it is shown or paid (specs/API.md §17.6 step 3), pure and tested against src/l402.ts's minter, Go's fixtures and src/payments/bolt11.ts: `readMacaroon` (libmacaroons v2 binary in the page — no Buffer, no node:crypto — its L402 identifier's payment hash and token id, its first-party caveats; a third-party caveat refused), `checkChallenge` (the invoice BOLT11 with an amount and not ended, the macaroon naming the same payment hash, `strut_sats` = `sats` = the invoice's, `strut_credit` = `usd`; else a sentence: "the server's payment request does not check out: …, so nothing was paid"). The seller writes `usd` and `strut_credit` both, so the PRICE is the sats (../visitor-pay `priceView`: dollars only at the hosting strut's `GET /rate`, the seller's dollars only as credit, flagged under 90% of what is paid)

### `web/src/native-pay.ts`

a visitor's credit paid with ONE TAP in a native host (Peel; specs/WALLET.md §1.2), pure and tested: `createHostWalletProbe` (`host_capability` asked ONCE per page — again only for another handler — warmed as a visitor's relay connects, so no sheet waits on it; a native host that buys credit or signs a visitor in), `creditPurchaseOf` (the checked invoice, the seller's figures, the seller, app and workflow — never the macaroon), `walletWaitMs` (until the invoice ends, at most 10 min), `walletAsk` (undefined with no native host or one that does not buy credit: the QR code from the start; else the sheet's `WalletAsk` — its name, `pay` = one `buy_credit` with a late answer handed on, `status` = `buy_credit_status`: paid → `<macaroon>:<preimage>` once the preimage proves it; pending → the person tapped and the payment was SENT, so the invoice is never shown again; fallback → nothing sent), `fallbackNote`, `PAYING_LONG_MS`, `STATUS_EVERY_MS`; and SIGNING A VISITOR IN with the same native host (`sign_in`, plans/app-payments.md §4.4): `signInAsk` (undefined with no native host that signs in: `sphinx` not offered; else `{ name, sign(challenge) }` — the request checked as the native host checks it, a challenge for another host than the seller never put to the wallet, one `sign_in` waited on until the challenge ends), `signInNote`; and the APP's own connection's identity (specs/WALLET.md §1.1): `sellerOf` (the strut server a page's app is of: `from`, or this server's base under the UI's mount) and `nativeWalletApp` (the `NativeWalletApp` for a version that requests a wallet, naming its seller; undefined for none, or for a request or seller that is not one — a stranger's server may answer anything — so the page is offered no wallet), the same for a member's page and a visitor's (plans/app-payments.md §11 R8)

### `web/src/remote-app.ts`

ANOTHER strut server's public app with this UI as its host (specs/API.md §17.9), pure and tested: `remoteBase` (the `from` a link names, read as a seller's — https, or http to this machine; no credentials), `remoteAppHref` (`<strut>/?app=<name>&public=1&from=<base>&solo=1`), `remoteHere` (where the page's links lead: its own server's UI), `remoteAppLink` (a remote page's link to ANOTHER app on its server, hosted here too, never by the server's own UI), `APP_CSP` (the build's `cspFor()`, held equal by the test) and `strangerDocument` (that CSP written ahead of whatever the server sent; a frame may still navigate itself, so no place for a secret)

### `web/src/use-artifact-url.ts`

useFileScope: a served path's SCOPE listing (`GET /artifacts/:runId` / `/jobs/:id/files` / `/apps/:name/:version/files` → its files + file token), one fetch per scope for the page's life (`api.fileScope`); useArtifactUrl: the tokened URL over it; useFileBlob: a served file's bytes as an object URL, read with the UI's credential (`api.fetchArtifactBlob`) — how a PEER's file shows, since no token minted here opens the read-through and the key never rides in a `src`

### `web/src/components/AddStepDialog.tsx`

searchable Add Step picker (core / lib / custom)

### `web/src/components/AccessedNodes.tsx`

the run flyout's Nodes section: type chips (Concept by default, sticky), one row per node, a click opens its content in place (GET /graph/nodes/:ref_id)

### `web/src/components/ArtifactViewer.tsx`

the eye beside an artifact link (ValueFields): a modal showing the file RENDERED — markdown via Markdown.tsx, media inline, pdf/html in a frame (html sandboxed), text in a pre, a DIRECTORY as one level of folders and files, a WALKTHROUGH (`walkthrough.json`, `parseWalkthrough`; a recording's DIRECTORY plays its manifest, `walkthroughManifest`) in a player ported from Hive's (Play/Pause at 800 ms a frame, a segmented step bar under the range, a filmstrip, ←/→ when it has focus, the manifest read again every 3 s while it records, following the newest frame, a failed frame red with why) — portaled onto <body>. It MOVES within the scope: a markdown link to a sibling (resolveArtifactLink) and a directory row open in place, a back arrow over the trail; a link out of the scope stays a link. A PEER's file (`/peers/<id>/…`, `isPeerPath`) is fetched with the UI's credential and shown from its bytes — media and a PDF from an object URL (`useFileBlob`, the PDF's typed `application/pdf`), markdown images through `FileImg` (Markdown's `img` hook), HTML as the `srcdoc` of `sandbox=""` (runs nothing) — and a file nothing renders DOWNLOADS (`api.downloadArtifact`) — for a peer's file and this strut's alike, beside the head's Download, which every file gets (a local one also keeps "Open in new tab"); no URL it builds for a peer carries a token or the key. `solo`: the head and body in normal flow, no backdrop — alone in the window with nothing to close (`?artifact=…&solo=1`), or in an app's side panel with `onClose` (AppWithPanel.tsx). An app the caller names (a published one, its document the path) renders through AppHost, not as HTML

### `web/src/components/WorkflowFlyout.tsx`

the selected workflow's own flyout, one tab each — Params / Claims / Automate / Versions (only the tabs that apply) — with "Delete workflow" in the footer, and under the tabs the APPS whose grants name the workflow (a chip each opens the app). The topbar's single **Workflow** button (claims dot riding along)

### `web/src/components/AppHost.tsx`

an app's page, hosted (a VISITOR's page signs the visitor in on `useVisitor().signIn()`: in Peel's web view the person's Sphinx account first, its own sheet the sign-in (`sign_in`, ../native-pay `signInAsk`); `signIn({ silent: true })`, what a page asks as it loads, tries that wallet alone and takes only a signature — no sheet, no browser key, null otherwise (../visitor-signin `signInSilently`, tested by visitor-signin.test.ts); one tap with this browser's key when that is all there is; else SignInSheet.tsx over the frame — a button per method, **Sign in with ⟨wallet⟩** first, LNURL-auth's QR; on another server's page, `app.from`, the visitor signs in THERE, the session kept here per seller; channels once signed in where the public view offers sign-in, this server's page only; in a native host's web view, the person's WALLET when its version requests one — from the public read, `GET /public/apps/:name`, this server's or `from`'s — as a member's page gets it, its identity naming the seller (../native-pay `nativeWalletApp`); a stranger's page still gets nothing else its version declares) (plans/apps.md §7.3): the version's files listed (`useFileScope` mints the token), `dist/index.html` fetched under it (the server writes the app's identity into it), the TEXT framed as the srcdoc of `<iframe sandbox="allow-scripts allow-downloads allow-forms">` — an opaque origin, never `allow-same-origin`, no src with a credential; `allow-forms` so a `<form onSubmit>` fires its handler (the CSP's `form-action 'none'` still refuses the submission); never a `blob:` URL, whose document has its creator's `location.origin` and the whole URL as its pathname, which kills a validator in the MCP SDK's bundle at module time — with the relay (../app-host) connected over the frame's window BEFORE the document loads. The canvas area when an app is selected (the sidebar's Apps section, `?app=`), or the whole window with `&solo=1` (SoloApp.tsx) — in both inside AppWithPanel.tsx, so a file or another app the page links to opens beside it — an app of this strut there under a version chip (`panelChip`, app-versions.ts) listing its versions to view in place and — for anyone but a member (`api.pageSession`'s role; strut refuses a member `PUT /apps/:name/active` anyway) — the mode (Hold at vN / Follow latest) and each row's Make live or Restore, asked under the row (`rowChange`, `modeChange`, app-versions.ts, as the Versions flyout uses them), after which the panel shows what is live; the topbar shows its title, a chip with the live version and the drafts waiting (`v8 · live · 3 drafts`) that opens AppVersionsFlyout.tsx, a **Tab** toggle beside it (`PUT /apps/:name/pin`: shown as a tab in the hosts that list this workspace's apps; the sidebar's Apps list puts pinned apps first, marked `tab`) and **Edit with the builder** (the chat with the app named); a page's `ui/message` is sent on the builder chat; an `app_publish` in the chat reloads the frame. `app` is a workspace app `{ name, version }`. A visitor's priced launch shows PaymentSheet.tsx OVER the frame (never in it): the price in dollars and sats, what it is for, the invoice as a QR code (`qrcode-generator`) with Copy, waiting on the relay's claim (which outlives the sheet: a phone that pays after Cancel still buys credit), Cancel, a new invoice when one expired; the credential goes to the relay, which sends the page's call again. The sheet's price is the invoice's SATS, dollars beside them only at this strut's own rate (`api.trustedRate`, `GET /rate`), the server's dollar figure only as credit with a warning when it is worth under 90% of what is paid (../visitor-pay `priceView`). In a native host's web view (Peel) the sheet asks the host's wallet first ("Confirm the payment in Peel", with **Show the invoice** for a wallet that does not answer); once the wallet SENT the payment (pending, or settled unproven) the invoice is never shown again — a hostile seller could settle a second payment — and the sheet waits on the claim and the wallet's `buy_credit_status` (every 3 s; a failure brings the invoice back), saying after 60 s that a server may hold it, its Close telling the page the credit is kept; a wallet that sent nothing leaves the QR code with why and **Pay with ⟨wallet⟩**, a fresh tap (../native-pay). A late answer that the payment was sent takes a QR code already shown down. `app.from`: ANOTHER strut server's public app (specs/API.md §17.9) — refused with a sentence naming it when the server's `GET /public` lacks `host.remote` (`api.remoteHostable`), its info and document read from that server, its document framed as a STRANGER's: `strangerDocument` (this UI's CSP ahead of it) and `strangerFrameAttributes` (no microphone, nothing its version declares, no download, no fullscreen: the frame runs on this strut's origin), and the sheet naming the seller

### `web/src/withdraw-to.ts`

what a worker typed into the withdraw sheet, read as the server will (plans/browser-workers.md; pure, `withdraw-to.test.ts`): `readWithdrawTo(text, { maxMsat, minMsat, msat?, now? })` → `empty`, `ready { to, msat, feeMsat, address? }` or `bad { why }` (`unknown`, `no_amount`, `expired`, `over`, `under`). An invoice's amount is the withdrawal's (strut's own BOLT11 reader); a Lightning address (`parseLightningAddress`, src/payments/lightning-address.ts, browser-safe) is paid what the page asked for, else the most one may ask now.

### `web/src/components/WithdrawSheet.tsx`

the sheet a worker with no Sphinx address withdraws on (plans/browser-workers.md), over a public app's frame and never in it: the page asked its host for an amount (`task/withdraw`), and never sees what is typed here. One field, a Lightning address or an invoice (`readWithdrawTo`), the address remembered in this browser; the amount and its fee cap before the tap; `withdrawTo` signs and sends. A payment that failed stays in the sheet, to try another; Close answers the page `cancelled: …`. AppHost opens it for `handlers.onWithdraw`, which `connectAppHost` (`../app-host`) calls in two places: the bridge's `oncalltool` answers the page's own `step_run task/withdraw` with it when the visitor signed in with this browser's key (`hostsWithdrawal`), and `accountApi.withdraw` is the account widget's button. `hostWithdraw` reads `task/me` first for the least and the most.

### `web/src/components/SignInSheet.tsx`

the visitor's sign-in sheet over a public app's frame (plans/app-repos.md §5.3): the methods the server and this browser can do, **Sign in with ⟨wallet⟩** (the native wallet's `sign_in`: a press is the fresh tap it asks for), LNURL-auth as a QR code waiting for the wallet, Close answering the page that nobody signed in With NO method this browser can do (a server that signs in with the Sphinx app alone, opened outside Peel) AppHost opens it with none: it says so (`noSignInHere`, or `signInInPeel` with **Open in Peel**, `peel://open?url=<this page>`) in place of a button that does nothing, and Close answers not signed in.

### `web/src/components/AppScreenshots.tsx`

the Versions flyout's Screenshots section: the newest version's list (`GET /apps/:name/screenshots`), each a thumbnail with a caption, moved or removed; **Take a screenshot** (Desktop or Phone, `POST …/take`: this server's browser looks at the app) and **Upload…** (PNG, JPEG, WebP, GIF, ≤ 2 MB); **Save as a new version** (`PUT …/screenshots`, a draft while the app is held); its pure parts in web/src/app-screenshots.ts (tested)

### `web/src/components/AppVersionsFlyout.tsx`

an app's Versions (plans/app-releases.md), the topbar's version chip: the mode ("Every publish goes live" / "Hold a version"), the live version (since when, by whom), one row per version newest first — live, was live, draft (web/src/app-versions.ts, tested) — each with its one-line change summary beside the name when there is one (ellipsis, full text on hover; the side panel's version list shows it too, `AppVersionRow.summary`), with View (this browser only: the frame shows it under a banner with Make live and Back to live), Make live, or Restore for a version that was live (its newest release); every change asks first; release ids only in History. No workflow version numbers: the lock's `behind` and `floating` are not shown until runs keep to the lock (work item 2)

### `web/src/components/AppUsageFlyout.tsx`

an app's Usage (`GET /apps/:name/usage`, src/apps/monitor.ts), the topbar's **Usage** button beside the app's version chip: the live version's warnings first (each with its fix and, for an app here, **Ask the builder to fix it** — a chat draft the person sends), calls per minute over the hour, the day by step type, earlier versions' warnings dim; refreshed every 10 s while open. The warning dot (`.usage-dot`) sits on the app's sidebar row, the Apps title and the Usage button while `GET /apps` carries `warnings`; the shell re-reads this strut's apps every 30 s for it

### `web/src/components/Store.tsx`

the STORE FRONT (`?store=1`, plans/marketplace.md §7; specs/API.md §14.3): an index strut's public page, rendered ALONE in place of the shell for anyone with no credential, over the open reads alone (`api.storeCatalog` / `storeSearch` / `storePackage` / `storeConcepts` / `storeConcept`: a plain fetch, never the key) — Browse (a hero with the index's counts; the apps across the hits first, each a package's face off `detail` — its first screenshot as a square on the card's left, "+N" for the rest, when it has none its `icon` (`AppFace`: an `<img>` of `GET /index/icons/:name`, white on the tile's gradient, `.store-app-icon`) or, with no icon or one the index cannot draw, its initials; the packages; the Concept roots as cards; the publishers off the signed card; the one line that adds the store to an MCP client; a footer saying it is all derived; a search, `/` to focus it, returns the matching packages and Concept pages), a package's page (read with `?docs=0`; its INSTALLS first in the aside, `InstallsCard`: the last 30 days as a number and a `Sparkline` — components/Sparkline.tsx, a line with a fade beneath it in the accent, `.sparkline` — then all time and how many boxes; a package kept in git shows its repository, branch and commit where a catalog's URL would be, and a bundle its parts and the ref to follow instead of Install; its counts as a strip that jumps to each part; apps — one with screenshots as a gallery, one large with arrows, ← → and a strip of thumbnails under it, its caption, the app's facts beside; one without as a card, its icon or initials on the tile; the workflows as rows that open to their inputs, steps and agent tools, with what each reaches — the `spends` / `acts` / `code` chips, `CanChips`; its steps, titled Tools as the shell's sidebar titles them, with secrets and lint; the Concepts as a TREE, `ConceptTree`: the roots with their counts, a branch opened in place and its children drawn only then, a filter over every page through `src/search.ts` — never one flat list, a package carries hundreds; the README; the aside: needs, the publisher's key, releases and channels), the Concept pages as a wiki (the same tree as the index; a page's docs, its children as rows 24 at a time, in which packages). Its own scale and a darker palette: components.css redefines the shell's palette variables on `.store`, so the shared `.btn`, `.badge` and `.md-view` follow. Nothing installs here: **Install into your strut** is `installLink` into the visitor's own strut ("Your strut", kept in localStorage; else asked, the name to paste beside it). On a strut without the role: "Not a store". LIVE items (plans/public-surface.md §8): the index's live rows (`PUT /index/live/:prefix { url }`, the card's `live` map beside `publishers`, read at the row and every crawl; `GET /index/live`) show as **Live apps** (each with its icon as a package's app has it) and **Live workflows and steps** on Browse, each a page read from its publisher's `/public` in the visitor's browser (an app framed from `?app=&solo=1&public=1` with "Open full page" and, when the publisher's `GET /public` says `host.remote`, **Open in your strut** — `remoteAppHref` into the visitor's own strut, "Your strut" as Install keeps it, so that strut's UI hosts the app and pays for its runs, specs/API.md §17.9; a workflow's inputs, steps and recent runs; a step's fields and source), and a Concept only a live view holds reads its docs from there. A live workflow or step anyone may RUN (plans/paid-runs.md §10 "The store"; its price badge on Browse off the index's `run`) gets, read fresh from its publisher's `/public` `runnable` (a runnable-only item's definition 404s and is said not to be public), a PRICE card (`priceWords`, the reserve, what recent runs were charged; from a server that reports them, the runs in the last 30 days with their `Sparkline`, every run all time and what they were charged, and what the server was paid in sats, `sales`) and a **Run** (or **Call**) form drawn from its input (`RunPanel`, ConfigField over web/src/store-run.ts `runFields`): the launch goes to the publisher from the visitor's browser with no credential of anyone's, one `key` per press sent again with every retry (after a payment, after a dropped request — a call is never sent twice); a 402 shows PaymentSheet.tsx and the paying loop is ../visitor-pay's `callPaying` over the HTTP answers (`httpCallResult`, whose errors carry their `code` and `status`, so only the door's own 401 `invalid_token` drops the credential — never a step's failure that mentions it, which is never sent again); the credit and every invoice shown live per publisher in this page's `sessionStorage` (web/src/store-purse.ts), claimed until it settles or ends whether or not the sheet is open; the runs this tab launched are read back with their run tokens until they end (`RunView`: status, output, files, what it was charged; a run that ended with its charge pending says so, `runEnded`), and the credit line refreshes then; the credit lives in the tab, and **Your credit lives in this tab** shows the credential on request (Copy) and takes one pasted back (checked with `GET /public/credit`) — never in a URL

### `web/src/components/AppRail.tsx`

the COLLAPSED sidebar (the toggle beside "strut", `sidebarCollapsed` in localStorage): one tile per app — two letters, a hue from its key, pinned first, the usage dot — its title in a tooltip fixed to the window; a click opens the app. The sections stay mounted, hidden, so each keeps its scroll

### `web/src/components/AppWithPanel.tsx`

an app's page with a SIDE PANEL beside it (plans/jamie-app.md §4, §4.1): what the app cannot show in its own document (`frame-src 'none'`, `run/files` 2 MB) it hands over as a strut deep link through `ui/open-link`, and this host opens `?artifact=<served path>` (`isServedFilePath`: a job's files, a run's artifacts, a peer's read-through) through ArtifactViewer (`solo` + `onClose`) and `?app=<key>` (another app, a peer's too) through AppHost under a title bar, instead of navigating away — the page keeps its frame and its state. A third: `?job=<id>&hold=<kind>`, what a job holds at an address (a pod's app — Jamie's job card links it): `PanelHold` reads the address from the job (`GET /jobs/:id/urls`, a member's session too), never from the link, and frames it when `frameableHold` allows (http(s), never this page's origin) in an `<iframe>` sandboxed to its scripts, forms, storage and popups — no navigating this page away, no referrer — under a bar (`HoldBrowser`, Hive's UrlPanel): Back/Forward over the addresses entered there, Reload (the frame remounted, spinning until it loads), an address pill that never shows the sign-in link's token (`holdAddress`: the hold's origin and "/") and takes a path or an address (`holdNavigation`: the hold's own origin, or that of another of the job's `urls` such as a pod's other frontend, in the frame, any other http(s) address in a new tab, nothing else anywhere), Open in a tab and ✕; a hold that is gone says so. The address is on another site (a pod's on the pods domain), so a sign-in that needs its cookies holds in the frame only when they are `SameSite=None; Secure; Partitioned` — the tab always works. `panelTarget` (app-links.ts) decides; a new link replaces the panel's content (an app's new input in place), ✕ closes it, its left edge resizes it (`WidthResizer`, `--app-panel-width` on `.app-split`, `strut.appPanelWidth` in localStorage), and in a container under 760 px it lies over the page (a container query). The panel's own app links the same way. A link to the page itself, an app link with `&open=page` (`pageOpen`: that app as the page, the panel's own app too), a workflow, a run or a job goes to the caller's `onNavigate` as before. Not in the address bar: a reload closes it. No panel for a visitor's page. Used by the canvas-area host (app.tsx) and SoloApp.tsx, not by the job timeline's or the viewer's app

### `web/src/components/AppsPage.tsx`

the apps BESIDE A RAIL (`?apps=1`): what the desktop app (the `jamie` repo) opens its window on, and a MEMBER's page (plans/member-rights.md) when no link names an app or a file — the apps as a person uses them, none of the shell. A 52 px rail on the left: strut/jamie first, then the apps pinned as tabs, A–Z (`pinned`, `PUT /apps/:name/pin`, the flag every host reads — pinning holds an app that follows latest at the version it shows, so the builder's later publishes are drafts the side panel's version chip makes live), then any other app opened here (a ✕ on hover takes it off), each the collapsed sidebar's tile (AppRail.tsx `appInitials`, `hueOf`) with its title in a tooltip fixed to the window; All apps at the foot, a grid (`GET /apps` through `orderApps`: strut/jamie first, then A–Z, so a pin moves no card; read again each time it opens and after a pin) with a search over title, name and description, a click opening the app and a pin toggling `pinned` (not for strut/jamie, which is always first; none on a member's page, whose session may not pin). The app picked fills the rest through SoloApp (its brand, side panel and input), each opened app staying MOUNTED, hidden (`hidden`), so switching back is instant and a streaming turn goes on. SoloApp's `onOpen` takes a link that asks for another app as the page (`open=page`) — picked on the rail, the list read again when it has not seen the app (just built), instead of loading it over the window, which a native window has no Back to undo — and `onInput` an app's input in place. The address follows what is on screen (`replaceUrl`: `?apps=1&app=<key>&input=<its input>`); no app named: strut/jamie, else the first pinned app, else All apps. index.html gives `?apps=1` the apps' look (`html.solo` / `solo-light`, `&theme=light`) before the bundle; a member's page sets it on mount. `.apps-page*` in components.css, over `.app-solo`'s variables

### `web/src/components/SoloApp.tsx`

Drawn in the APP's look, not strut's: `html.solo` (index.html, before the bundle) and `.app-solo` use the kit's neutral surface (`#0a0a0a` / white with `theme=light`) and muted text, and the brand's variables (`api.getBrandStyles(visitor)`: `GET /brand`, or `GET /public/brand` on a visitor's page; none for another server's `from`) are set on `.app-solo` itself, so the loading text, the Back bar and the app share one font and color from the first paint. Strut's own controls over the app — the account widget and its dot, the sign-in and payment sheets, the camera — read them too: inside `.app-solo` strut's tokens (`--surface`, `--text`, `--accent`, `--r-sm`/`--r-md`/`--r-lg`, …) are the brand's card, text, accent and corner radius, else the kit's defaults, never strut's navy and blue. AppHost hands a visitor's page the same public brand. `?app=<key>&solo=1`: the page ALONE, nothing of strut's around it, for a native host's web view (plans/apps.md §7.4) — `App` renders it in place of the shell, so it reads only the listing the app is in (`GET /apps`, or that one peer's `GET /peers/<id>/apps`; `parseAppKey`) and the app's files: no workflows, step types, other peers or `/runs/active` poll. A key ending in `@vN` (`bench@v3`, an import's pin) shows that version instead of the live one — a held app's draft, for `app/look`; one ending in `@preview-<hex>` an unpublished build `app/look { path }` hosts, no listing read (the lookup is `useListedApp`, web/src/use-listed-app.ts, which the side panel shares). `&theme=light` (or `dark`): the theme it hands the app (`soloTheme`, app-links.ts), for a host whose own page is light; dark without it. No `ui/message`; a link to itself is its input in place (the address bar follows); a link to another app with `&open=page` (`pageOpen`, app-links.ts) asks for it as the page: framed, the host is posted `strut:open` (embed.ts `openInHost`) and the page stays; alone (Peel's web view), it goes to its own address with that app and input (`soloPageAddress`, a new history entry); not on a visitor's page; on a VISITOR's page (`&public=1`, not `&from=`), a link to another app of the public view opens it in place (`publicAppHop`, app-links.ts: `solo`, `public`, `theme` kept, `&back=<this app>`), and a page with `&back=` draws a Back bar (`.app-solo-back`) that goes back in history, except in Peel's web view with history behind it (`nativeWalletOf(window)`: the `strutWallet` handler Peel installs at the document's start), whose own bar draws Back — how strut/tasks's dashboard opens a task type of another app; a file or another app opens in the SIDE PANEL inside this one page (AppWithPanel.tsx) — how Hive and Peel, which frame this page, show what the app cannot frame — and anything else a new tab. Beside the rail (AppsPage.tsx) the page around it owns the address: `onOpen` takes an app asked for as the page and `onInput` this app's input in place, never written to the address here, and a new `input` prop is the app's new input in place; the link to paste is the rail's (`apps=1`). `&public=1`: a VISITOR's page (plans/public-surface.md §5) — `GET /public/apps/<name>` and its document, AppHost's `visitor` relaying to `POST /public/mcp` with no credential of the UI's — its visit, and the credit a priced launch's sheet bought (plans/paid-runs.md §10); what the store frames from a publisher's server. `&public=1&from=<base>` (./page: `solo` implied, for anyone; a `from` it does not open is a page saying why, never this strut's app of the same name): ANOTHER strut server's public app, read from that server with this UI as its host — what Peel opens for a stranger's page, so the wallet bridge sits beside Peel's own UI and never a stranger's copy of it (specs/API.md §17.9)

### `web/src/components/IndexPanel.tsx`

the Publish dialog's **Index** tab, only on an index strut (plans/index-listing.md §3): the listing requests WAITING for the operator — name, key, host, what its catalog holds, why it waits (a takeover in red) — with Approve and Refuse (a reason the publisher reads), the LISTED rows with their last read and Delist, and Add by hand (`PUT /index/:prefix`). The shell asks `GET /index/requests` once (a 404: no index, no tab) and, on an index, every minute: a dot on the tab and the Publish button while any wait

### `web/src/components/EarningsPanel.tsx`

the Publish dialog's **Earnings** tab (plans/paid-runs.md §8): the wallet's balance in sats and at the rate, **Add sats** (DepositDialog.tsx; disabled with no wallet that receives) and **Withdraw** beside it (disabled, saying why, without a pay credential: `withdrawBlocked`), the credit still owed as service, once any worker was paid **Owed to workers** (sats at the rate, held and withdrawable, plans/human-steps.md §8.1) and under the balance whether it covers that (red when short), the books' check (received + added − withdrawn − fees against the balance), the sends on their way (each with **Read it now**, and **Record as paid** / **Drop** once stale or sent through a wallet no longer set); a range (7 / 30 / 90 days, all time); earned, cost, margin, received and withdrawn tiles; by item (with each price) and by day (an Added column when any sats were added by hand, a Workers column — sats accepted less taken back — once any worker was paid); once any worker was paid or a payout is on its way, a **Paid to workers** tile beside Withdrawn (sats received, withdrawals and fees), a line for payouts on their way (`workers.outMsat`) and a worker's payout marked in the sends on their way; **Buying** (BuyingSection.tsx: `GET /remote/credit?balance=1`, per server the credit left, held, bought, when it ends, a purchase still being paid with Drop — `DELETE /remote/purchases` — and the remote runs waiting; buying itself stays an accepted `remote/buy-credit` proposal); the wallet's settings at the bottom (`GET`/`PUT /earnings/wallet`: provider, receive and pay credentials, Remove). `GET /earnings` twice (by item with the wallet, by day)

### `web/src/components/DepositDialog.tsx`

**Add sats**, over the Publish dialog: an amount (presets, dollars at the rate), `POST /earnings/deposit`, then the invoice as the payment sheet's QR (`qrSvg`, a `lightning:` link) with Copy and Open wallet, read every 2 s (`…/deposits/:hash/read`) until it settles (Added: N sats, and the tab reloads) or expires; closing it loses nothing — the server keeps reading the invoice

### `web/src/components/WithdrawDialog.tsx`

Withdraw, over the Publish dialog: a BOLT11 invoice pasted and READ with the server's own reader (src/payments/bolt11.ts via web/src/earnings.ts `readWithdrawInvoice`) — the amount it asks in sats and dollars, its description, its expiry, its network when not mainnet (the wallet judges it), the fee cap (the LSP's limit; the NWC wallet's own), a warning past the most that can go out (`maxWithdrawMsat`: the whole balance with the Sphinx provider, less the fee with NWC), and a REFUSAL when the amount and its fee cap out would leave the wallet short of what workers are owed (`shortOfWorkers`, plans/human-steps.md §8.1 ruling 7: 5a warned, 5b refuses): the message says how short and the most that may be withdrawn, and Review and Pay stay off, as the route's `409 short_of_workers` would refuse it — beside the balance, the credit owed as service and, once any worker was paid, what workers are owed; **Review**, then "Pay N sats … ? It cannot be taken back."; `POST /earnings/withdraw` with the amount shown; the answer as paid (fee, payment hash), sent-not-settled (Ask again), failed (the wallet's words, Try again), or refused (`withdrawRefusal`)

### `web/src/components/EarningsLine.tsx`

one item's earnings in a line — price, runs, failed, earned, cost, margin — and `useEarnings(q)` (`GET /earnings`, null when this credential may not read it): the Public view's runnable row ("Here, all time"), the Workflow flyout (under the tabs, "Sold"), a package's page in the Packages tab ("Earnings here": `package=`, the items its newest release holds by their names here, summed, then each), and each installed package's row ("Sold here", one `by=package` read)

### `web/src/components/PublishDialog.tsx`

the topbar's **Publish**: one dialog, tabs named for what a person does — **Public view** (`public`, PublicViewPanel.tsx: what anyone uses here live, with a link), **Package** (`packages`, PackagesPanel.tsx `part="share"`: the publisher, the packages published here, packages kept in git), **Store** (`get`, PackagesPanel.tsx `part="get"`: find and install, what this server follows and has installed; `?install=` opens here) and **Earnings** (EarningsPanel.tsx); **Index** on an index (IndexPanel.tsx). Each tab opens with an intro card in plain words (`TABS`: the question it answers, the answer, an example), so anyone can tell the tabs apart without strut's terms. A tab mounts when first shown and stays mounted, so a Public view draft survives a look at another tab (the tab carries a dot while it has one); one height for all, the tab's body scrolling between the tabs and Close; the button opens on the tab used last (`publishTab` in localStorage, default Public view); a disabled button in the dialog is dimmed (`.publish-dialog .btn:disabled`), so the one you can press stands out, and Earnings' Withdraw is primary only when it can be used

### `web/src/components/PublicViewPanel.tsx`

the Publish dialog's **Public view** tab (the public view; plans/public-surface.md §2, decisions 19–20): what anyone can read on this server, live and read-only — **Listed in the store** last, below what is shared (ListingLines.tsx in its view mode: one line per followed index, **Show on <index>**, the name asked when unset, Shown / Waiting / Refused, Stop showing or Take off; plans/public-view-listing.md §5) — the record (`GET`/`PUT /public-view`) as rows per kind (an app with its reads, "Open as a visitor" and its link, and a **Domain** box: the app's own domains, the record's `domains`, typed with commas or spaces, a pasted address cut to its host — plans/public-surface.md §9; a workflow or a step as a row of three boxes — its definition, its runs (a workflow's; ticking them ticks the definition), and **anyone can run it** (plans/paid-runs.md §2), which opens its price: base, markup, per-run cap, daily cap, what the launcher reads, the reserve it derives, the closure's `spends` / `acts` / `code` chips and what its runs here cost over 30 days (`GET /public-view/runnable`), the save's checks said first, and for something that acts or runs code a tick before Save; Concept roots), a SIGN-IN section, titled "(all apps)" with a line saying it is one setting for every shared app, now and later (plans/app-repos.md §5: the methods a visitor may sign in with, a key per domain, each visitor's daily writes and launches — the record's `visitors`), an Add bar (`PickName`: a themed list under the box, filtered as one types, with each item's description, what is shared already left out, the person's own first and strut's seeded ones under "Built into strut"; a click or ↑ ↓ Enter picks) whose app or workflow asks `GET /public-view/needs` and shows the cascade pre-checked, every line with what it exposes, Save (a bar held at the bottom of the tab while there are unsaved changes) writing the whole list and saying which apps it held; its pure parts in web/src/public-view.ts (tested)

### `web/src/components/ParamsPanel.tsx`

the Params tab: edit the workflow's `params` (edits → Publish, a new version)

### `web/src/components/VersionsPanel.tsx`

the Versions tab: every version newest-first with its run counts (GET /workflows/:name/versions, attributed by the run's recorded workflowHash, over the newest 1,000 runs — a hint says so when there are more) + View / Make active (rollback via PUT /workflows/:name/active — publishes nothing) + a YAML toggle per version: the file as published (GET /workflows/:name/:version, fetched on first open), read-only in SourceCode; a version that came from a package says so — "installed from" (or, an edit carrying it forward, "forked from") `<package> <version>`, off `upstream` in GET /workflows/:name

### `web/src/components/PackagesPanel.tsx`

the Publish dialog's **Package** and **Store** tabs, one component split by `part` (plans/packages-ux.md): where packages live — names stay bare where they are made and the sidebar knows nothing of packages. The dialog's look is one block at the end of components.css ("The Publish dialog's look"): a header with its own close X (no footer bar), and ONE CARD (`.share-card`: a tinted kind icon, the name, a quiet ✕ that stops sharing) for every shared workflow, step, app, Concept tree and published package; what a card allows is TOGGLE CHIPS (`.share-toggle`, checkboxes underneath: Anyone can run it, Show how it's built, Show past runs), and a runnable card's price line ends in a **Price and limits** link (`.share-more`). The tabs are short nouns, each with a caption under it that says who does what where (`hint` in `TABS`, `.publish-tab-hint`): **Package** first (people install it on their own server), then **Public view** (people use it on your server), **Store** (install what others published), **Earnings**. Every tab opens with a ONE-LINE intro (`Intro` in PublishDialog.tsx, `.publish-intro`): the question and the answer cut short, inside the scrolling body so it scrolls away; hover reads the rest, a click opens it in place. Adding comes BEFORE the list on every tab (Public view's "Share something" bar, Package's New package row), so a long list never pushes it down. In Public view a runnable row's price and limits fold to one line (a Free / price badge, what it reaches, its runs, **Price and limits**), held open while a tick, a refusal or a warning needs the person. Package is ONE STEP AT A TIME (`.publish-step` cards): with no publisher name, only "Step 1 of 2: Pick your publisher name" is drawn; with a name and no package, "Step 2 of 2: Create your first package" (the name shown as a `<publisher>/` prefix before the box); after that the list with a New package row. No control is drawn disabled waiting on an earlier step. The keys fold under "Keys, for a server that follows yours", and PackageRepos.tsx under "Advanced: a package kept in git" (open when a repo is; its Commit panel's message starts from the one the agents who made the edits saved, `RepoInfo.message`, until the person types; a GitHub fork, `RepoInfo.forkOf`, has a "fork of <owner/name>" badge on its row, and its Commit panel says where each choice goes: a new branch's pull request into the repository it was forked from, a straight push onto the fork's own branch with no pull request). Its head is the PUBLISHER — the name, set once (`PUT /publisher { name }`, the first segment of every package published here; nobody types it again) beside the key — and, once there is a public key, one line per followed index: **List on <index>** (a form: this server's address, prefilled from the page, description, homepage, also its public view), then **Listed** (read off the index's signed card; "· public view shown" with the live row), **Waiting for approval** with Withdraw, or **Refused**, and Change / Take off (`/publisher/listings`, plans/index-listing.md) — ListingLines.tsx, shared with the Public view tab. **Here**: the packages this strut published (the catalog's), one row each with the newest version, and **New package** (one segment, under the publisher). A row opens the PACKAGE PAGE: every workflow here by category with a checkbox (`pickerGroups`: an installed package's, a seed's and a service's left out; a filter past eight), apps, Concepts (a typeahead, on a graph; each chip "with its pages" or "alone", `conceptsAlone`); the boxes start as the newest release left them (`GET /packages/:publisher/:name/items`); **Comes along** reads a dry build of the picks (`POST /packages/build { dryRun: true }`: the subflows, steps and apps it carries, the picks the host keeps, what the installing strut must already have, the secrets it needs, or the refusal); version after the newest release, channel (`stable`), description, the peers the publish will ping, **Publish** → `POST /packages/publish`, its answer or the refusal verbatim, then the releases newest first with what each channel holds — a channel moved to any release (a rollback), the package taken out, or **Make public** (the channel `public` marked and moved: the release listed in the public catalog, sealed by the publisher's second key, for anyone; a public channel's badge says so, and the head shows the public key beside the fleet key). Below, read only: what it FOLLOWS (a bundle badged `bundle`, with each part's ref, commit, error, the secrets it waits for and a package another subscription holds; a subscription's own waiting secrets too) and has INSTALLED (with `door`; `InstalledItems`). A TEAM's package (`GET /packages` gives it `team` and `changes`: one followed from another server's `main`, plans/private-registry.md §3) is badged `team`, and its item rows also say `new here` (made here, not the team's yet), `yours set aside` (the team changed it; the title names the edit's version in its history) and `replaces the team's` (a locked edit the team has since changed). An edit of one has a LOCK at the row's end, a single quiet icon (`.package-item-lock`, `LockIcon` / `UnlockIcon`; `api.lockPackageItem`, `PUT /packages/:publisher/:name/lock`): locked, the edit stays when the team changes the item. No other package's rows change: one followed from git keeps "a fork stays a fork". Never from a workflow's flyout. A person's act — no builder or `meta/*` tool publishes

### `web/src/components/AutomationsPanel.tsx`

the Automate tab: list (toggle / Run now / last run) + editor (repeat form, live "next runs" preview from the server, inputs with fire-time tokens)

### `web/src/components/ChatFlyout.tsx`

AI workflow-builder chat (detached launch + reattach; chatId in localStorage; renders the open question's form; the context meter in its header)

### `web/src/components/Transcript.tsx`

the entries renderer (bubbles, tool chips, notices, marks) the chat flyout and the thread view share

### `web/src/components/JobTimeline.tsx`

the selected job in the canvas area (plans/jobs-sidebar.md §3): header + totals, deliverables (cards → ArtifactViewer / a link / inline content; a peer-tagged one `{ peer, via?, job, path }` badged `@<peer>` and opened in the viewer through the peer's read-through — `linkOf` maps it with `peerArtifactPath`, `/peers/<peer>[/peers/<via>]/jobs/<job>/files/<path>`, and never takes a strut-relative url of the peer's as local; RunOverview's artifact list shares `linkOf`), the thread TREE (a thread row with totals; its turns with time, run link, tools, duration, cost, context, artifact chips marked current/superseded; spawned threads nested), every node the job's agents touched (AccessedNodes over the fold). A turn's run id opens that run on the canvas with the flyout on its step; `transcript` opens ThreadFlyout. A `kind: "app"` deliverable — a workspace app by name and version (the builder's; `api.hostableApp`) — opens in place under the cards — the first one by default — in JobAppPanel.tsx: AppHost under a bar with Reload, Expand (the viewer) and "Under Apps"

### `web/src/components/ThreadFlyout.tsx`

one thread read back, read-only (§4): the turn's `?full=1` transcript rendered by Transcript with a mark at each turn's `offset`, the system prompt collapsed on top, no input box

### `web/src/components/ElicitationForm.tsx`

the builder's question at the end of the transcript: a form (Submit / Decline / ✕) or, for a secret, a password field posting to the /secret endpoint — the page a host's link opens (?chat=&elicit=)

### `web/src/components/ConfigField.tsx`

field renderer driven by Zod-derived FieldDesc (+ the node-name typeahead for a field with `nodeType`, via graph-search)

### `web/src/components/CreateDialog.tsx`

new-workflow dialog

### `web/src/components/EventsPanel.tsx`

bottom run-events panel: the log, and beside it an `aside` column (RunOverview)

### `web/src/components/RunOverview.tsx`

the run at a glance, right of the event log: status + job chip, Cost and Model calls tiles (a public run's **Charged** beside Cost: its charge and the reserve it held, `GET /earnings/entries?runId=`, plans/paid-runs.md §8), the spend split by who spent it, the run's time, the files the launch ATTACHED (`run.start.attachments`, folded by run-overview: each opens in the viewer, or downloads when nothing renders it, with a download button beside it), the declared artifacts (`GET …/runs/:runId/artifacts`, the viewer) + its file listing, the timeline (hover card: time range, cost, calls; a click opens the step's flyout or the child run), then Claims (`GET /workflows/:name/evidence?runId=`) and the output, folded

### `web/src/components/EventsResizer.tsx`

drag handle for events panel height

### `web/src/components/Markdown.tsx`

tiny markdown renderer for chat output (headers, lists, fenced code, quotes, pipe tables, inline marks); `resolveLink` (the viewer's) turns a link whose target the caller can show into an in-place open, and is the only way an image renders — nothing but the scope's own files is loaded. A ```mermaid block is MermaidBlock (below): a Concept page's map of its systems in the Store, a markdown file in the viewer, a chat message

### `web/src/components/MermaidBlock.tsx`

a ```mermaid block drawn as a diagram: `mermaid` (the full package, web/package.json) is a chunk of its own — Vite splits `mermaid.core` (~670 KB) and each diagram type's chunk (a flowchart's ~66 KB) out of the main bundle — loaded the first time a page has a block. Drawn in Mermaid's `dark` (the UI is dark) as an IMAGE through the kit's `diagramImage` (kit/src/folds/diagram.ts, the same as strut/views' MermaidDiagram), so nothing in it runs or reaches the page; text Mermaid cannot read stays a code block under "Diagram not drawn:" and where it stopped (`.md-diagram*` in components.css)

### `web/src/components/RunInputPopover.tsx`

input-payload editor when triggering a run

### `web/src/components/SecretsDialog.tsx`

manage deployment secrets (write-only values; names+meta listed)

### `web/src/components/SourceCode.tsx`

read-only, syntax-highlighted source: a step's TypeScript (Lezer's TS parser) or a workflow version's YAML (`language: "yaml"`, the lang-yaml parser already bundled for YamlEditor) → `tok-*` spans colored in components.css — the Source toggle in the step editor + Step Info flyouts, the YAML toggle in the Versions tab

### `web/src/components/StepEditFlyout.tsx`

edit step (id / type / config / depends / options)

### `web/src/components/StepRunFlyout.tsx`

view a step's run I/O (leaf: input/output; container: aggregate summary); a parked step's "Waiting on" through WaitingOn, as the run overview's

### `web/src/components/WaitingOn.tsx`

what a waiting run (RunOverview's "Waiting on") or a parked step (StepRunFlyout) waits on: each `task:<id>` a button opening the box's Workers app on that task (`selectApp(<it>, "task=<id>")`, plans/human-steps.md §9.1; an installed package's app, src/apps/workers-app.ts) for a viewer it is listed to — `workersApp`, the app `GET /apps` marks `workers: true` in app.tsx's list, so an admin; anyone else, or any other source, reads the text

### `web/src/waiting.ts`

WaitingOn's pure part (tested, waiting.test.ts): `waitingParts(on, workersApp)` — each part, and for a `task:<id>` with the Workers app listed the app and its input (`task=<id>`); `workersAppOf(apps)`, the listed app marked `workers: true`, never a peer's

### `web/src/components/WalkView.tsx`

a graph_walk call in the chat: paced hop playback (live) / final state + replay (history), node detail, open run

### `web/src/components/WalkGraph.tsx`

d3-force graph of a walk (ported from hive): ONE simulation for the component's life, nodes kept by id, joins not rebuilds

### `web/src/components/FlyoutResizer.tsx`

drag handle on a panel's left edge: `WidthResizer` (a width property on a holder element, kept in localStorage; frames take no pointer events during a drag) — `FlyoutResizer` the flyout's (`--flyout-width` on `.shell`), AppWithPanel the side panel's

### `web/src/styles/base.css`

palette (CSS vars on :root), reset, type

### `web/src/styles/components.css`

shell grid, sidebar, flyout, dialog, events, chat, badges

Workflow bundles (`src/workflow-bundle.ts`, tested by workflow-bundle.test.ts): a workflow's flyout footer has **Export** (`GET /workflows/:name/export`: one JSON bundle of its active YAML plus, recursively, every literal `subflow` child — de-duplicated, cycle-safe; templated or absent children are listed in `missing`; a pinned child `version` exports the child's active version) and the sidebar's Workflows header has **Import** (ImportDialog.tsx → `POST /workflows/import { bundle, mode }`: new names are created at v1; for names already here `mode` `skip` leaves them, `version` publishes the next version unless the YAML is identical; one result per workflow).
