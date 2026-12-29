# The browser

The browser service behind the `browser/*` steps and the browser image.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| Browser     | `playwright-core` (pinned to images/browser's Playwright) driving a Playwright server, a CDP Chrome or a local Chrome, behind `ctx.services.browser`; `sharp` for the screenshot downscale (in the darwin desktop package its addon + libvips sit in `native/` like the others, `relocateSharp`). Both lazy-loaded |

## Browser

`ctx.services.browser` (`BrowserService`, `src/browser/service.ts`) is the
browser the `browser/*` lib steps drive — every Playwright call is one step,
the same steps are an agent's tools (`agentTools: ["browser/*"]`), and
`browser-capture` / `browser-explore` / `browser-watch` (seeded at boot,
`src/browser/seed.ts`) show the declared and the explored way through a site;
`browser-captcha` is the fourth.

- **Built by `createStrut`** from `BROWSER_*` (`BrowserService.fromEnv()`)
  unless the services bag already has a `browser` — a host's own wins, and
  its teardown is the host's. Building touches nothing: the first step that
  opens a page connects. A bad value is a boot warning (the steps then fail
  naming the missing service), never a failed boot.
- **A host's own browser** implements `StrutBrowser` (service.ts, exported
  from the package with the types its verbs take): every verb the
  `browser/*` steps and `app/look` call, run id first, and nothing else —
  so a change to a verb fails the host's build, not its runs. A verb it
  cannot do throws, saying why, and the step fails with that. strut's
  seeded browser workflows lean on `capture`, `verify`, `walkthrough` and
  `keep`, so on such a browser they fail where it refuses those.
- **A Browser MCP server** (`BROWSER_MCP_URL` + `BROWSER_MCP_TOKEN`,
  `src/browser/mcp.ts`): `McpBrowser`, a `StrutBrowser` that drives a
  visible Chromium through [Browser MCP](https://github.com/getcabal/browser-mcp)'s
  extension, in a container its operator runs (no headless launch, no
  remote-debugging port). Ported from conceptivehq/unblockable-browser's
  host adapter (Apache-2.0), with the stdio spawn swapped for MCP Streamable
  HTTP (the SDK, lazy-loaded) and strut's own deny list and screenshot
  sink. `browserFromEnv` picks it when the URL is set, else
  `BrowserService.fromEnv`; the URL beside `BROWSER_WS_URL` or
  `BROWSER_CDP_URL`, or without a token, is a boot warning. One MCP session,
  opened on the first call and again after the server drops it; the call
  the server answers 404 (it dropped the session: a restart, or its idle
  limit) runs once more on the new one, since it never reached the
  browser. Each run
  is a window of its own (`new_page` → its `Tab ID`, closed by `dispose`).
  Refs come from Browser MCP's aria snapshot (`[uid=@eN]` → `[ref=eN]`);
  selectors are `text=`, `role=…[name=…]` or CSS, found in the page;
  screenshots are the window's viewport. It refuses kept pages
  (`session`), `storageState`, a right click, `observe`, `state`, `tap`,
  `keydown`/`keyup`, `captcha`, `verify`, `walkthrough`, `look` and `keep`,
  each saying why, so of the seeded workflows only `browser-capture` and
  `browser-watch` run whole on it. **The server's contract:** MCP Streamable
  HTTP at the URL, a request without `Authorization: Bearer <token>` a 401,
  Browser MCP's own tools (`new_page`, `navigate_page`, `take_snapshot`,
  `evaluate`, `get_text`, `click`, `drag`, `fill`, `type_text`,
  `press_key`, `hover`, `wait_for_network_idle`, `wait_for_condition`,
  `wait_for_url`, `take_screenshot`, `close_page`) with their answer texts
  (`Tab ID:` / `Title:` / `URL:` lines; a snapshot's `Page changed:` line,
  then `role "name" [uid=@eN]` lines and `/url:` lines under links), in
  window isolation (`BROWSER_MCP_PAGE_ISOLATION=window`).
- **A browser registered at run time** (`RunBrowser`, `src/browser/mcp.ts`):
  what createStrut puts on `ctx.services` is its own browser behind a
  `RunBrowser`, which gives a run's page to the Browser MCP server
  registered as `browser` (`PUT /mcp-servers/browser { url, tokenSecret }`,
  specs/API.md "MCP servers") when there is one. It is asked at each run's
  first browser call, so registering one, removing it or changing its token
  moves the next run with no restart and no `BROWSER_*` change; a run stays
  on the browser it began on. The token is read from the deployment's
  secrets (the browser is the box's, not one person's); a registration with
  no `tokenSecret`, or a secret that is not set, fails the step saying so.
  `verify`, `walkthrough` and `app/look` open a session of their own, which
  a Browser MCP browser refuses: strut's own answers those whatever is
  registered, as it does the look that streams and the job's kept pages
  (`browser/close { session }`). The rest is "A Browser MCP server" above:
  the same contract, the same refusals, and `BROWSER_STEP_TIMEOUT_MS`,
  `BROWSER_RUN_BUDGET_MS` and `BROWSER_URL_DENY`. A host's own browser is
  never wrapped.
- **A package brings its browser as an image** (`requires.images` with
  `mcp.as: browser`, src/packages/images.ts; plans/package-images.md): the
  package declares the image, its MCP port and path, and the setting that
  is its token. strut never starts it; whoever runs the box adds it (on
  Stadeum, an admin on the Packages page). Once it answers on strut's
  network and lists Browser MCP's tools (`BROWSER_MCP_TOOLS`), strut
  registers it as `browser` with that setting as its `tokenSecret`: at the
  install, at boot, or within a minute of the container starting. A
  registration a person made for another server is left alone. One that
  stops answering stays registered, so its runs fail and say so rather
  than move to strut's own browser. Uninstalling the package removes the
  registration. Before the container answers, the package's workflows use
  strut's own browser. This replaced finding a container by the package's
  name (`adoptBrowserBeside`, 2026-12-02).
- **Per run:** one context + page per `runId` (a subflow and an agent's tool
  calls share the run's), closed by the run-end teardown (`dispose`, chained
  into `services.onRunEnd`); `strut.close()` drops the connection.
- **Kept pages — the job's, not a run's:** `browser/keep { session }` moves
  the run's page onto its job, `browser/open { session }` opens it again in
  a later run (`resumed: true`, where it was; `url` only on a new page). A
  run attached to one reaches it with every verb, and its end only lets go.
  The job holds it (`browser:<session>`, released by `browser/close {
  session }` when the job is deleted or swept); it closes after
  `BROWSER_SESSION_IDLE_MS` idle or a call timing out, the hold going with
  it. What a person must act on between turns lives here.
- **Captchas a PERSON solves** (hive's captcha card): browser-explore keeps
  the page and stops; the job runs `browser-captcha { session }`, which
  crops the challenge and writes `shots/captcha-<round>.json` beside its
  crop in code (`src/browser/captcha.ts`, to hive's `parseCaptchaManifest`:
  a bare image name, the page's host as `site`); the job lists it as
  `{ id: "captcha", kind: "captcha", path }` and ends its turn with `ask`.
  The answer comes back as `[captcha-answer] { round, site, taps | text |
  skip }` (taps: fractions of the crop) → `browser-captcha { session,
  answer }` taps it (`browser/tap`, the same element) and verifies →
  solved → `browser-explore { session }` goes on. Never solved by a model.
- **Version lock:** `playwright-core` is pinned to images/browser's
  `PLAYWRIGHT_VERSION`; the server refuses a client on another
  major.minor. Bump the Dockerfile, the package and the compose tag together.
- **An app, through strut's own host** (`lookAtApp`, the `app/look` step):
  strut's UI loaded from `STRUT_ORIGIN` (`https://strut.invalid`, never
  resolved) with every request answered by `app.fetch` in this process
  (`serveStrut`, wired by createStrut when it serves the UI), marked
  in-process with the run's actor and role (auth.ts `lookRequest`) — so it works over a Playwright server,
  a CDP Chrome or a local one alike, with no route from the browser to
  strut and no credential in it. A session of its own, closed after.
  The role is the person's the run is for: an admin's only when `isAdmin`
  (src/proposals.ts) answers a clear yes, else a member's, so a run nobody
  is named on looks as a member. The gate holds a look to a member's routes
  whoever it is for (strut's page alone with one app needs no other), and
  its `/mcp` is `step_run` alone. A member's look at an `admin: true` app is
  refused before a page opens. In an admin's look (`AppToolDeps.look`) a step
  is called as an admin only when it declares `effect: "read"`, and one that
  declares `effect: "write"` is not a first-party page's: an agent drives the
  page, so nothing that moves money, changes what an admin sets or stands
  for a person's click (an Accept, a merge, a secret, an account link) is
  done from one. The same holds for `POST /apps/:name/screenshots/take`,
  whose role is the caller's. An app's own writes are real calls, as when a
  person opens it.
- **A hosted page** (`hostApp`, `withHosted`, `hostedShown`; the journey
  runner, src/journeys/ and docs/apps.md "Journeys"): an app opened as
  `lookAtApp` opens it, but answered by ANOTHER strut in this process (a
  journey's throwaway copy: `host.strut`, its channel socket none unless
  given), on a session under a key the caller names and keeps until it
  disposes it. `host.init` runs in the host page before its own scripts
  (`page.addInitScript`: the journey's fake camera and wallet);
  `host.network` is asked at every request — `offline` aborts it
  (`internetdisconnected`), `slow` answers it `SLOW_NETWORK_MS` late. The
  page is routed once (`routed`); a later `hostApp` on the same key goes to
  the next app in the same page, a history entry the host's Back returns
  through. `withHosted` runs a function on the page and the app's frame
  under the per-call cap, as every verb is bounded. Not on `StrutBrowser`:
  the journeys capability takes strut's own `BrowserService`
  (`playwrightOf`).
- **A look that streams** (`streamApp`, `GET /apps/look/stream`,
  `src/browser/look-stream.ts`; stadeum plans/call-canvas.md §6.2): an app
  opened as `lookAtApp` opens it (the same `openApp`), at 1280×720, kept
  open while a WebSocket is, its frames sent as JPEG from Chrome's
  screencast (`Page.startScreencast` on `context.newCDPSession(page)`,
  which a Playwright server carries as it carries every call). Chrome sends
  a frame only when the page paints; each is acked at once, and at most 5 a
  second go out, the last of a burst always. It counts against
  `BROWSER_SESSIONS_MAX` with the kept pages, under a key no run has
  (`\0stream:<n>`), with no budget and no idle timer; closing the socket
  closes the page, and the page closing, crashing or the browser going
  away closes the socket (`1011`, the reason in a text message first). The
  upgrade is admitted through createStrut's one gate as the person
  (`upgrade`, as `/rooms` and `/channels` are), not with `/audio/stream`'s
  key check: the page runs as someone, with that person's role: an admin's
  for an admin's session or a token on an admin's Peel link, a member's for
  any other person token and for the key with `x-strut-actor`, which says who
  and not what they are (an `admin: true` app is then a 403). Not over CDP; strut's own
  `BrowserService` only (a host's browser or `McpBrowser` is a `503`).
  `npm run test:app-look` runs it against a real browser. The 5-a-second
  cap is `frameThrottle`, which `screencast` shares.
- **Scale pages** (plans/scale-tests.md item 6; docs/apps.md "SCALE
  RUN"): a scale run's phones. `holdScalePage(key)` holds a key as one
  before `hostApp` opens it: no budget and no idle timer, open until
  `dispose(key)`, and counted against a cap of their own,
  `SCALE_PAGES_MAX` (24, `scalePagesMax`), apart from
  `BROWSER_SESSIONS_MAX`; one more throws. `hostApp { visitor: true }`
  opens the app as the public view serves it (`&public=1`), a visitor's
  page — the scale run hosts the TARGET's page this way, with a fetch that
  sends every request to that box (src/scale/phone.ts). `screencast(key,
  onFrame, size, quality?)` hands on an open page's paints as JPEG at most
  `size`, at most 5 a second (`frameThrottle`), until `close` or the page
  goes (`castPage`, which `streamApp` uses too): the page as it is first
  (Chrome sends a frame only when the page paints, and one already drawn
  may not paint again), and its last look as `close` is called, so a
  page that closes within a second still shows where it ended.
  `resize(size, quality?)` restarts it at another size, the page as it is
  first (a wall's focused tile, at full phone size). Not over CDP.
  `npm run test:scale` plays a phone in a real browser.
- **Credentials:** a logged-in session is a Playwright storage state saved
  under Secrets (`browser/state` writes one for a human to paste) and loaded
  by `browser/open { storageStateSecret }` — the value never reaches a model.
- **Screenshots** land under the run's artifacts, or the job's directory on a
  job run (so a host can read a child run's shot by the job), and each tells
  a listening host (`jobCallback`) as it lands. `sharp` makes the 0.6× copy
  a model is shown; the record keeps the full frame.
- **Which browser took it** is on every shot as `browser`, said by the
  browser as it saves it (`saveShot`'s last argument): strut's own is how
  strut reaches it and its Chromium (`Playwright · Chromium 142`, `CDP · …`,
  `local · …`, from Playwright's `browser.version()`); a Browser MCP server
  is its URL's host and the Chromium its page's user agent names
  (`unblockable-browser · Chromium 142`, read once per run). It rides on
  the steps' outputs (`screenshot`, `capture`, `verify`, `walkthrough`,
  `app/look`), the image's `job.update` (`detail.browser`), and a
  walkthrough's manifest and updates (one browser per recording). Which
  browser a run's page is on is decided at run time (`RunBrowser`), and a
  check or a walkthrough is always strut's own, so nothing else on the
  record says. A host's own browser that passes nothing adds nothing. In a job's directory,
  shots, walkthroughs and captcha rounds are written at their real paths,
  never through a link out of it (docs/security.md "Links").

## Files

What each file and folder in this area is, in the order of the tree.

### `images/browser/`

a second image, nothing of strut's in it: a Playwright SERVER (`playwright run-server`, the package baked in, tini, non-root) for hosts whose steps drive a browser over a websocket. `.github/workflows/publish-browser.yml` pushes it to ghcr.io/stakwork/strut-browser when this directory changes on main, tagged with the Playwright version its Dockerfile pins — the connecting host's `playwright-core` must be on the same major.minor (strut's own, package.json, is pinned to it). The compose file's `browser` service

### `src/steps/lib/browser/`

browser/* — one Playwright call per step, each a thin wrapper over one verb of `ctx.services.browser` (src/browser/service.ts): open, goto, back, close; snapshot (the accessibility tree, interactive elements tagged [ref=eN]), text, evaluate, observe (console / page errors, failed requests, 4xx/5xx since the last call); click, fill, type, press, keydown / keyup (a key HELD until let go of — no settle, so the time between is the hold; a declared list lets go of what it left held), select, hover, scroll, wait — by `ref` from the last snapshot (reset by any navigation) or a Playwright `selector`; screenshot (shots/NNN.png under the run's artifacts, or the job's directory on a job run; the 0.6× copy rides to a model via withMedia); capture (open → a declared list `{ do: <verb>, … }` → settle → shoot); verify (the same list + `expect`, answering in the check contract — the page failing is a result, the instrument failing throws) and walkthrough (verify with a frame per captioned step: walkthroughs/NNN/ + walkthrough.json; it returns `artifact`, the recording as a deliverable naming the MANIFEST, for the agent to list as given — an agent told to list "that path" once listed the directory, and the person got a folder listing); state (the storage state to state.json, for a human to paste under Secrets and load with open's `storageStateSecret`); keep + open/close `{ session }` (a page the JOB keeps across runs, held on the job as `browser:<session>` with browser/close as its release step); tap (clicks at fractions of an element's box — a person's taps on its crop); captcha-ask (the challenge's crop + the manifest hive's captcha card reads, shots/captcha-<round>.{png,json}, written in code) and captcha-state (a round's state on that manifest). Grantable as `agentTools: ["browser/*"]`; the job seed grants verify + walkthrough

### `src/browser/`

the browser behind `ctx.services.browser` (the browser/* steps): mcp.ts — `McpBrowser` (a Browser MCP server over HTTP, `BROWSER_MCP_URL`), `browserFromEnv`, which createStrut calls to build its own browser, and `RunBrowser`, which createStrut wraps that in: a run's page on the Browser MCP server registered as `browser` when there is one (`registeredBrowserIn`), a check, a look and kept pages on strut's own (`playwrightOf` names the Playwright service behind it); `BROWSER_MCP_TOOLS`, what a package's image must list to be registered as `browser` (src/packages/images.ts); service.ts — `StrutBrowser` (the verbs the steps call: what a host's own browser implements) and `BrowserService`, strut's own: ONE lazy Playwright connection and a context + page per run keyed by runId, closed by createStrut's run-end teardown (`dispose`); three backends from env (`fromEnv`): a Playwright SERVER (`BROWSER_WS_URL` + `BROWSER_WS_PATH`, images/browser), a real Chrome over CDP (`BROWSER_CDP_URL`: one page per run in the profile's own context — no viewport, storage state or state export), else a local headless Chrome; a per-call timeout whose loser closes the context, a per-run budget; a check (verify, walkthrough) in a session of its OWN, signed out, as the verify pass will replay it; a KEPT page (`job:<job>/<session>`) the job holds across runs — runs attach to it, `dispose` only detaches, an idle timer instead of the budget, at most `BROWSER_SESSIONS_MAX`, not over CDP; a look that STREAMS (`streamApp`: an app's page held open, Chrome's screencast handed on as JPEG, counted with the kept pages, no budget or idle timer); SCALE PAGES (`holdScalePage`, a scale run's phones: no budget, their own cap `SCALE_PAGES_MAX`, 24), `screencast` (any open page's paints as JPEG, at most 5 a second, `frameThrottle`) and `hostApp { visitor }` (a public view's page, `&public=1`). look-stream.ts (`GET /apps/look/stream`'s socket: a frame a binary message, an error a text one then `1011`, the page closed with the socket). captcha.ts (the captcha manifest, to hive's parser), settle.ts (network idle → fonts → two frames, each bounded), shot.ts (where a PNG lands — the run's artifacts or the job's directory, `job.update` to a listening host — the browser that took it, and the 0.6× model copy via sharp), walkthrough.ts (the recording directory + manifest), verdict.ts (verify's verdict, pure), deny.ts (`BROWSER_URL_DENY`: schemes, CIDRs, hosts — checked before a navigation and on the landed URL), seed.ts (seeds the four browser workflows at boot, `browserWorkflows: false` opts out). `npm run test:browser` runs service.live.test.ts against a real server
