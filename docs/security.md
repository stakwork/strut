# Auth, secrets and the env boundary

Who may call what (the key, sessions, peer and person tokens, members, visitors), the secret stores, and the boundary that keeps the environment away from steps.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Auth

`STRUT_API_KEY` is a **deployment-scoped shared secret**. Set it on every
container in the compose (strut and any service that registers steps).

- **Unset (dev mode):** every endpoint is unauthenticated. Strut logs a
  one-time warning at boot so the lax posture is visible. A host that
  authenticates requests itself (mcp's `labAuth` in front of `/lab`) runs
  strut this way.
- **Set (production):** **there are no public endpoints.** One gate in
  `createStrut` sits in front of every route — reads, runs, publishes, chat,
  artifacts, transcripts, and any route a host mounts on `strut.app` later —
  and requires `Authorization: Bearer <STRUT_API_KEY>` (or `?key=`, for what
  a browser loads without headers). Anything else returns `401`. Two things
  are served without it: the UI's own files (`/`, `/index.html`,
  `/assets/*`, `/favicon.ico` — no data, and the page a person pastes the key
  into) and `GET /health`, which answers a probe `{ ok: true }` and nothing
  else (`dataDir` + `stepCount` only with the key). A new route needs
  nothing: `createStrut.test.ts` ("the API key gate") sweeps `app.routes`
  and fails on any that answers without the key. The one family it leaves
  out is `GET /public/*` (`src/public-routes.ts`, plans/public-surface.md):
  what a PERSON put in the public view with `PUT /public-view` (behind the key), served
  from that record alone, and nothing while it is empty — the sweep checks
  that too — and the POSTs by name (`PUBLIC_POST`, exported from the
  package with `PUBLIC_PATH` for a host gate in front of strut): a
  visitor's page calling its app (`/public/mcp`), anyone's launch of a
  workflow a person made runnable (`/public/workflows/:name/run`,
  plans/paid-runs.md §3), that launcher's cancel (`…/runs/:runId/cancel`,
  its run token), anyone's call of a runnable step
  (`/public/steps/:type/run`, §6), and buying and claiming credit
  (`/public/credit`, `/public/credit/claim`). A key or session sent with
  them is ignored. And `GET /llms.txt`: the index role's page, else the
  public view's (`src/public-agents.ts`), a `404` when nothing is public.
  And the sign-ins, where what a request carries is the credential: a
  visitor's (`/visitors/*`, below) and Peel's link to a box (`GET
  /people/challenge`, `POST /people/link`, `POST /people/token`: a challenge
  strut signed and a key's signature over it, "Peel links to a box" below).
  The web UI attaches the key to every request once it has one: a host
  that spawns strut hands it over as `?key=` on the first page load (stored
  in `sessionStorage`, stripped from the URL), or a user pastes it under
  Settings → Connection (`localStorage`) — which the UI opens by itself on
  the first `401`. The dictation WebSocket sends it as `?key=`, since a
  browser can't set headers on an upgrade; the request log prints `key=…`,
  never the value. An artifact link — an `<img>`, a frame, a new tab —
  carries a **file token** instead (`fileToken`, `auth.ts`): the key
  attenuated to that one run's (or job's) files, reads only, signed by the
  API key (else `STRUT_SECRET_KEY`), minted by the listing (`GET
  /artifacts/:runId` → `token`) and accepted as `?t=` on that scope by the
  same gate (`carriesFileToken`); a `?t=` strut cannot vouch for is refused
  by the file routes even with the gate open, which is what lets a host's
  gate (mcp's `/lab`) hand such reads through. A served page can read its
  own URL, so the key itself must never be in one; the token is worth the
  files the page already shows.
  A person's page shows ONE run file — a worker's own page photo — by a
  **file link** (`fileLink` / `fileLinkOf`, `auth.ts`; docs/public.md
  "src/file-links.ts"): `/public/files/<runId>/<path>?u=<until>&t=…`, an
  HMAC over that one file and its end under the run token's secret, handed
  out by a step after its own check (`ctx.services.fileLinks`). Anyone who
  holds it opens that file, and nothing else, for 48 to 96 hours (ruled
  2026-12-12: a page's frame carries no sign-in, so the link is the
  credential); no other route takes it.
  An outside coding agent's TURN (`acp/prompt`, plans/agent-containers.md
  §8) carries a **turn token** instead (`turnToken`, `auth.ts`): an HMAC
  over `mcp-turn:<id>` under the run token's secret (the API key, else
  `STRUT_SECRET_KEY`, else a key this process made), the id random for
  each turn, sent as `Authorization: Bearer`. The gate lets it through to
  that turn's door alone, `/mcp/turns/<id>` (`src/turn-doors.ts`), and only
  while the door is open: the step closes it when the turn ends, and from
  then on the token is a `401` there as everywhere else. The route checks
  it again whatever the gate's mode, so the deployment key does not open a
  turn's door either. Behind it are the tools the step built with its own
  run's context, so whoever presents the token acts as that run's person,
  with that run's grants, gated calls still proposals. The trade-off
  (§8, Decided 11): a program in the agent's folder can read the token
  while the turn lasts, and do what the agent can.
  A subscriber's CATALOG token (`strut-catalog.…`, `POST /publisher/tokens`,
  plans/marketplace.md §12.1) opens two reads the same way, as `?t=`: the
  catalog this strut published and the archives it names. The PUBLIC
  catalog and the archives it names open to anyone as `?public=1`
  (`publicPackageRead`): the routes serve nothing but what that card lists.
- **Sessions — the browser without the key** (`auth.ts` "Sessions"). A
  strut whose UI faces the internet with no host in front should not keep
  the deployment key in a browser's storage: one long-lived bearer secret,
  no expiry, no revocation. Settings → Connection → **Sign in** posts it
  ONCE to `POST /auth/session { key, actor? }` — the login, the one route a
  stranger may POST (a wrong key is a 401 after half a second) — and gets
  back an HttpOnly, `SameSite=Lax`, `Secure`-on-https cookie holding `{
  actor?, exp }` signed under the file token's secret (`STRUT_API_KEY`,
  else `STRUT_SECRET_KEY`): stateless, no store, `STRUT_SESSION_HOURS`
  (12) long, and rotating the secret ends every session. The gate takes
  the cookie as the key (`carriesApiKey`, scope `full` — never more than
  the key: `/health` tells it everything, `/secrets` answers it), and the
  default `resolveActor` stamps the cookie's actor on what it launches and
  publishes — who signed in, with `x-strut-actor` beside it ignored.
  `GET /auth/session` says who is signed in; `DELETE /auth/session`
  clears the cookie (the token stays valid until its expiry; no browser
  holds it). The UI then sends no bearer header at all — `api.ts` keeps a
  marker of the session (who, until when) in `localStorage`, and a `401`
  with it set means the session ran out. `?key=` from a host and the
  pasted key ("Keep key in this browser") work as before; the dictation
  WebSocket's upgrade reads the cookie. **CSRF:** the browser attaches the
  cookie to every request to this origin, so a page elsewhere must not be
  able to spend it. `SameSite=Lax` keeps it off every cross-site
  subresource request and form POST; two rules hold beyond that (for a
  browser without SameSite, and for an untrusted page served from strut's
  own origin): a request that is not a read is honored only with
  `x-strut-ui: 1`, the header the UI sends on every call and no cross-site
  form can set; and a FILE read (`/artifacts/:runId…`, `/jobs/:id/files…`,
  a peer's through `/peers/<id>/…`) never opens on the cookie alone — the
  UI reads a peer's with the header, and its listing fetch carries the
  header and mints the `?t=` token every link carries, so a sandboxed
  artifact page (an opaque origin) cannot reach another run's files
  through the person's session. And (3) a WebSocket upgrade — no
  preflight, no custom header, and a same-site page's handshake carries
  the cookie — spends none of this origin's cookies when it comes from a
  page of another origin (`foreignUpgrade`: the browser's `Sec-Fetch-Site`
  is anything but `same-origin`, or, with no fetch metadata, `Origin`
  names another host than the one asked for — `x-forwarded-host`, else
  `host`): `upgrade` (`/rooms`, `/channels`) and the dictation socket
  drop the `cookie` header first, so a neighbour box's page cannot join
  the person's room, send in an app's channels as them, or dictate into
  their audio session; a channel ticket, a key or a person token still
  opens them from anywhere. `createStrut.test.ts` ("a session") runs
  the whole flow; the route sweeps leave out the two open login routes.
  **A host signs one person in** (auth.ts "Sign-in tickets", specs/API.md
  §13.1) — the standalone twin of mcp's `/mint-token` JWT handed to
  `/lab/?key=`: the host's SERVER mints `POST /auth/ticket { actor, role?, name? }`
  (full scope; the actor the host's to name, checked like `/peers/tokens`'
  — 120 chars, no line break; `role` `admin` | `member`, a member when left
  out, anything else 400; `name` kept as the host's name for the person,
  "People" below) → `{ ticket, expiresAt }`,
  `strut-ticket.<claims>.<hmac>` with `{ actor, role, exp, jti }` signed like a
  session, 60 s, good ONCE (redeemed `jti`s kept in memory until they
  expire), and frames `<strut>/?ticket=…`. The UI trades it at `POST
  /auth/session { ticket }` before any other request (`api.ts`
  `ticketSignIn`; main.tsx renders nothing until it is answered), takes
  `ticket` off the address bar keeping every other param as written
  (`web/src/ticket.ts`), and is that person's session — the same cookie
  the key login sets. The ticket wins over a key or session the browser
  held; refused, or once that session ends, the page says to reload from
  the host, never the key prompt. A session that ends (12 hours, where a
  host's own sign-in lasts weeks, so every morning in a page left open)
  is also told to the host: the page posts `{type: "strut:signed-out"}`
  to the origin below, and a host that takes it opens the page again
  with a new ticket, where the person was (specs/API.md §14.3). Any 401
  says so, an app's own calls included (`/mcp`, web/src/api.ts
  `watchedFetch`); only for a session that was live when the page loaded
  (web/src/main.tsx), since one whose cookie the browser never kept
  would be refused again and asking would loop. **Opened directly**
  (web/src/host-signin.ts): a host names its sign-in page in
  `STRUT_SIGN_IN_URL`, which the page carries as `<meta
  name="strut-sign-in">`. The shell, opened top-level with no session (or a
  kept key that no longer works), goes there at its first 401 with its own
  address as `?next=`, and the host sends the person back with a ticket.
  Never from a frame, from a page whose session ran out while it was open
  (it may hold unsaved work: it says to refresh, and the refresh goes), or
  from one that just traded a ticket (a loop). Unset: the key prompt.
  **Same site only:** `SameSite=Lax` (kept)
  sends the cookie to a framed page only when strut and its framer are
  same-site — `strut.acme.com` in `acme.com`; framed by another site, no
  cookie is stored and the next request is a 401.
  **Who may frame it** (auth.ts "The host that frames it"). Same-site is
  not the host's alone: hosted boxes all live under one domain
  (`<box>.stakwork.ai`), so another customer's box is same-site too, and
  the cookie reaches a frame it makes. So a strut with a key tells the
  BROWSER who may frame its UI: every page of it is served with
  `Content-Security-Policy: frame-ancestors 'self' <host>` (and
  `cache-control: no-store`), `<host>` the one origin strut has evidence
  for — the `embed_origin` beside a LIVE ticket on the page's address
  (`trustedEmbedOrigin`: signed here, in its minute, not yet traded; a
  ticket is what only a host holding the key can make), else the one the
  browser's session keeps: the page trades the ticket with that origin
  (`POST /auth/session { ticket, embed_origin }`, `bareOrigin`: an http(s)
  origin and nothing more), and the session carries it signed
  (`Session.embedOrigin`, claim `embed`), so a reload — the cookie, no
  ticket — is framed by the same host. With neither, `'self'` alone: a
  page that only NAMES a host (a neighbour framing strut, a crafted link)
  is refused by the browser, signed in or not. The same origin is written
  into the page as `<meta name="strut-embed-origin">` (empty for none),
  the only origin the page posts its location to and takes `embed_page`
  on, so `strut/page` (specs/API.md §14.3) is a host's own page and an app
  can take it as it is. Not restricted: a visitor's page of a public app
  (`?app=…&solo=1&public=1`, a served box's pages, a custom domain's),
  which an index's store frames from another server and which shows
  nothing of a signed-in person's (it still gets the meta). A strut with
  no key (dev mode, or behind a host's gate — mcp's `/lab` for Hive,
  where strut has no sessions and no tickets) sends no header and no meta,
  as before: the gate in front decides who loads the page, location
  reports go to `?embed_origin` as given, and no page gets `strut/page`
  from a framing host. A session made before this carries no host, so a
  host's frame reloaded on its own (no new ticket) is refused until the
  host's page is reloaded; one origin per session, so a person framed by
  two hosts of one strut keeps the last.
  **Admins run the box, members use apps** (plans/member-rights.md;
  specs/API.md §13.1 "Admins and members"). The session keeps the
  ticket's `role` (`GET /auth/session` says it; the key login has none).
  An admin's session is the key's equal, as before. A MEMBER's is not:
  `carriesApiKey` / `apiKeyMatches` do not count it (so no route's own
  key check and not the dictation socket), its scope is `member`
  (`scopeFromKey`; createStrut's `memberOnly` decides it before a host's
  `resolveScope`), and the gate passes it only `MEMBER_ROUTES` — what
  strut's page calls to show an app alone: `GET /auth/session`, `GET
  /apps`, `/apps/:name/versions`, `/apps/:name/:version/files[/…]`, `GET
  /brand`, `/mcp` (`step_run` alone, as `personAppHandler` serves a
  person token; GET / DELETE its 405), `POST
  /apps/:name/channel-ticket`, `GET /artifacts/:runId[/…]`, `GET
  /jobs/:id/files[/…]` and `GET /jobs/:id/urls` (a job's hold address,
  which the side panel frames). Everything else is 403, reads and a host's later
  routes included; `createStrut.test.ts` ("a member's session") sweeps
  them and counts the allowed. The UI asks `GET /auth/session` before it
  renders (`api.pageSession`) and picks the page (`web/src/page.ts`
  `pickPage`): a member gets their apps beside a rail (`AppsPage.tsx`,
  Jamie first, then the pinned; no pinning), or the app a link names
  alone, never the shell. Not a sandbox: a member
  reaches the builder through Jamie. But installing a package is an
  ADMIN's act whatever the door: `package/install` is `approver: "admin"`
  (see "Proposals"), so a member's Jamie neither proposes nor accepts one.
  Reading CONVERSATIONS: a person reads their own and the shared ones; an
  ADMIN reads every one (ruled 2026-11-19, plans/jamie-app.md §2.3):
  `everyone` on `GET /conversations`, `/conversations/item` and `POST
  /conversations/fork` for full scope alone (403 to a person token, a host,
  a peer), and on `conversation/list|get|fork` only from strut's own page
  shown to an admin, in its own call (`adminPageCall`; refused to a
  member's page, a model-written one, a workflow, an agent's tool, a run
  the page launched and a step run from inside one, `ctx.nested`). Reading is not a turn: no viewer added, nobody's
  seen moved, and a turn in another person's conversation stays
  `conversation_not_yours:`. Jamie tells every viewer that admins can read
  conversations.
  "Is this session the key's equal" is an ALLOWLIST (`fullSession`: the
  key login's, no role, or an admin's) — never "not a member" — so a role
  strut adds later opens nothing by default.
- **A step asks whether its person is an admin** (`isAdmin(ctx)`, exported
  from `"strut"`: src/proposals.ts `adminStanding`;
  plans/admin-asks-assistant.md; `src/admin-asks-assistant.test.ts`). The
  answer a proposal only an admin accepts already uses. A page's call says
  (`ctx.app.admin`, the app door's stamp, which a run the page launches and
  a step it runs by name carry too); any other run asks its records
  (createStrut's `personIsAdmin`, over the root's `run.start`): true for a
  job an admin's page turn started and a wake of it, false for a peer's
  launch (a person token's launch says nothing of a role, even Peel's on an
  admin's link), a host's and a
  public visitor's, and undefined when nothing says (a launch with the key,
  an automation), which is never a yes. A package's admin-only READ asks
  it, so it answers an admin who asks the assistant from a job, whose run
  carries no page. A WRITE never rests on it: it runs on its page's own
  call, or as the apply of a card an admin accepted (`approver: "admin"`,
  `ctx.proposal` checked against the record).
- **Visitors — a public app's players** (plans/app-repos.md §5;
  specs/API.md §13.2; src/visitors.ts). A public app's visitor may sign in
  by SIGNING strut's challenge with a key and is then that key's actor
  here (`p256:<key>`, `secp:<key>`), or a host vouches with `POST
  /auth/ticket { actor, role: "visitor" }`. In Peel the key is the
  person's Sphinx account (`sphinx`, a Lightning signed message, the
  `ln-message` verifier): strut's UI asks the native wallet with
  specs/WALLET.md §1.2's `sign_in`, which signs only a strut challenge
  for the seller's host. The methods a server takes are
  its public view's `visitors.signIn` (on a served box, `serve.yaml`'s
  `signIn`); none named, `sphinx` and `key` once an app is public
  (plans/browser-workers.md: a plain browser signs in with a key it makes
  and keeps, and in Peel the wallet is still asked first), and `signIn: []`
  none. `GET /visitors/challenge` → `{
  challenge, methods, visitorKey }` (`strut-visitor.<claims>.<hmac>`, a
  minute, good once, bound to the host), `POST /visitors/session {
  challenge, method, … }` → the visitor's cookie and `{ actor, token, exp }`,
  `DELETE` signs out; all open to anyone, as signing in must be. A
  visitor's session is role `visitor`, scope `visitor`, in its OWN cookie
  (`strut_visitor`: never the operator's on the same origin), lives 30 days,
  and its token is also accepted as `Authorization: Bearer` (a page framed
  by another site, where the browser drops the cookie — ruled 4) or
  `x-strut-visitor` (beside a credit token on `/public/mcp`). A `sphinx`
  sign-in may carry the account's Sphinx `address`: kept in the session's
  signed claims (`Session.sphinxAddress`, claim `address`, refreshed by each
  sign-in) only when its pubkey is the `key` that signed (`keptSphinxAddress`,
  src/visitors.ts); else dropped, and the sign-in holds. A sign-in may also
  carry `name` (strut's UI sends the alias Peel's `sign_in` answers), kept
  as the visitor's own ("People" below). A visitor is
  NOT a member: past what is open to anyone (the public apps' pages and
  files, `POST /public/mcp`, `/visitors/*`) the gate passes `GET
  /auth/session` and its public app's `POST /apps/:name/channel-ticket`, and
  everything else is 403 — Jamie, `/mcp`, `/apps`, a host's later routes;
  `createStrut.test.ts` ("a visitor's session") sweeps them as cookie and
  as bearer. On `POST /public/mcp` a signed-in visitor's page gets §5.1:
  its own `app/state`, channels, graph writes and `graph/find` on the
  app's declared types (kept as runs with its actor), and `run/launch` of
  a granted workflow that spends nothing, as itself — a spending one only
  as `runnable`; per-actor daily limits (`serve.yaml`'s `limits` over
  strut's defaults) and a per-address budget on top.
- **People — a name per person** (plans/people-and-hosts.md §1;
  specs/API.md §13.3; `src/people.ts`). One row per actor in
  `<dataDir>/people.db` (`node:sqlite`, imported on the first name; a read
  opens no file that is not there; `:memory:` where the run store is in
  memory — no separate memory class): `people (actor, name, name_by, name_at)`.
  Written by a host's ticket (`name_by = 'host'`) and a visitor's own
  sign-in (`'self'`), through `setName` alone, which `cleanName`s it (one
  line, at most 80 characters, trimmed) and never lets a `self` name
  replace a `host` one (one upsert's `WHERE`); within a kind the newest
  wins. Read through `names(actors)` (`nameOf` for one), at most 200 at
  a time: `GET /people` (full scope; a peer is 403 in the route) and the
  `people/names` step, which reads `services.people` — `peopleReader`,
  names and no write, on the shared bag; `ownName(people, actor)` on a
  signed-in visitor's `/public/mcp` bag (their own name alone), and nothing
  on an anonymous one's (each actor answers with none). `signedInRefusal`
  lets a signed-in visitor call it where the app grants it. A name is
  shown, never checked: nothing authorizes by it, and no other answer
  carries one (runs, tasks and conversations keep the actor). With no name
  of their own, a person's name is the one on an account linked to them
  (the newest link's; "Host keys" below). The graph gets a COPY of two
  things: one `Person` node per actor, with its `actor` and its name, made
  by the run projector so the graph can reach what someone did
  (`LAUNCHED`, `STARTED`; docs/server.md). A package links its own nodes
  to someone through the `people/person` step (`src/steps/lib/people/`):
  the Person for an actor, made the first time and named as above, the
  projector's own (`personNode`); `ref_id` null where the graph's `Person`
  is not strut's. It also takes an `account` (`sphinx:<key>`): the Person
  of whoever linked it, so a package links a message a chat hands over to
  its sender (stakwork/strut-messages: `Message -SAID_BY-> Person`). The
  step's reader answers that (`PeopleReader.linkedActor`): the linker's
  actor, or nothing for an account nobody linked (never a Sphinx key's own
  actor, so a stranger in a tribe gets no Person), and a visitor's reader
  does not have it. Linked accounts (their addresses, when they were
  made), places and the person tokens' checks never leave `people.db`, and
  nothing is ever allowed by what the graph says about a person: agents,
  memory, the janitor and accepted proposals all write the graph, and a
  strut may have none.
- **Host keys and linked accounts** (plans/jamie-in-tribes.md §5.1, §5.2;
  plans/people-and-hosts.md §2; specs/API.md §13.4). A HOST is a program
  that brings people to strut — the Sphinx daemon on a box — and should not
  hold the deployment key: it reads messages from strangers and holds money.
  `STRUT_HOST_KEYS="sphinx:<token>"` (auth.ts "Host keys", `hostKeys` /
  `hostOf`; Bearer only, read per request, a bad entry skipped with one
  warning) gives each host a token; a request carrying one is scope `host`
  (`scopeFromKey`, and createStrut's `resolveScope` before a host hook, as a
  member's session is). The gate passes it `HOST_ROUTES` alone — `POST
  /workflows/:name/run`, `GET /conversations/item`, `GET /proposals`, `GET
  /proposals/:id`, `GET /proposals/changes`, `POST
  /proposals/:id/decide`, `PUT /hosts/me`, `GET /hosts/places` and `DELETE
  /hosts/places/:key` ("Linked places" below), and `POST /mcp` (below) —
  and 403s every other route, reads included
  (`createStrut.test.ts` "a host key" sweeps them). The gate also reads its `x-strut-account: <kind>:<key>`
  (the host's own kind, else 400) and asks `people.actorOf` once
  (`hostCalls`); `resolveActor` answers that person only when the account
  is LINKED, never an `x-strut-actor`. A launch or a decision needs a linked
  person (`hostPerson`: 400 with no account, `403 not_linked:` for one
  nobody linked). A launch is a turn of a conversation workflow on the
  host's own `host/<name>/…` session, as published (`hostLaunchRefusal`):
  `run.start` says `origin: "host"` and `host`, the runner opens its agents'
  sessions under `host/<name>/` (`bindHost`), a resume keeps both, and
  strut wakes it (`announcesWake`; wake.ts's `relay` is peers' and apps'
  alone). **Never an admin's** (ruling 8): `personIsAdmin` answers false for
  `origin: "host"` and so for the jobs and wakes it starts, and
  `decideProposal` takes `host` like a person token — only the proposal's
  own person decides, `admin` false; the decide route first holds the
  proposal to a conversation under the host's namespace. It READS those
  same proposals, and no others (proposals.ts `visibleTo` for scope `host`,
  its name from `hostCalls` as `opts.host`): a proposal whose thread
  (`by.conversation`, else `by.session`) is under `host/<name>/`, by id, in
  a list and on the feed, with or without an account named. Their briefs
  already ride its turns' `run.end`; the feed is how it learns of a
  decision made with the person's own token (Peel) or in the Jamie app, to
  post the outcome where it was asked (stakwork/peel
  `docs/box-proposals.md` §3). A host's
  conversation is continued by it alone: `continuesFor` and the app door's
  job-turn check refuse `host/…` with `conversation_hosted:`, and the
  conversation index gives such an id no owner (an actor named `host` owns
  nothing). ACCOUNTS live in `people.db`'s `accounts (kind, key, actor,
  address, name, host, at)`, one person per account (a link replaces
  another's: whoever holds the key says whose it is). `actorOf(account)`:
  the linked person; else, for a `sphinx` key, `secp:<the key without its
  first byte>` marked unlinked (its own person, at a visitor's level — a
  host's launch still refuses it); else nobody. A host links nothing: a
  person links their Sphinx account through Peel ("Peel links to a box"
  below).
- **Workflow keys — one workflow's launch and its runs**
  (`src/workflow-keys.ts`; specs/API.md §13.8). A program that only ever
  calls one workflow here should not hold the deployment key, which opens
  everything to whoever takes it from that program's machine: the Sphinx
  mixer sends phone pushes through `push-send`. A WORKFLOW KEY starts that one workflow
  and reads back the runs it started, nothing else. A host key does not
  fit: its launch needs a linked person, runs only conversation turns, and
  reads no run.
  - **Minted, not configured.** The deployment key's equal mints one
    (`POST /workflows/:name/keys`), lists them (`GET`, never the key) and
    revokes one (`DELETE …/keys/:id`); anyone else gets `403` there, a
    peer's read included. Minted rather than an env var because a Stadeum
    box hands strut named variables only (stadeum `stack/stadeum.yml`), so
    a new variable would wait on a stadeum release; and because a key in
    the environment is revoked only by a restart. The key,
    `strut-workflow.<id>.<secret>`, is in the mint's answer once. The box
    keeps `{ id, workflow, createdAt }` and the secret's SHA-256 in an
    encrypted file of its own, `workflow-keys.json` (`WORKFLOW_KEYS_FILE`,
    the peers' and payments' pattern), never the key. A revoked key is
    `401` from the next request on. No expiry: a server holds it, and
    revoking is the way to end it.
  - **The gate** reads it as `Authorization: Bearer` only (never `?key=`),
    before a host key, dev mode too, and passes two routes of the workflow
    it names (`KEYED_ROUTES`, the path's segment decoded): `POST
    /workflows/:name/run` and `GET /workflows/:name/runs/:runId`. Every
    other route is `403`, reads included; `createStrut.test.ts` "a workflow
    key" sweeps them. Its scope is `workflow` (`keyedCalls`, read by
    `resolveScope` before a host's hook).
  - **The launch** takes `input` and `params` alone (any other field is
    `403`): the active version as published, no callback, run id, job, MCP
    servers or settings. **Who it runs as: nobody.** `resolveActor` answers
    undefined whatever `x-strut-actor` says, so the run is what a
    deployment key's launch with no actor is: the principal rule makes the
    workflow's owner its principal, and its secrets resolve as that one's
    do (the owner's own, then the box's, then env). So `push-send` reads the
    same APNs and FCM credentials it read when the mixer held the full
    key. **Never an admin's:** `personIsAdmin` answers false for it, as for
    a host's or a peer's run, where a key's launch with no actor says
    nothing. `run.start` says `workflowKey: <id>`.
  - **Reading back.** The run route answers a key only for a run whose
    `run.start` names that key, and for any other run (the deployment
    key's, another key's) the `404` of a run that does not exist. A run
    started a moment ago is `404` until its `run.start` is written; the
    mixer polls on past it.
  - **What a leaked key is worth:** launches of that one workflow with the
    caller's input and params, and the runs that key started. For
    `push-send` that is a push to any device token the caller knows, as
    the box. Revoke it (`DELETE`), and mint a key only for a workflow whose
    input is safe in a caller's hands.
- **Peel links to a box** (plans/people-and-hosts.md §2.1, ruling 9;
  specs/API.md §13.6). The person, signed in here, opens Connect in the
  Jamie app — or their host's own settings (Stadeum's Your settings), whose
  server calls `POST /people/accounts/challenge` for them, below — whose
  `account/link` mints a LINK CHALLENGE naming them
  (auth.ts "Link challenges": `strut-link.<claims>.<hmac>`, `{ host, actor,
  name?, nonce, exp }`, ten minutes, good once — its nonce remembered in
  memory until `exp`, as a visitor's challenge's). Connect shows it as a QR
  and `peel://strut/link?url=<strut's base>&challenge=<…>`. Peel signs the
  challenge's bytes with its Sphinx key as a Lightning signed message (the
  `ln-message` verifier `POST /visitors/session` uses) and posts it: `POST
  /people/link { challenge, key, sig, name?, address?, photoUrl? }` checks the HMAC,
  `host` (the host name in strut's address as the request reached it,
  `STRUT_PUBLIC_URL` first), expiry and the signature, spends the challenge
  only then (one someone only saw cannot be burned), links `sphinx:<key>`
  to the challenge's actor (`409 linked_elsewhere:` when the key is another
  person's; a challenge naming nobody is refused), keeps optional HTTPS
  `photoUrl` (max 2048 chars, host allowlisted to `memes.sphinx.chat`,
  `*.stadeum.ai`, and `STRUT_PHOTO_HOSTS`) on the account and answers
  `{ actor, name?, token, exp }`. `PUT /people/photo` (with a linked
  `strut-person.` bearer token) updates or clears (`null` or `""`) the
  account's `photoUrl` in `people.db` (`200 { ok: true, photoUrl }`, `400`
  invalid URL, `401` invalid, expired or unlinked token as on every route,
  `403` a token that names no account). Hosts read it from the account
  (`GET /people/accounts/lookup`); it is not on the `Person` node. The TOKEN is a person token (scope `peer:person`) whose claims also
  name the account (`PersonToken.account`), for `LINKED_TOKEN_DAYS` (7). It
  sends what any person token may, and reads less ("What a link reads",
  below). **The gate checks
  it on every request:** a person token that names an account holds only
  while that account is linked to its actor (`people.linkOf`), so
  `account/unlink` ends it at once (401). **The link carries the role**
  (plans/member-rights.md, "An admin in Peel"): the host names it when it
  asks for the challenge (`POST /people/accounts/challenge { role }`, the
  sign-in ticket's word; Jamie's Connect from `AppRef.admin`), the challenge
  carries `role: "admin"`, and `/people/link` keeps it on the account
  (`AccountLink.role`). The gate, reading the link anyway, marks the request
  of a token on an admin's link (`linkedAdmins`), and that request alone
  accepts a proposal only an admin accepts (`POST /proposals/:id/decide`
  passes `admin`) and reads `viewer: { admin: true }` on the proposal reads.
  The token itself names no role, so a renewal keeps the link's; a link
  made again with no role is a member's, and a host whose person's role
  changes unlinks them.
  **What a link reads** (createStrut `LINK_READS`, `linkRefusal`; the list
  is what Peel calls, kept in `people-link-reads.test.ts`, and a new route
  Peel needs is added to both). A phone holds the token for a week, so it
  opens its person's own things and what this server runs, an admin's link
  the same: reading every conversation is full scope alone, and a run's log
  or a job's thread holds one. On a GET it passes `MEMBER_ROUTES`;
  `/people/places`, `/proposals[/:id]`, `/conversations`, `/inbox`,
  `/rooms`, `/channels`, `/voice/calls`, `/tests` and `/packages/releases`
  (what the person sent), which answer for the request's actor; the workflows (not their keys, version list or export),
  the steps with their schema and source, `/graph/get`, an app's `/usage`
  (less a warning's `example`), `/publisher` and the package catalog and
  archives; and a peer's read-through. `GET /jobs` needs `mine=1`, `GET
  /jobs/:id` a job the person launched a run in (`JobRecord.actors`), and a
  run, with everything under it, one that is theirs, a turn of a
  conversation they may read (`ownRun`) or of a job they are in; `GET
  /workflows/:name/runs` lists those of the newest 500. Another person's run
  or job is a 404, as one that does not exist. Every other read is 403, a
  host's later routes included: agent sessions, builder chats, the lists of
  everyone's jobs and live runs, people, secrets, peers. `GET /auth/session`
  answers it as a member's, so strut's page opened in Peel shows the
  person's apps (`askSession`, web/src/api.ts). A file of a run or a job is
  read by its id, as a member's session reads it.
  Peel renews by signing again:
  `GET /people/challenge` (`{ host, nonce }`, a minute) then `POST
  /people/token { challenge, key, sig }` — a linked key gets a new token,
  an unlinked one `403 not_linked:`. **These three routes are open** (the
  exception to "no public endpoints", beside `/visitors/*`): the challenge
  and the signature are the credential, a link challenge names a person
  only their own signed-in page could mint, and Peel shows the box and the
  name before it signs. They are budgeted per address as the visitors'
  routes are (`overVisitorBudget`), and a body is at most 8 KB
  (`bodyLimit`, 413). The `account/*` steps (`src/steps/lib/account/`) run
  only as a first-party page's own call for its viewer (`requireAccounts`,
  as `secret/add`): a challenge is worth the person it names, and in a
  tribe that shows no senders every turn runs as its linker, so no agent
  may mint one. `ctx.services.accounts` (`accountsCapability`) is their
  door; the app door hands each request one bound to strut's address as
  that request reached it (createStrut `requestServices`), and the shared
  bag's has `STRUT_PUBLIC_URL` alone (none: `account/link` fails).
- **Linked places** (plans/jamie-in-tribes.md §4, §5.4; specs/API.md
  §13.4, §13.6; `src/people.ts`). A PLACE is where a person asks a host to
  answer, as them: a tribe, to the Sphinx daemon. `people.db`'s `places
  (host, key, link, name, account, at)`, one linker per `(host, key)`, the
  linker being the account their Peel token names (`<kind>:<key>`, the host's
  own kind). Strut keeps the list and knows nothing of tribes; the host
  joins and leaves to match it. A person's routes take the token Peel holds
  for a box (`placeLinker`: a person token NAMING an account, which the
  gate already holds to its link; any other credential is 403): `GET
  /people/places` (the host ready for that kind, and their places), `POST
  /people/places` (another person's place is `409 place_linked:`, a host
  with no key or that hasn't said who it is `404 no_host:`), `DELETE
  /people/places/:host/:key` (their own). The gate lets a person token POST
  and DELETE these, past a peer's routes. A host's routes: `PUT /hosts/me {
  account, hook }` (`hosts (name, account, hook, at)`: its own account,
  handed to Peel to approve its join of a private tribe, and an http(s)
  hook; answered `base`, `STRUT_PUBLIC_URL` without its trailing `/`, the
  address its posts link back to, and none without it, never the request's
  origin, which on a box is the box network's), `GET /hosts/places` (every linker's, with `linkerName`, the
  linker's name as strut shows it), `DELETE /hosts/places/:key`. Each change
  to a host's places (a link that moves, a removal, an account's unlink,
  which takes its places with it) calls `createPeople`'s `onPlaces`, which
  POSTs `{ event: "places" }` to the hook as a callback is posted
  (`postCallback`: retried briefly, then dropped). The nudge names nothing:
  the host reads its whole list, so a lost or repeated one changes nothing.
  Strut checks no tribe's owner: a turn as the linker has the linker's
  access alone, never an admin's.
- **Posts in a place** (plans/place-posts.md; specs/API.md §13.4, "Posts
  in a place"; `src/people.ts` `placesCapability`, `src/steps/lib/place/`).
  A WORKFLOW posts in a linked place with `place/post { host, key, text,
  reply?, id? }`, over `ctx.services.places` (on the shared bag). The run's
  person (`ctx.principal`: who launched it, else the workflow's owner, as
  `runsAs` names it for an automation) must hold a linked account of the
  host's kind — anyone linked to the box, in any place linked there, not
  only its linker (ruling 1); else `not_linked:`. The place must be one of
  the host's here (`no_place:`), the host ready (`no_host:`). Strut then
  POSTs `{ event: "post", id, key, text, reply?, run, workflow }` to the
  host's hook and returns its answer, `{ id, sats?, again? }`; it reads
  `host` and `key` for these checks alone and knows nothing of the medium.
  The id is 32 hex, a hash of the run's workflow and the `id` given, or of
  the run and the step's path, and the host posts one id once, so the
  capability's own tries (no answer, a `429`, a `5xx` but `502`: three,
  then `host_unreachable:`), a workflow's `retry:` and a resume post once.
  A host's refusal fails at once with its code (`not_joined:`,
  `bad_reply:`, `send_failed:` for a `502`); a `2xx` with no id is a host
  from before posts (`host_cannot_post:`). Errors name the hook's origin,
  never its URL, which carries the host's token. ONLY A WORKFLOW'S STEP
  posts (ruling 2): `place/post` refuses unless `workflowStep(ctx)`
  (run-step.ts) — never an agent's tool call (`ctx.agentTool`), a
  single-step run (`step_run`, `meta/run-step`, `POST /steps/:type/run`)
  or a proposal's apply (`ctx.proposal`): `workflow_only:`. A workflow an
  agent wrote is a workflow, and posts; a host that wants otherwise leaves
  `place/*` out of `builder.reach`. `place/list` (a read) names the places
  of each host whose kind of account the person holds, `{ host, key,
  name? }`, never a link or a linker. A package's step holds both for its
  run's principal (`heldToItsRun`). No cap: each post pays the place's
  price from the treasury (ruling 3).
- **A host calls an app's tools** (plans/people-and-hosts.md §3, §9;
  docs/apps.md has the door). On `POST /mcp` a host key gets `step_run`
  alone, and only the steps an app's `hosts:` lists for that key's name —
  a field a model's publish may never write (`refusedGrants`). It runs as
  the account `x-strut-account` names (none: 400; an account with no
  person, such as an unlinked non-Sphinx one: `403 not_linked`), and a
  Sphinx key nobody linked — its own `secp:` actor — only where the app's
  entry says `unlinked: true`. What it reaches is the shared bag: no admin
  door (`adminBag` is never built for it, `AppRef.admin` and `firstParty`
  are never set), no worker's calls (`workerServices` is not given), and
  nothing that pays or sends — the payer is on no bag, and the `sphinx`
  capability (plans/people-and-hosts.md §4) is not on the shared one. So a stolen host key can
  put false records into what an app keeps; it cannot send, read a secret
  or reach what a package keeps. The same paid-or-shell and sealed refusals as a
  page's hold. **`x-strut-account-name`** (percent-encoded, beside
  `x-strut-account`, on any host route): the name the speaker goes by
  there, as they wrote it — kept on the account when it is linked (read
  beneath the person's own name), else as the key's own actor's name, by
  `self`, never over a host's (`people.setAccountName`). Malformed, or with
  no account, it is a 400.
- **Paired devices — a robot of an app** (src/devices.ts; specs/API.md
  §13.7). A device that is not a page (a robot on someone's lawn) should
  never hold the deployment key, and copying any key onto it by hand is
  the step people get wrong. It PAIRS with one app as a TV pairs: `POST
  /devices/pair` (open) answers `{ code, poll, expiresAt, interval }` — a
  code of eight from `A–Z 2–9` with no `I`, `O`, `0`, `1` (`KQ7M-2PXD`),
  which it shows on its own screen, and a POLL HANDLE (`strut-pair.<claims>.<hmac>`,
  `{ device, nonce, exp }`, ten minutes). An ADMIN types the code into the
  app: `device/pair { code, name }`, the app's own page call alone
  (`pageCall`, `isAdmin`, never a preview build's: `isPreviewLabel`, a page
  no person published, which an agent opens with `app/look`), refused for
  an app whose `hosts:` names no `device`. Not `adminClick`: it also needs
  the admin signed in by name, and an admin of a strut on someone's own
  network may sign in with the key alone. A code nobody asked for — a typo, or one from before a restart
  — is refused by name: the codes wait in memory, and a restart forgets
  them (the device asks again). The pairing IS a linked account:
  `device:<id>` linked to the actor `device:<id>` in people.db's
  `accounts`, named, the app as the one that vouched (`host`), so the
  device's name is the actor's name wherever strut shows one
  (`people.names`). The device's poll (`POST /devices/pair/token { poll }`,
  open; `202 { pending }`, `404 gone:` when no code waits, `401` for a handle
  strut did not sign or one already answered) then answers its PAIRED TOKEN
  once (auth.ts `pairedToken`: `strut-paired.<claims>.<hmac>`, `{ device,
  app, exp }`, signed like a device token, unsigned with no secret, Bearer
  only). The gate holds it to its link on EVERY request, as it holds Peel's
  (`people.linkOf`: the link, its actor and the app it names), so
  `device/remove` ends it at once (401) and closes its sockets in the app's
  channels (`channels.revokeDevice`); it lives for years
  (`PAIRED_TOKEN_DAYS`), since the link, not the clock, ends it. Rotating
  the token secret (`STRUT_API_KEY`, else `STRUT_SECRET_KEY`) ends every
  one, as it ends every person token: each device pairs again. Past the
  link it opens `POST /mcp` alone (anything else is 403), and there it is a
  HOST's call (scope `host`, `hostCalls`), host `device` (`DEVICE_HOST`,
  which no `STRUT_HOST_KEYS` entry may take), its account the device's,
  its person linked: the app it paired with, and no other (a call naming
  another app is refused), the steps that app's `hosts.device` lists
  (docs/apps.md "A host calls an app's tools"), on the shared bag, as the
  device's actor, with `ctx.host.account` saying which device. Its
  `run/*` reach only the runs it launched (`openFlow` scopes a caller whose
  `RunCaller.host` (runs.ts) is `device` on every workflow, sealed or not; `ownRun`):
  another device's run, or a person's, is "not found" to it, so one
  robot's stolen token never reads or cancels another robot's session.
  And a robot's run, one whose launcher is a `device:` actor, is cancelled
  only by that robot, an admin (`run/cancel` passes `isAdmin` as
  `RunCaller.admin`) or the server itself (a caller with no actor, app or
  host: the key, an automation), `robotRunRefusal` in the runs capability:
  the app's members read it and drive the robot, and never end its
  session. The REST control routes were already the key's, or a peer's
  for a peer's run. It reaches that app's device steps until an admin removes it. `device/list` lists an
  app's devices. The door (`ctx.services.devices`) is on the shared bag for
  those steps; a package's step never holds it (the fence takes it off, as
  it takes the admin doors), so no package's code pairs or removes a device.
  Both routes are budgeted per address as the visitors' are,
  bodies capped; at most a thousand codes wait at once, and at most five
  from one address (`PENDING_PER_ADDRESS`, 429), so one client cannot hold
  every code and keep the box's devices from pairing. An attacker with many
  addresses still can, as with every per-address budget here.
  `src/devices.test.ts` runs the whole flow.
- **Scope — what another strut may do** (plans/federation.md §3). Past the
  credential, the gate asks `createStrut({ resolveScope(c) })` — the twin of
  `resolveActor`, the host's call (mcp maps its JWT's scope) — whether the
  request is `full` or `peer` (or `member` or `visitor`, above). The default (`scopeFromKey`) says `peer` for
  a request carrying `STRUT_PEER_KEY`, the key a peer record on another
  strut holds for this one. A `peer` may read every route (`GET`/`HEAD`;
  `requireApiKey` lets the peer key read too), launch a run (`POST
  /workflows/:name[/:version]/run` — stamped `origin: "peer"` on
  `run.start`, its `x-strut-actor` honored) and cancel / pause / resume a
  run a peer launched — the control routes read the stamp, or for a run
  just launched, a mark on its controller. Anything else is `403`, a route
  a host mounts later included; `createStrut.test.ts` sweeps the routes
  with the peer key like it does without one. **What a peer may launch**
  (2026-10-20; before it, any workflow, with any `params`): only a workflow
  whose YAML says `peer: true` at the top (`Flow.peer`, content in the
  version hash like `sealed:`; the version launched must say it, and a
  peer's durable resume runs only into one that does), AS PUBLISHED — a
  peer launch carrying `params`, `paramOverrides`, `runId` or `settings`
  is `403`, because an override is how a peer would hand `explore`'s
  agent `bash` (or turn off the author's `privacy` setting)
  — and in a namespace of its own (`PEER_NAMESPACE`, `peer/`,
  session-store.ts): its `job` is kept as `peer/<job>` (createStrut's
  `peerLaunchBody`), and every agent session its run opens as
  `peer/<id>` (runner.ts `bindPeer`, a per-run `sessions` view like
  `bindPrincipal`'s), so a name a peer chooses never opens a local job's
  directory, files and holds, or a local thread — the job agent's is its
  job id. The meta surface may not publish `peer: true` (a person opens a
  workflow to other struts). `peer: true` is the AUTHOR vouching for
  everything the workflow can reach given any input: a run it launches
  through `job/*` is a local run with local names, and an agent it grants
  `bash` is a shell for the peer. A run it starts through the authoring
  surface (meta/run-step's, meta/run-workflow's) stays the peer's: the
  runner hands it the caller's origin (`bindAuthoring`, `RunCaller`), so
  its sessions open under `peer/` as the caller's own tool call's do. The
  same holds for a host's, a public and an app's run: a nested run gets
  what its caller's tool call gets, never more, and with an app it is
  never a page's own call (`ctx.nested`, run-step.ts `pageCall`).
  **A person's credential** (plans/chained-orchestrators.md §2, ruled
  2026-10-22): the peer key's actor is a header any strut sets, so strut
  could not tell a person from a strut. A third scope, `peer:person`, is a
  peer request whose actor is its CREDENTIAL's own subject: a person token
  (`POST /peers/tokens`, auth.ts — the peer key attenuated to one actor,
  signed like a session, Bearer only) by default, or whatever the host's
  `resolveScope` maps (mcp: a `lab:peer` JWT with a `sub`). It may do what
  a `peer` may (`isPeerScope`), and three things more: launch a workflow
  whose YAML says `peer: person` (a keyword, never a user name — the
  `orchestrator` says it: through `job/start` it starts a job with bash,
  which a person may do through their host anyway and a strut must not),
  open its actor's own sessions as they are (`<actor>`, `<actor>/…`:
  `peerSessionId`, session-store.ts, in `bindPeer` and the projector; the
  run records `peerPerson: true` on `run.start`, and only the same
  person's credential resumes it) and any CONVERSATION it took a turn in,
  or a shared one, under whatever id it has (plans/jamie-app.md §2.2:
  `continuesFor` asks the index at launch, the run records `continues:
  <id>`; another person's is a 403, `conversation_not_yours:`), join its actor's room
  (plans/chained-orchestrators.md §3), and POST `/mcp`, where it gets an
  app's `step_run` and nothing else, run as its actor under the app's
  grants (plans/apps.md §7.4: a person's own strut hosting a peer's app;
  a run the page launches is the app's, `origin: "app"`, whatever the
  workflow's YAML says about peers). It may also POST `/voice/calls` and
  `/voice/calls/ticket`, and GET `/voice/calls`
  (`src/voice.ts`, plans/private-voice.md §4.1): the body forwarded as it
  came to the voice service beside strut, as its actor, the answer back as
  it came, nothing of either logged or kept (the deployment key with
  `x-strut-actor` may too; the plain peer key may not, a GET included). Its `job` is still
  `peer/<job>`. And it may POST `/packages/releases`, a package release
  pushed from the person's own strut (plans/private-registry.md §2,
  src/packages/pushes.ts): the route takes it as a MEMBER's push, whatever
  the person's role here (a person token never says one), so the
  publisher's `membersPush` decides — refused while `off`, held for an
  admin's review under `review`, onto `main` under `on`. Merging or
  declining a held push is full scope alone; the plain peer key pushes
  nothing.
  **A person token for the apps alone** (`POST /peers/tokens { apps: true
  }`, the token's `apps` claim, `PersonToken`): the gate holds it to
  `appsTokenMay`, a member's routes (`MEMBER_ROUTES`) less a run's or a
  job's files by their id, right after what is open to anyone; the rest is
  403.
  Past the gate it is a person token like any other (`peer:person`, its
  actor its own, `step_run` alone on `/mcp`). A member's session reads
  `/artifacts/<runId>` by a run's id, and run ids follow the clock, so a
  token for another box's account is never given that: it opens a file
  with the file token the file's link carries, which the gate lets through
  for anyone. For a box that uses another's apps and must not read its
  runs, peers, secrets or steps (a customer's box and the box that does
  its work). The claim is signed, so it can't be taken off; a token minted
  without it is a plain person token, as before.
  **A person token for some apps alone** (`POST /peers/tokens { apps:
  [<names>] }`, the claim a list, `namedAppsOf`): `apps: true`'s gate, and
  then every route under `/apps/<name>/` (versions, files and document,
  channel ticket) is 403 for an app it does not name (`appNamedBy`, the
  segment decoded); `GET /apps` lists the named apps alone; and the app
  door (`AppToolDeps.onlyApps`) refuses a `step_run` whose identity is
  another app's. Another app's file token still opens that app's files for
  whoever holds it, as for anyone, but this token never mints one: it lists
  no other app's files. An admin's app is refused at the mint. For a box
  that should reach one app of another's: a customer's box holds one for
  the door app of the box that does its work, not for its Jamie, Knowledge
  or the rest.
  **Minted by a package's step** (`ctx.services.peers.mintAppToken`,
  src/packages/fence.ts), where the package says `requires.peers: true`
  (**Manages peers: yes** on the install card) or an admin calls from its own
  page: a token for its own apps by name, in any account's name; or, with
  `requires.peers: true` alone, for every app here (`apps: true`), in its
  publisher's name alone (`acme` for `acme/link`), so its publisher's server
  can copy the pages people make here. Never an admin's app, and never an
  agent's tool call. The same gate opens `ctx.services.peers.set` and
  `.delete`, which may replace any peer record here, the host's too. So a
  record a step put (`Peer.byStep`) never gets a person's own token (below):
  a request to it carries the token the package gave (with none, the peer is
  not there), and `PUT /peers/:id/people/:actor` is a 404 until the host
  puts its record again. Otherwise a package could point an id at its own server and
  collect the tokens of everyone linked to the old one.
  **Going the other way: a person's own token for a peer**
  (plans/peer-person-links.md). A peer record here holds the BOX's token
  for everyone, or none, and beside it each person's own (`PUT
  /peers/:id/people/:actor { token }`, `DELETE` the same): full scope only,
  as the record (the gate keeps every non-POST off a peer's credential, and
  a member, a visitor and a host key off these routes), in the same
  encrypted `peers.json`, never read back by any route. A request reaches a
  peer with its person's own token if they have one, else the box's: a
  run's `ctx.services.peers` is bound to its principal (`bindPrincipal`),
  the builder's tools to the chat's actor, and the read-through, `POST
  /peers/:id/mcp` and an app's channel relay to the request's actor
  (`resolveActor`), so a plain peer key, whose actor is its header, reaches
  a peer as the person it names, as its launches here already run with
  that person's secrets. With neither token the peer is not there for that
  person. `GET /peers` says `token: true` when the box has one and nothing
  about people; a peer's credential sees only the records with a box
  token, unmarked, so another strut can't ask who linked what.

The same secret authenticates **both directions** within a deployment:

1. Mcp → strut: registers steps with `Authorization: Bearer $STRUT_API_KEY`.
2. Step files inside strut → mcp: read `process.env.STRUT_API_KEY` and send
   it on callbacks to `mcp/gitree/cmd` (mcp validates the same value).

This is sufficient when both services live in the same trust domain
(same compose, same private network). Per-publisher keys can be added
later without breaking this contract — they'd be additive env vars
(`STRUT_API_KEY_<NAMESPACE>`) checked in addition to the shared key.

## Secrets

Steps reach credentials through one boundary — `ctx.services.secrets.get("NAME")`
— never `process.env` directly. That boundary is backed by a **deployment-scoped
secret store** (`src/secret-store.ts`) so credentials can be managed from the UI
instead of baked into env at deploy time.

- **The boundary is enforced, in stages** (`src/env.ts`, `src/step-lint.ts`,
  `src/steps/registry.ts`). A step is TypeScript in the server process,
  so "never `process.env`" was a convention until 2026-10-19: any step — in-tree,
  custom, or installed — could read the server's env (STRUT_SECRET_KEY, the
  key to every encrypted store, among it) or spawn a child with it. Now (1)
  strut's own code reads the env only through `bootEnv()` (a test fails on
  any other `process.env[…]` read under src/), and the default server's entry
  scrubs `process.env` down to the shell allowlist at boot — the snapshot
  behind `bootEnv()` still feeds the secrets capability's env fallback, so a
  key set in env resolves as before, and a step or its child sees nothing
  (`STRUT_ENV_SCRUB`, `STRUT_ENV_KEEP`); (2) the builder's `create_step` /
  `edit_step` refuse a source that imports `child_process` / `fs` / `net` /
  `http`, reads `process.env` or calls the global `fetch`, naming the line and
  the `ctx.services` door to use, `POST /steps` publishes it with `warnings`,
  and the registry warns at load time for any workspace step on disk that
  does, whoever put it there — warn-only, the place a later strut refuses. A host that embeds
  strut (mcp's lab, whose gitsee/harvey steps still read env and spawn) is
  untouched until it calls `scrubProcessEnv()` itself. Not isolation: a step
  that legitimately holds a value can still send it anywhere; a credential
  by NAME on the `http` capability is the later piece.

- **Store:** `SecretStore` interface (parallel to `RunStore`/`ChatStore`).
  Default `FileSecretStore` persists `<workspace>/secrets.json`, **encrypted at
  rest** (AES-256-GCM, key derived from `STRUT_SECRET_KEY` with scrypt, once
  per file salt per process: scrypt is synchronous and slow on purpose, and
  deriving it on every read stalled the server, 2026-12-09). `MemorySecretStore`
  for tests / in-memory deployments. The default `secrets` capability reads the
  store first, then falls back to `process.env` (so existing env-provided keys
  keep working). Injectable via `createStrut({ secretStore })`. `setMany`,
  several secrets in one write, is optional: a store without it works.

- **Scope is deployment-global**, NOT per-user — matching the `STRUT_API_KEY`
  single-trust-domain model. (Per-user secrets would need an identity model strut
  doesn't have.)

- **Endpoints** (gated by `STRUT_API_KEY`, permissive in dev): `GET /secrets`
  returns **names + metadata only — never values** (write-only credentials);
  `PUT /secrets/:name { value }` creates/overwrites; `DELETE /secrets/:name`.
  If the consumer injects their own `services.secrets`, these return **501**
  (strut doesn't own that store).

- **UI:** the topbar **Secrets** button opens `SecretsDialog` — list (names +
  "updated" date), add (name + value, value can be multi-line e.g. a
  service-account JSON), delete. The stored value is never sent back to the
  browser.

- **`STRUT_SECRET_KEY`:** set it in production. Unset → values are encrypted with
  a fixed dev key and a one-time warning logs (obfuscation, not real security).

- **A person fills a blank from Jamie** (plans/member-rights.md "Adding a
  secret"). A job (`builder`, `job`) or the assistant itself (`orchestrator`,
  where the app's context line says it has the box) names a secret it needs
  in its reply's `ask.secret`; strut's own app shows a password box under the
  question and stores the value with `secret/add` — a name with no value in
  the store or the environment, never one that has one — then sends the job,
  or the conversation, `[secret] NAME stored`. Members and admins alike; nobody needs the
  console for it. The value reaches no model, run log, transcript or
  answer (`StepDef.redact`).

- **AI builder access:** the chat agent has a read-only `list_secrets` tool
  (names + metadata only — never values) so it can reference existing
  credentials when authoring steps and prompt the user to add missing ones. It
  has no write access; adding/removing secrets stays a human action.

- **Actor secrets — a PERSON's credential, not the deployment's**
  (`src/actor-secrets.ts`, plans/code-change.md §3.2). A host that knows who
  a run is for (hive: the user's GitHub token) pushes it per actor —
  `PUT /actors/:actor/secrets/:name { value }`, `DELETE …`, `GET
  /actors/:actor/secrets` (names + timestamps; all behind `requireApiKey`,
  501 when `secrets` was injected) — into a THIRD encrypted file,
  `actor-secrets.json`, beside `secrets.json` (the default follows the
  deployment secret store's kind, not the workspace's, so a graph-backed
  host with file secrets keeps them across restarts; `createStrut({
  actorSecretStore })` overrides). Steps see nothing new: the runner binds the run's
  `ctx.services.secrets` to its **principal** once per run
  (`SecretsCapability.forPrincipal`; a shallow per-run view, the shared bag
  is never mutated), so `secrets.get("GITHUB_TOKEN")` resolves that actor's
  value first, then the deployment's, then env — for the `secretsEnv` of
  `agent`/`exec`, every lib step's `cfg.token ?? secrets.get(NAME)`, and
  cassette scrubbing alike. An automation runs as the owner and reads the
  owner's; the builder's runs read the chat actor's; an `agentTools` step
  reads the run's. Never listed by `GET /secrets`, the Secrets dialog or
  `list_secrets`. A run's `input` is persisted on `run.start`, so this is
  how a per-user credential reaches a workflow without ever being in it.

- **A package's own value** (`src/package-secrets.ts`). `PUT
  /packages/:publisher/:name/secrets/:secret { value }` sets a secret for
  that package's steps alone. The fence reads it before the person's and the
  deployment's (`secretFor`, src/capabilities.ts), so two packages that
  declare the same name can each have a value of their own, and a step
  changes nothing. It counts as set for `missing` and the subscription gate.
  Peel gives each app the connection to its own server this way. Kept in
  `actor-secrets.json` as `P_<hex(package)>_<NAME>`; never in `GET /secrets`.
  An uninstall leaves it, as it leaves the deployment's: whoever set it
  deletes it.

- **A person's secret that refreshes itself** (`src/actor-secrets.ts`;
  stadeum plans/software.md §5 item 8, plans/gmail.md §2). An OAuth access
  token, Google's, lasts about an hour. The connect seam writes it with
  `PUT /actors/:actor/secrets/:name { value, expires_in, refresh_token,
  provider }` (specs/API.md §8.2). The three extras sit in a second entry
  of the same file, `AR_<hex(actor)>_<NAME>`, which `list` does not show
  and no reader is handed. When a read finds the value within five minutes
  of its end, the store first calls `POST
  ${CONNECT_URL}/api/connect/${provider}/refresh` with `CONNECT_TOKEN`,
  keeps the new pair, and hands over the new value (`connectRefresher`).
  - **Every reader at once.** The refresh is in the actor store's `get`,
    which every read of a person's value goes through: a step's
    `secrets.get`, a package step's `secrets.own`, `secretsEnv`, git by
    host. None names a provider or sees a refresh token.
  - **One at a time.** Writes and refreshes of one (actor, name) take turns,
    and readers that come during a refresh wait for its answer. A provider
    that rotates refresh tokens (GitLab, Microsoft) invalidates the old
    pair, so two runs spending one would cost the person their connection.
    The turn is per process, which is all strut runs on one data dir.
  - **One write for the pair.** The value and its refresh are kept with the
    store's `setMany`, at a renewal and when the token is first pushed. Some
    refresh tokens work once, so a crash that kept the new value beside the
    old refresh would cost the person their connection. A failed write
    leaves the old pair in the file and fails that read; the running server
    keeps the new pair, and its next write saves it. A crash after the
    provider answers and before the write still loses the connection, and a
    host's store without `setMany` takes two writes, the value first.
  - **Refused** (`400`): the store deletes the secret and logs the
    provider's error code, never a token. The reader finds it missing and
    says to connect again.
  - **Not refreshed this time** (`401`, `404`, a `5xx`, no answer in 15 s):
    the secret stays, and that read throws `secret_refresh:`. It never
    falls back to the deployment's value of the same name.
  - **Off** without `CONNECT_URL` and `CONNECT_TOKEN`: a value is handed
    over as it is. `CONNECT_TOKEN` is hidden from steps
    (`hiddenFromSteps`, env.ts), like `STRUT_SECRET_KEY`.
  - A plain `{ value }`, from the route, `secrets.own.set` or
    `secret/add`, drops any refresh kept before.

- **A package's steps manage the secrets it provides** (`provides.secrets`
  in `strut.yaml`; src/packages/fence.ts, `own` / `deployment` in
  src/capabilities.ts). Reads stay one merged lookup for every step. Beside
  it a package's step gets two scopes, each `{ get, set, delete }` and each
  held to the names its package provides (`secret_fenced:` for any other):
  `secrets.own`, the run's principal's own actor secrets apart from the
  deployment's — wherever the run has a principal, so a page's call for its
  viewer, a workflow run as its person, the job agent's tool call — and
  `secrets.deployment`, the deployment's store (a read falls back to the
  environment, as `get` does), only on a call from the package's own
  `admin: true` app whose connection holds full scope. The app door decides
  that (`packageAdminOf`, src/apps/tools.ts) from what it already knows — the
  connection's scope (`AppRef.admin`) and the app version's `upstream` — and
  binds that ONE call's `secrets` (`adminSecrets`); a run the page launches
  takes the shared bag, so it has none. The same call is marked
  `AppRef.packageAdmin` and its bag carries strut's staff door and, on a
  Workers app's call (`workers: true`, `supportOnWorkers`), Support's
  `sphinx` (`packageAdminServices`): the `staff/*`, `support/*` and
  `earnings/read` steps its page grants answer it as they answer strut's
  own admin pages (a package's Workers app, src/apps/workers-app.ts).
  Never the earnings door, which pays out of the wallet, and never the
  staff door to the package's own steps: the fence takes `staffAdmin` and
  `earningsAdmin` off their bag, and `sphinx` too unless the package says
  `requires.sphinx: true` (below). The one money
  door a package's step may hold is `pay` (src/payments/package-pay.ts,
  docs/payments.md "The pay door"): only when its `strut.yaml` says
  `requires.pay: true`, which the install card shows as **Pays people:
  yes**, bound by the fence from the server's door on the run's own bag
  (`payDoor`, which no package or workspace step holds), never the
  registry, so a journey's copy books on itself;
  it records what a person is owed as the package's own rows and sends
  nothing; it may charge it to a customer's account (`payer`, `hold`), which
  the card says. The invite door (src/payments/package-invites.ts, docs/payments.md
  "The invite door") is granted the same way, by `requires.invites: true`
  (**Invites people: yes**): a Sphinx invite spends the wallet's starting
  sats, so it is made only on an admin's call from one of the package's own
  pages (`ctx.app.admin`, the app under the package's name), or a
  customer's there, whose account pays its sats; never an agent's tool, and
  a package lists, cancels and takes only its own (a customer only theirs).
  The one door that starts a run as someone other than the step's person is
  `humanStart` (src/human-provider.ts, docs/tasks.md "Work a person
  starts"): only the package that answers `human` here holds it, only in a
  call with a person, and it starts only a workflow whose first step asks
  for that work and runs nothing before it, as the workflow's owner. That
  package alone also reads a linked box's pages copied here, one peer's at a
  time, each with its last failed copy (`peerPages`, src/apps/peer-pages.ts),
  so it can tell the customer whose page it is, and puts a page of a linked
  box in the public view as `<peer>/<app>` (`peerPages.show`) when the
  customer's app declares its work: refused for a box with no link here and
  for a name that is an app of this box no copy made. And an
  admin's app (`admin: true`, strut's or a package's) answers an admin
  alone: a page's call of one without `AppRef.admin` — a member holding
  its token — is refused before its grants (`is an admin's app`,
  src/apps/tools.ts), its database (`sqlite/*`) and Support's files
  included; a host's call is held to its `hosts:` as before. The writers hang off strut's own
  capability in a module-private map (`secretScopesOf`), never on an object
  a step reads, and are not exported from strut's index: a step of strut's
  own or the workspace's has no scope, and a package's step has no
  `secretBlanks` either, so a member's call never sets a deployment secret
  whatever the step does. Nor does its `secrets` have `forPrincipal`: a
  package's step works for the run's person alone and never re-binds to
  read another person's value or manage their `own` (a nested or launched
  run is bound to its own person by the runner). Names and values follow the routes' rules
  (`secret_name:`, hidden names included; `secret_empty:`). Strut never logs
  or returns a value; a step that takes one lists the field in `redact`.
  Uninstalling the package leaves the values. Not isolation — a step has
  `shell` — but the door it is given says what it may do.

- **A token a step makes for whoever started the run** (`StepDef.secretOutput`,
  src/run-secrets.ts). A robot reads the tokens it joins its
  channel and its camera room with off the run it started, so the log keeps
  them; but an app's pages read every run of a workflow that is not sealed,
  so any member could have read a robot's tokens and posed as it. A step's
  type names the fields that are such a secret (`channel/device-token`'s
  `token`), and only the run's launcher (its `run.start` actor, from the
  same app) and the deployment key read them: anyone else — another
  person's page, a peer, a person token, a visitor on the public view, and
  whoever reads the graph's projection of the run — reads `"[secret]"`
  wherever one appears, where a later step copied it too (a bundle, an
  environment, a task's payload). The runner names the fields on the
  step's `step.end`, never their values, so every reader of a log can
  blank them. `src/run-secrets.test.ts`.

- **Work nobody launched runs as a person** (stadeum plans/software.md §5,
  item 15; the owner's rule of 2026-11-20: there is no box token, every
  token is a person's). `runsAs` (src/workspace.ts) names that person for
  every such run: the OWNER of the workflow it runs, with their secrets and
  on their bill, and nobody else — whoever brought it in as a person (their
  install, their subscription, their publish) or whom an admin gave it to.
  A package never names a person: no manifest key, step or request does,
  and an admin changes who with the owner routes that exist. With no owner
  a package's work launches nothing and says what to do (docs/automations.md).
  A subscription a person makes is theirs (`actor`, the `PUT`'s; never a
  field of the body): it installs as them, and its git branch is read with
  their OWN value of the secret that serves its host alone — a deployment value of the same name is
  never sent for a person (src/packages/subscriptions.ts `own`). One nobody
  made reads the deployment's value, as before, and its work has no owner.
  A package's WORKER step runs for a visitor with its package's reach
  (`provides.worker` in strut.yaml; src/apps/tools.ts `packageWorker`,
  src/packages/worker-steps.test.ts). A signed-in visitor's call on
  `POST /public/mcp` carries a visitor's few services (`VISITOR_SERVICES`,
  src/step-lint.ts), so a step a public app grants reads nothing private
  and wakes no run. A `worker: true` step that its package LISTS is the
  exception: it runs on the server's own services, which its fence then
  holds to its package (its private graph domains, a run's files, the wake
  of a parked run, the pay and invite doors when granted), with the person's own doors
  beside them (their payouts, the address their session carries). The
  step is the gate: it decides from `ctx.actor`.
  Unchanged around it: only a signed-in visitor reaches one (an anonymous
  call is `… is a worker's: sign in first`), only through an app in the
  public view that grants it, and a worker's step the manifest does not
  list keeps a visitor's few. The install shows the list
  (`provides.worker` on `GET /packages`). A member's page already runs a
  step on the server's services.
  A package's step holds the GRAPH as its package (`ownedBy`,
  src/graph/scope.ts): the graph domains its package keeps to itself
  (`private.domains`) are its to read and write through strut's graph
  steps, and every other package's are hidden from it and refuse its
  writes, as they do everyone's (docs/graph.md "Private domains"). Its own
  Cypher writes name their types, as a member's step's do (`checkedGraph`,
  docs/graph.md "Raw writes name their types").
  A package's STEP starts work only as its own run's person
  (`heldToItsRun`, src/packages/fence.ts): `runs.launch` takes the run's own
  caller, `authoring.runWorkflow` / `resumeRun` / `controlRun`,
  `jobs.launch` and `proposals.propose` take the run's actor and principal
  whatever the step passed, a request to a peer carries the run's principal
  as `x-strut-actor` (or none) and its person's own token for the peer, never
  another's (its `peers` has no `forPrincipal`), and in a run for nobody a launch is
  refused (`run_as_fenced:`), since it would run as the launched
  workflow's owner.
  An APP PAGE may manage schedules only as its viewer (src/apps/automations.ts,
  docs/automations.md "From an app's page"): the app's `grants.automations`
  names the workflows, a person (never the model-written surface) publishes
  it, the viewer must be an admin (the routes' `requireApiKey`) and, to make
  or re-time one, the owner of the workflow, since a fire runs as its owner;
  a host's or a visitor's call, `run-now` and a `callback` are refused. The
  fence is unchanged: a package STEP gets none of this. Its bag has no `proposals.decide` (a person decides,
  and the apply runs as the proposer), no `automations` (the scheduler's
  API: `fire` would run any workflow as its owner) and no `trials`. Each
  capability it holds is a FRESH object (`held`): the methods it does not hold
  forward to the original by closure, and the original is on no prototype and
  in no property a step reaches (a test walks the bag). Strut's
  own steps pass the run's person anyway; what is still open: a run that
  acts for nobody which launches another workflow (a `run/launch` in YAML,
  an app page's call with no viewer) runs it as that workflow's owner, the
  principal rule's fallback (`principalFor`).

- **Git credentials by host** (src/git-hosts.ts; stadeum plans/software.md
  §5, item 9). Which secret holds the token for a repository is the box's
  map, by HOST: strut's own entry, `github.com` → `GITHUB_TOKEN` (what its
  git steps and `git+` sources always read), and each installed package's
  `provides.git: [{ host, secret }]` (a package that still holds its own
  items, as `job`'s grants are read; made again after every package write,
  `syncGitHosts` in createStrut). One host, one secret: an install that
  would serve a host with another (github.com's included) is
  `package_conflict:`; the same one again is welcome. The lookup is the
  URL's — `https://<host>/…`, or `http://` to this machine
  (`localhost`, `127.0.0.1`, `[::1]`) — and its token is the run's value of
  that secret, read as `get` reads it: the person's own, then the
  deployment's (`secrets.git(url)`, on every capability strut builds and on
  a host's once createStrut wraps it). A host no secret serves, a `file:`
  repository and plain http to another machine get none. Every git caller
  uses it: `git/checkout`, `git/push`, `git/remote-head`, `git/remote-refs`, `git/compare`, `git+` installs,
  subscriptions (a person's: their OWN value of that secret alone), serve
  mode, `STRUT_PACKAGES` and the repo door. Nobody names the secret any
  more: `tokenSecret` is gone (2026-11-20) — a door refuses it, and an old
  one in `STRUT_PACKAGES` or `STRUT_SERVE_TOKEN_SECRET` is left unread so a
  box still boots. Before it, every one of them read `tokenSecret`
  (GITHUB_TOKEN unless named) whatever the URL, and git's helper answered
  any host: a workflow, an agent's tool call or a package could send the
  person's GitHub token — or any secret, by naming it — to a host of its
  choosing. Git is held to it too: the inline credential helper
  (src/steps/lib/git/_shared.ts) answers only when git asks for the
  token's own host (`STRUT_GIT_HOST`), so a redirect elsewhere gets
  nothing. And git gets no credential but the run's, token or not
  (`credentialArgs`, `gitEnv`): the helper list is reset on every command
  (a machine's `osxkeychain`, as Xcode's system gitconfig sets it, a
  `store`, or one a repository's config names), no askpass program
  (`GIT_ASKPASS=""`), no system config and a `HOME` with nothing in it
  (`/dev/null`: no `~/.gitconfig`, `~/.git-credentials` or `~/.netrc`,
  which git's curl reads on its own), and no ssh
  (`protocol.ssh.allow=never`: a URL rewrite would log in with the
  machine's key). Before, a run with no token for a host fell through to
  all of these and acted as the machine's user; now a private repository
  with no token fails. ONE exception, a person's own machine: with
  `STRUT_GIT_LOCAL=1` (`createStrut({ git: { local: true } })`; off by
  default, and the desktop launcher, `scripts/desktop.js`, which Peel
  runs, turns it on), a run with no token for the repository's host keeps
  that machine's git as its person set it up — its helpers, config,
  `~/.netrc`, askpass and ssh, as before this rule (`machine` in
  `credentialArgs` / `gitEnv`, from `gitLocalOf` on strut's own capability,
  which no step can set). There git may also stop on the machine's own
  prompts, a keychain dialog on a Mac, and the step waits for its person
  until its timeout, as `git` in a terminal would; with nothing saved it
  fails at once. With a token the token wins there too, for its host
  alone, and nothing of the machine's goes beside it. A forge's API
  needs the token itself, where git reads its own setup, so there a
  secret that serves a git host and has no value (the person's own nor
  the deployment's) reads the MACHINE'S OWN GIT LOGIN for that host
  (src/git-login.ts, 2026-12-10): what `git credential fill` answers
  from the helpers its person set up — the keychain, `gh auth
  setup-git`, glab, a credential manager — never a prompt, read again at
  most once a minute a host. By name (`get`: strut's `github/*` steps
  read `GITHUB_TOKEN`, a package's step its own secret) or by URL
  (`git`); a secret that serves two hosts names no one host by name. Git
  itself is not handed that login (`gitAccess`, `fetchGitRef`): it keeps
  the machine's whole setup, ~/.netrc and ssh included. Before it, Jamie's
  PR card read GitHub with no token on a person's own machine and spent
  GitHub's 60-an-hour limit for an address in about ten minutes. Never
  inferred from the operating system or a hostname: a server never uses
  its machine's credentials unless someone turned this on. `git/push` asks GitHub who the token is (`GET /user`, the
  commit's author) only with GitHub's own token — the one
  `https://github.com` gets — and a token for another host is never sent
  there. A PACKAGE's step holds `secrets.git` only when its package says
  `requires.git: true`, which the store page and `GET /packages` show; it
  then reads the run's token for any host the box serves, and still reads
  by name only what it declares. Without it the step never sees a token,
  yet strut's git steps it calls with its own ctx use the run's: the
  fence keeps a module-private reader on its view (`keepGitTokens`,
  `gitTokens` in src/capabilities.ts, not exported from strut's index),
  beside the run's own `shell` and `http` (`gitVia`), and those steps send
  the token to its host alone, through those alone — a shell or http the
  step puts in the ctx it calls them with never carries it.

- **A package's steps sending as Support** (`requires.sphinx: true`,
  2026-12-10; src/packages/fence.ts `keepsSphinx`). The `sphinx`
  capability (src/payments/sphinx-dm.ts: DMs from the treasury daemon's
  account over its message token) is on a bag in three places only: an
  admin's call from a package's own Workers app (`workers: true`), a run
  the box's Workers app launched (createStrut `sendsAsSupport`), and a
  `payout.paid` run launched for that app (docs/packages.md). Never the
  shared bag, a host's push (the Sphinx daemon's call), a member's call (an
  admin's app answers admins alone) or another app's run. Strut's own
  `support/*` steps use it there. A PACKAGE's step keeps it only when its
  package says `requires.sphinx: true` — shown on the store page ("Sends
  messages as Support") and `GET /packages` (`sphinx: true`), recorded on
  each version as `upstream.sphinx` — the call or run is for one of that
  package's OWN apps (`ctx.app` under its name), and the step is not
  running as an agent's tool (`ctx.agentTool`): a model never decides what
  Support says. Otherwise the fence takes it off, as before. So another
  package's step in the Workers app's run, a package's step in a job, and
  a package that did not ask never hold it.

- **A package's grant of strut's steps** (stadeum plans/software.md §5,
  item 16). A package's `strut.yaml` `job:` may name strut's own steps for
  the `job` workflow's agent, one by one (`job: { tools: [repositories,
  git/push] }`: a name the package does not ship is strut's; a glob is
  over its own steps alone). The host's own grant (`createStrut({ job:
  { tools } })`, `STRUT_HOST_CONFIG`) is held to nothing: any type or
  glob, an unknown one skipped at run time. Strut keeps a step from an
  agent at the CALL: one that is a page's alone (`ctx.app`: the admin
  doors, `proposal/decide`), and one that parks (`human`) refuse an agent's call
  whoever granted it. A package's grant is narrower, held to
  `strutGrantProblem` (src/job-seed.ts) at the install (`bad_package:
  strut.yaml: job.tools: <why>`) and again at every seed against the
  registry in force: strut's own step (core or lib — never a workspace's or
  another package's), not sealed (src/sealed.ts: the meta surface and the
  graders — which of those the agent holds is strut's own template's to
  say), its config naming no secret (`configSecretField`: the model would
  choose which secret it reads — `exec`, `agent`, `browser/open`,
  `http/verify`), and declaring its `effect` (what `GET /steps` lists for a
  host's connector list and `approve:` defaults, and what the store shows
  the admin). `git/push` (`effect: write`) and `github/create-pr` pass.
  The admin sees it before installing: the store's Tools section lists
  strut's steps as "strut's step" with acts/reads, `package/install`'s card
  says "strut's git/push (acts)", a search hit counts them. A granted
  step runs as the job's PERSON, like every tool the agent calls: with the
  run's ctx, its `secrets` bound to the run's principal. `git/push` takes
  the token for origin's host (`secrets.git`: that person's own value of
  the secret that serves the host, then the deployment's, never another
  person's) and sends it to that host alone; `github/create-pr` reads
  `GITHUB_TOKEN` the same way. A grant only adds: a tool is granted once
  whoever names it, an uninstall keeps another package's grant of it, and
  it asks first when any grant says so. Why the job agent had
  `git/checkout` and not `git/push`: checkout is a READ as the person (a
  private repository found mid-turn, 104fd643); a push is a WRITE as the
  person, and the line was plans/code-change.md §2's — the agent's bash
  structurally cannot push (no credential in the checkout), and landing is
  deterministic after the person approved the diff, no model between the
  approval and the pull request. A package's grant crosses it on the
  admin's install, shown as such: with `approve: [git/push]` each push is
  the person's yes, the gated `git/push` plans/proposals.md foresaw;
  without it the pull request it opens is the person's review (the
  `Code Change` page's small change). `git/push` holds two lines itself,
  for every caller (a workflow's author wired `path` and `branch`; a
  model types them, and an accepted proposal carries what it typed):
  it never pushes origin's DEFAULT branch, asked of the remote at the
  push (`ls-remote --symref origin HEAD`, as `git/remote-head` asks, with
  the same token) — `push_rejected: <branch> is origin's default branch`
  — and it pushes only a working copy `git/checkout` made for this run or
  its job: an absolute `path` whose top level, every symlink resolved,
  is under the run's own directory (an accepted proposal's: the run that
  proposed it) or the job's, `<dataDir>/jobs/<job>`, and whose repository
  is one of checkout's caches, `<dataDir>/repos/` (`notOwnWorkingCopy`).
  Another job's checkout, a path out through `..` or a link, a repository
  made by hand in the job's directory, a relative path (which resolved
  against the server's own working directory) and any other repository on
  the disk are refused before git touches it. It cannot force: the
  refspec is `HEAD:refs/heads/<branch>`, so a push that is not a
  fast-forward is `push_rejected:`. Not isolation: the agent's bash
  reaches the disk; these hold what a caller hands the step.

- **A person's SSH key is used, never held** (src/ssh-agent.ts,
  `ssh/keygen`). A job someone lets into a server logs in with ONE key per
  person: `ssh/keygen` makes it in code and stores the private half as the
  run principal's actor secret `SSH_KEY` (`secretBlanks.fill` with an
  actor: that person's blank, never overwritten; the server's blank when
  the run has no principal), answering with the public half alone. The
  agent step's `sshKeys` serves it to `bash` through an SSH agent in
  strut's own process (`SSH_AUTH_SOCK`), so the key is in no file, no
  child's environment, no prompt and no event. What is left: while a run
  lasts, its shell (and, with no sandbox between jobs, another job's shell
  on the same box) can SIGN with it, so a prompt-injected job can reach
  the person's servers; it can never copy the key out. Revoking is taking
  the public half out of `authorized_keys`, or deleting the actor secret.

- **The server's own credentials are not secrets a step reads**
  (`hiddenFromSteps`, env.ts). Every `STRUT_` name is hidden but the
  settings strut's own steps read (`STEP_READABLE_STRUT`: the default
  model, the host's models and providers, the memory db, the graph's
  namespace and embeddings, the privacy vault's key), so STRUT_API_KEY
  (the admin key, which also signs sessions, invites and file links),
  STRUT_SECRET_KEY, STRUT_PEER_KEY, STRUT_HOST_KEYS, STRUT_PEERS,
  STRUT_VOICE_TOKEN, STRUT_MOTHERSHIP_GRANTS_TOKEN,
  STRUT_MOTHERSHIP_PROVIDERS_TOKEN and any server
  credential added later are hidden unless listed. A test in env.test.ts
  keeps the list equal to the `STRUT_` names strut's code reads through a
  step's secrets. `NEO4J_PASSWORD` (the whole graph, past every reader
  list) and `BROWSER_WS_PATH` (the browser server's path) are hidden by
  name; `graph/*` with no graph on the bag opens Neo4j with the boot env's
  password. A hidden name answers nothing through `ctx.services.secrets` —
  from the env snapshot, the deployment's store or an actor's — and
  createStrut wraps a host's own `secrets` the same way (`hideSecrets`);
  `PUT /secrets` and an app's `secret/add` refuse one. Not isolation: a
  step is TypeScript in this process, and `exec` or an agent's bash can
  read the process's exec-time environment on Linux (`/proc/<pid>/environ`,
  env.ts "Known limit"). What it closes is a workflow naming one
  (`secretsEnv`, `http/verify`, `storageStateSecret`, a package's
  `requires.secrets`).

- **The wallet's credentials are not secrets a step reads**
  (plans/paid-runs.md decision 20; `src/payments/settings.ts`). The server's
  wallet (`LIGHTNING_*`, `PUT /earnings/wallet`) lives in `payments.json`,
  its own encrypted file, never `secrets.json`. Every name the
  `HIDDEN_FROM_STEPS_PREFIXES` cover (`env.ts`: `LIGHTNING_`, any case),
  and `STRUT_SECRET_KEY` (it decrypts that file) are hidden as above. What
  a step gets is `ctx.services.lightning`, the receive side, which cannot
  pay. The run archive's settings (`STRUT_ARCHIVE_S3_*`: a bucket and a
  key pair that reads every archived run log) are hidden as `STRUT_`
  names; only the server's object store (`src/object-store.ts`) uses
  them, handed to the S3 client directly and never put in `process.env`,
  so no child inherits them.

- **Credit bought at another strut is not a secret a step reads either**
  (plans/paid-runs.md §10; `src/remote.ts`). The L402 token this strut
  holds at each seller lives in `entitlements.json`, an encrypted file of
  its own beside `payments.json` (the file `plans/marketplace.md` §6
  reserves), under `ENTITLEMENT_` names the secrets capability answers
  nothing for. The `remote/*` steps present it through
  `ctx.services.remote`, which never returns it; `GET /remote/credit` (full
  scope) says what is held where, never the token. Buying is an admin's
  accepted `remote/buy-credit` proposal, paid through the payer.

- **Reach — what the AI may publish** (`src/reach.ts`, stakwork/peel
  `docs/connectors-and-authoring.md` §6). Opt-in: a host sets
  `createStrut({ builder: { reach: { tools, builtins, secrets } } })` (or
  `builder.reach` in STRUT_HOST_CONFIG); without one nothing changes. With
  one, the meta surface publishes WORKFLOWS only — `create_step` /
  `edit_step` are refused, since step code runs in this process past any
  scope — and refuses a workflow whose closure names a step outside `tools`
  (globs; control flow, `agent` and `llm` are always in), `exec` or an agent
  built-in outside `builtins` (an agent must list its built-ins in
  `toolFilter`), or a secret outside `secrets` (`secretsEnv`, a
  `tokenSecret` or `storageStateSecret` — a default too — `http/verify`'s
  `{NAME}` header templates, or one named by a template; a `git/*` step
  names none, reading the run's token for its repository's host as a
  `github/*` step reads GITHUB_TOKEN, so `tools` decides it); `meta/run-step`
  refuses a step outside it. (Apart from any reach, `meta/run-step` also
  refuses a step the calling agent asks a person before running, its
  `approve`: docs/agent-step.md, plans/one-job-agent.md §6. A job holds
  both since that plan.) The same rule (`stepProblems`) holds at RUN
  time for every step inside a version of a workflow the AI wrote (the
  version that runs, `aiWroteVersion`: a seed put back at boot, or a
  person's own later version, is not held; the AI's version run by name or
  by a pinned subflow is) or a `meta/run-step` run (`ctx.aiAuthored`, kept
  by a subflow, inherited by an agent's tool calls and a proposal's apply),
  as resolved — what a model passes a tool, a version the AI wrote before
  the host set a reach, a person's subflow changed since — and the
  launcher's MCP servers are
  dropped there. The model key the `agent` / `llm` steps read is strut's
  own and unaffected. A step in `tools` that launches a run (`run/launch`,
  `job/start`) hands that run out of reach: the host decides. A new config
  field that names a secret goes in `secretNamesIn`. Not covered: the chat
  builder (HTTP, the API key's holder), whose `create_workflow` publishes
  unstamped.

- **No OAuth.** This is a paste-a-key / service-account store by design. For
  Google Drive, paste a **service-account JSON** as `GOOGLE_SERVICE_ACCOUNT_JSON`
  (no expiry, no refresh) — far simpler than an OAuth flow for a server-side
  engine. If interactive per-end-user OAuth is ever needed, the **host app**
  (mcp) should own the OAuth dance and deposit/refresh tokens *into* this store;
  strut's `secrets` capability stays generic and provider-agnostic.

## Load tests

A box is load-tested before it goes live (plans/scale-tests.md, rulings 5
to 7): a **test** is a record on the box (`src/tests.ts`, `POST /tests`,
specs/API.md §8.4), started by an ADMIN alone — the key, an admin's
session, or an admin's own peer link (the gate lets a person token through
to `/tests`; the route asks `linkedAdmins` or full scope). Its token is
told once and kept only as a hash.

**Who becomes a test person.** A sign-up (`POST /visitors/session`, or a
visitor's ticket at `POST /auth/session`) carrying a live token in
`x-strut-test` adds that person only when this box has NEVER SEEN them:
no sign-in recorded (people.db's `seen`, written at every visitor sign-in
from this release on), no name, no linked account, and no earnings on the
books. Indexed lookups alone, never the graph: a test token only signs up
fresh keys, and a sign-up under load must not scan. Cleanup deletes what a
test person did, so a real person's data must never be in its reach:
someone already known who signs in with the token is not added. An
expired token adds no one, and the sign-in itself never fails over a test.
Test people are visitors and are never made members.

**No queue at the sign-up.** `known` is asked first; then the test's
people are checked and the person added in one synchronous step, so many
sign-ups at once never add anyone twice and none waits on another.
`tests.json` is written whole, at most one write in flight and one more
behind it with the latest state, and a sign-up never waits on it: a burst
of sign-ups is a write or two, never one each.

**Never paid** (docs/payments.md "Test people"). Every door that sends sats
refuses a test person before the payer is called. A test past `until`
adds no one, and its people stay never-paid until it is deleted.

**Cleared after.** `DELETE /tests/:id` (admin only) clears, for the
test's people alone (`src/test-cleanup.ts`; each store's count comes back
in `cleared`):

| Store | Where | How |
|---|---|---|
| Sessions | signed tokens, kept nowhere | each person is `cleared` in `tests.json` for 30 days (a visitor session's life); the gate refuses a session of theirs started before the delete (401), on every route but the sign-in |
| Runs they launched, and their files | the run store (every workflow, `__run_step__`, each `step:<type>`): `RunSummary.actor` / `run.start.actor`; `artifacts/<runId>/`, `artifacts-index/<runId>.jsonl`, `worktrees/<runId>/`, `works/<runId>.jsonl`, the parking index | `RunStore.deleteRun`; a run still going is cancelled and the DELETE answers 409 until it ended |
| Agent sessions | `sessions/`: `<actor>`, `<actor>/…`, `app/<app>/<actor>/…`, or `createdBy` them | `SessionStore.delete` |
| Graph nodes and edges they created | recorded AS THEY ARE WRITTEN: the node and edge writers tell a listener of each node or edge a write creates for a caller (`src/graph/written.ts`), and the test APPENDS a test person's, one JSON line each, to `<dataDir>/tests-wrote.jsonl` (never `tests.json`, which is rewritten whole: a test's graph writes would be a growing rewrite each), read only at DELETE, which then drops that test's people's lines; on both engines whatever the type — Neo4j keeps `created_by` only on `OWN_CREATED_BY` types; also any node with `created_by` them, their `Person` node, `StrutRun.actor` | nodes erased with their edges (`NodeEngine.erase`) and the files kept on each (`nodes/<ref_id>/`); recorded edges deleted, and on LadybugDB (whose delete hides) erased with their search row. A node they only found or updated (an upsert onto someone else's) is never recorded |
| Ledger and earnings | `payments/ledger.db`: `pay`, `pay_restores`, `adjustments`, `payees`, and their part of `pay_daily` | `LedgerStore.forgetWorkers`: the one delete the books take — the `*_kept` triggers stand down inside its transaction and are put back before it commits |
| App state keyed by them | `apps/<app>/.state/<sha256(actor)>.json`, every app | removed |
| The app monitor's call log | in memory, per app per viewer | `AppMonitor.forgetViewers` |
| The usage lines (src/usage.ts) | never written: a call with the test's token or by a test person is counted as load and marked nobody's use, and a run says `via.test` (or, launched by such a call for the app, `app.use: false`) | nothing to clear |
| Daily visitor counts | in memory, `writes` / `launches` per actor | `VisitorBudget.forget` |
| People | `people.db`: `seen`, `people` (names), `accounts` and their `places` | `People.forget` |
| A package's own data | its SQLite, its files | the package's `provides.cleanup` step, called with `{ people }`; a package that names none is listed in `kept` |

Stores keyed by a person that the delete leaves. A visitor's session
opens the public apps and nothing else, so a test person reaches none of
Jamie's conversations and wakes, builder chats, actor secrets, invites,
remote identities or app grants. Proposals and jobs a run of theirs made
(only a workflow an admin made runnable that proposes, or starts a job,
makes one) are left too: the run is gone, the record names it. Pending
withdrawals and payouts (refused before anything is on file); deposits
(an admin's); an owner account's charges for a test person's answers
(the owner's books); and an app's own SQLite (a visitor's page cannot
call `sqlite/*`). The admin's own apps, workflows and pages are never
touched: every store above is cleared by person.

**The test pass** (item 5). While a test is live, a request carrying its
token FROM THE TEST'S ADDRESS skips the per-address budgets, so a load test
from one Mac is not stopped by limits meant for one person:

- the `/public` and sign-in requests a minute (`address.requests`: the
  `/public` prefix, `/visitors/challenge`, `/visitors/session`,
  `/visitors/withdraw`, `/visitors/lnurl`, Peel's link routes
  (`/people/link`, its challenge, `/people/token`), `/devices/pair*`,
  `llms.txt`), launches a minute (`address.launches`), tool calls a minute
  (`address.calls`), and tool calls in flight from one address
  (`public-tools.address`);
- and its people skip the per-person daily caps (`person.day`: writes and
  launches) while the test is live (`inLiveTest`); past `until` the caps
  hold again, though its people stay never-paid until it is deleted.

The address is the one `POST /tests` names (as `plainAddress` reads it),
else the address the POST came from, read as every budget reads a
visitor's (`visitorAddress`: the socket, or `x-forwarded-for` through a
trusted proxy). From any other address the token lifts nothing, so a
leaked token is worth nothing elsewhere. `tests.passes(token, address)`
reads the live state on every request, never cached: at `until`, or once
DELETE forgets the test, the budgets hold again for the next request. A
test with no address (made before item 5) passes nobody.

NEVER lifted, whatever the token: the box's own limits, which are its real
capacity and the wall a load test is looking for. `STRUT_PUBLIC_RUNS_MAX`
(`public-runs.full`), the tool calls in flight on the whole server
(`public-tools.full`), an item's daily cap (`item.day`), a file link's own
budget (`file-link.requests`, which counts by run, not by address), and
every other route's budget (the index's, the reports').

An owner account's charges for a test person's answers are not changed by
the pass: a runnable item a test launches is charged as any launch is.

**Limits.** The writers record what a write names as its `created_by`:
the graph steps stamp the caller's actor, but an agent's tool call stamps
its workflow's name (agent-tools.ts `writerOf`), so a node an agent in a
test person's run wrote is not theirs to erase. A write the box made before
this release is found only by `created_by` (Neo4j: `OWN_CREATED_BY` types).
The burst and volume counters in the app monitor (a minute's, an hour's)
are left to expire.

## Links

In container mode, code in a run's sandbox writes into the run's folder
(`artifacts/<runId>`) and the job's folder (`<dataDir>/jobs/<job>`), and can
leave a link there that points anywhere. strut reads and writes those
folders as itself. So a link to strut's `secrets.json` under an app's
`public/`, or fetched through the artifact route, would hand the sandbox what
the wall keeps from it (plans/agent-containers.md §2.3).

**The rule.** Every read or write strut makes under such a folder, by a path
it did not choose, goes through `pathInside(root, path)` (src/links.ts). It
returns the real path of the target, and throws when that leaves the folder.
The caller opens the path it returned, never the one it was given.

- A link that stays inside works (`node_modules/.bin`).
- A new file is checked at its nearest existing parent. A link to nothing is
  followed to where it points, so a write through it is checked where it
  would land.
- `..` is taken as written, before any link: `a/../b` is `b`.
- A walk never enters a link to a folder (Node's own `readdir({ recursive })`
  does, so the artifact listing walks by hand).

**Both modes.** The rule holds in `local` mode too: one code path, tested by
`npm test` with no Docker. What it changes there:

- The `agent` step's editor refuses a file reached through a link out of its
  `cwd`: a host's own checkout (`input.cwd`) with a link to a sibling in a
  monorepo, a package manager's store, an `npm link`. `bash` still follows
  them.
- An app with a link to a file outside its folder fails its build; a link to
  a folder is left out of a version, as it always was.

**What it does not cover.** A sandbox that swaps a folder for a link between
strut's check and its open. Node has no `openat` that stays beneath a folder,
so the check and the open are two calls.

**The callers.**

- The artifacts capability (`fileArtifactsCapability`, src/capabilities.ts):
  `read`, `write`, and `list`, which never enters a link. So the artifact
  route, run attachments, `run/files` and every step that reads a run's files.
- `jobFilePath` (src/jobs.ts): the job file route, `job/read`, `job/file`, `docx/*`,
  `run/files` on a job, a task's files. Job uploads, written and removed.
- The `agent` step's editor, `textEdit` (and the builder chat's).
- `exec`: a relative `cwd`, and the script it writes.
- The app steps' folder (`resolveAppPath`), the app build (`app.yaml`, every
  source, `public/`, screenshots, `dist/`, a stylesheet's `@import`), the tree
  walk (`treeFiles`), the copy into a version (`copyAppDir`), a version's or a
  preview's files (`appFilePath`), the migrations, `app/look`'s `saveAs`.
- Files strut writes into a job's folder: images (src/media.ts), browser
  shots, walkthroughs and captcha rounds.
- A work's files (src/work.ts).
- `git/checkout`'s cache in container mode, `<root>/.git-cache/…`, without
  `pathInside`: strut opens no path in it. git, in the sandbox, makes it
  (`fetchCache`), and strut removes only the working copy and `.git-cache`,
  which are right in the folder (`removeJobRepo`), so it has no link to
  follow, and no swap to race.

## Files

What each file and folder in this area is, in the order of the tree.

### `src/links.ts`

THE LINK RULE ("Links" above): `pathInside(root, path)`, the real path of a path under a folder a sandbox can write, or a throw when it leaves it.

### `src/auth.ts`

the pieces of createStrut's one gate in front of EVERY route, reads included — carriesApiKey (Bearer or `?key=`) + requireApiKey (the per-route twin) + warnIfUnconfigured (STRUT_API_KEY shared secret) + the PEER KEY (STRUT_PEER_KEY: carriesPeerKey, scopeFromKey — the default `resolveScope`; a `peer` request reads, launches a `peer: true` workflow, controls a run a peer launched, and the gate 403s the rest) + the PERSON TOKEN (personToken / verifyPersonToken / personOf: the peer key attenuated to one actor, `strut-person.<claims>.<hmac>` signed like a session, Bearer only, minted by `POST /peers/tokens` — scope `peer:person`, `isPeerScope`: a peer whose actor is its credential's own, which alone launches a `peer: person` workflow, opens its actor's own sessions and gets an app's `step_run` alone on `POST /mcp`; plans/chained-orchestrators.md §2, plans/apps.md §7.4; minted with `apps: true`, the gate holds it to the apps, `appsTokenMay`; with a list of names, to those apps alone, `appNamedBy` and `onlyApps`) + actorFromHeader, the default `resolveActor` (x-strut-actor, honored only with the key; a person token's actor wins) + the FILE TOKEN (fileToken / fileScopeOf / carriesFileToken): the key attenuated to one run's or job's files, an HMAC the listing mints, what an artifact link carries as `?t=` so the key is never in a URL a served page can read. The TURN TOKEN (`turnToken` / `isTurnToken`, plans/agent-containers.md §8): an HMAC over `mcp-turn:<id>` under the run token's secret, what an ACP agent's turn sends as a bearer to its own door, `/mcp/turns/<id>` (src/turn-doors.ts), opened only while the turn lasts. The app IDENTITY a served document carries: `appIdentity` (`app:<name>@<vN>.<token>`), read back by `appOfIdentity` → `ctx.app`. The INVITE TOKEN (`inviteToken` / `inviteOf`, plans/human-steps.md §5.8): `strut-invite.<claims>.<hmac>` naming a Sphinx invite's code and the worker app, what an invite link opens that app with — it gives the one worker who comes with it the app's invite-only task types, while the daemon still has the invite. The CHANNEL TICKET (`channelTicket` / `channelTicketOf`, plans/app-channels.md §2): `strut-channel.<claims>.<hmac>` naming the viewer, the app and its version for a minute, the one credential that opens `GET /channels` — a browser host's upgrade, which carries no header (unsigned, and taken at its word, with no secret to sign under) + the VISITOR's session (plans/app-repos.md §5): role `visitor`, scope `visitor`, in a cookie of its own (`strut_visitor`, so a visitor's sign-in never replaces the operator's console session on one origin) and accepted as `Authorization: Bearer <token>` or `x-strut-visitor` (a page framed by another site keeps the token, ruled 4) — `visitorOf`, `startVisitorSession`; and the visitor's CHALLENGE (`strut-visitor.<claims>.<hmac>`, `{ host, visitorKey, nonce, exp }`, a minute, good once: `visitorChallenge` / `redeemVisitorChallenge`). The LINK CHALLENGE (`linkChallenge` / `readLinkChallenge` / `redeemLinkChallenge`, plans/people-and-hosts.md §2.1): `strut-link.<claims>.<hmac>`, `{ host, actor?, name?, nonce, exp }`, what Peel signs to link its key (ten minutes, naming a person) or renew its token (a minute, naming nobody); the token it buys is a person token whose `account` claim the gate checks against the link on every request. `fullSession` — "is this session the key's equal" — is an ALLOWLIST (no role, or `admin`), so a member's, a visitor's or a role strut does not know opens nothing. The PAIRED TOKEN (`pairedToken` / `verifyPairedToken` / `pairedOf`, src/devices.ts): `strut-paired.<claims>.<hmac>`, `{ device, app, exp }`, a paired device's Bearer, held by the gate to its link and to `POST /mcp` as host `device` (`DEVICE_HOST`); and its POLL HANDLE (`pairPoll` / `readPairPoll` / `spendPairPoll`), `strut-pair.<claims>.<hmac>`, ten minutes, answered with a token once. The HOST KEYS (`hostKeys` / `hostOf`, `STRUT_HOST_KEYS`, plans/jamie-in-tribes.md §5.1): a program that brings people to strut, scope `host`

### `src/secret-store.ts`

SecretStore iface + FileSecretStore (AES-256-GCM, STRUT_SECRET_KEY; optional filename for a second file) + MemorySecretStore — backs ctx.services.secrets + /secrets endpoints

### `src/git-hosts.ts`

GIT CREDENTIALS BY HOST (stadeum plans/software.md §5, item 9): `STRUT_GIT_HOSTS` (strut's own `github.com` → `GITHUB_TOKEN`), `tokenHost(url)` (the host a URL's token would serve: https, or http to this machine; else none), `gitSecretOf(hosts)` (the lookup, URL → secret NAME; its `hostOf(secret)`, the one host a secret serves, else undefined), `boxGitHosts(packages)` (strut's own entry, then each package's `provides.git`), `gitHostProblems` (a host two holders serve with different secrets, or name different forge steps for: what an install refuses). The map reaches steps as `secrets.git(url)` (src/capabilities.ts `hideSecrets`); "Git credentials by host" above. An entry also names its host's FORGE STEPS (plans/package-seams.md §4): `repositories`, `pull_request`, `pull_request_status` and `merge_pull_request`, full step types — strut's own entry `github.com` → `github/create-pr`, `github/pr-status`, `github/merge-pr` — read through `forgeStepsOf(hosts, host)` (the first holder's per field) by `git/repositories`, `git/pull-request`, `git/pull-request-status` and `git/merge-pull-request` (docs/steps.md); `pullRequestAt(url)` reads a pull request's page on any forge (Jamie's card, `pr-checks`, the conversation list's `prs`); the box's map itself is on the bag as `gitHosts.hosts()`, made again with the secrets' map after every package write

### `src/git-login.ts`

THE MACHINE'S OWN GIT LOGIN (`STRUT_GIT_LOCAL`, 2026-12-10): `machineLogin(run?)` reads a host's login as `git credential fill` answers it (`protocol=https`, no terminal prompt, `GIT_ASKPASS=""`, `credential.interactive=false`, 15 s), kept a minute a host, one read at a time; `machineGitLogin`, this machine's; `GitLocal` (`true`, or a test's read) and `loginOf`. `hideSecrets` reads it for a secret that serves a git host with no value (`machineLoginOf(cap)`); `gitAccess` and `fetchGitRef` keep git on the machine's own setup when the token is that login. "Git credentials by host" above

### `src/actor-secrets.ts`

per-ACTOR secrets (plans/code-change.md §3.2): ActorSecretStore over any SecretStore (`A_<hex(actor)>_<NAME>` keys; a third encrypted file, actor-secrets.json), behind PUT/DELETE /actors/:actor/secrets/:name + GET /actors/:actor/secrets. The runner binds a run's `secrets` to its principal (`SecretsCapability.forPrincipal`), so `secrets.get(NAME)` resolves the actor's value first — never in /secrets or list_secrets. A value pushed with `expires_in`, `refresh_token` and `provider` refreshes itself: `get` renews it through the connect seam (`connectRefresher`, `CONNECT_URL` + `CONNECT_TOKEN`) when it is within five minutes of its end, one refresh at a time per (actor, name); the refresh is kept under `AR_<hex(actor)>_<NAME>`, never listed or read

### `src/workflow-keys.ts`

WORKFLOW KEYS ("Workflow keys — one workflow's launch and its runs" above): `workflowKeys(store)` over any SecretStore (`K_<id>` entries; its own encrypted file, `WORKFLOW_KEYS_FILE` = workflow-keys.json) — `mint(workflow)` (the key, `strut-workflow.<id>.<secret>`, returned once; the entry holds `{ id, workflow, createdAt }` and the secret's SHA-256), `list(workflow)`, `revoke(workflow, id)`, `check(token)` (the key's record, or undefined: not one, forged, or revoked). createStrut's gate holds a request that carries one to `KEYED_ROUTES`; the launch takes `input` and `params` alone and stamps `run.start.workflowKey`; the run read answers it for those runs alone.

### `src/env.ts`

the ENV BOUNDARY: `bootEnv()` is the one way strut's own code reads the environment (env.test.ts fails on a `process.env[…]` read anywhere else under src/), and `scrubProcessEnv()` — called by the default server's entry (`startServer`: server.ts, desktop.js), never by createStrut — copies the env into that snapshot and empties `process.env` down to `KEEP_ENV` (the shell allowlist + what Node reads lazily + what Windows needs to spawn), so a step's `process.env.X`, or a child it spawns with `process.env`, finds nothing while `ctx.services.secrets` still resolves a key the deployment set in env. `STRUT_ENV_SCRUB=0` / `STRUT_ENV_KEEP`. A host that embeds strut calls it itself once its steps read through ctx.services

### `src/step-lint.ts`

the static check on a custom step's SOURCE — imports of child_process / fs / net / http (RISKY_MODULES), a `process.env` read, the global `fetch`, opening the graph itself (`openGraphBackend` and its siblings — the deployment's shared connection; a step that closed it took swarm38's graph down, 2026-10-28) — each with what to use instead. The builder's create_step / edit_step (+ meta/* twins) REFUSE on a finding (authoring.ts); `POST /steps` publishes and answers with `warnings`; the registry WARNS when it loads a workspace step from disk, whoever put it there (registry.ts `warnPastServices`, once per file version; static, so it holds under tsx, which loads a workspace `.ts` as CommonJS past any ESM resolve hook) — the place a later strut refuses to load it. `servicesPastVisitor`: the `ctx.services.<name>` a source reaches (dotted, `?.`, `["…"]`, destructured) that a VISITOR's call never carries — `VISITOR_SERVICES`, the keys of createStrut's `visitorBag` / `signedInBag` on `/public/mcp`, kept in step by hand — for an app build's warning on a granted custom step (docs/apps.md, apps.ts `pastVisitor`). `servicesPastWorker`: the same for a package's WORKER step, which a signed-in visitor's call runs on the server's own services behind its fence: only what even that call lacks — `PAST_WORKER` (what the fence takes off every package step, `fencedServices`, and the admin doors), and `pay` / `invites` its package does not ask for — kept in step with the fence by hand

### `src/steps/lib/account/`

`account/link`, `account/links`, `account/unlink` (plans/people-and-hosts.md §2.1): the viewer's linked accounts and the link challenge that links one (`{ challenge, exp, link, qr }`: Peel's `peel://strut/link?url=&challenge=` link, and it as a QR), over `ctx.services.accounts` (src/people.ts `accountsCapability`). `account/links` also answers `jamieConnect`: false when `STRUT_HOST_CONFIG` says `"jamieConnect": false` (`StrutOptions.jamieConnect`), the host linking Peel in its own settings, or when `STRUT_JAMIE_CONNECT=0` (the desktop's default: Peel cannot reach a strut on loopback), and Jamie then draws no Connect icon. A host reaches the same capability for its signed-in person through `GET /people/accounts`, `GET /people/accounts/lookup`, `POST /people/accounts`, `POST /people/accounts/challenge` and `DELETE /people/accounts/:account` (createStrut's People block, `requestAccounts`, the app door's bag too): `full` scope only (`403`), the request's actor (`resolveActor`: `x-strut-actor` beside the key, or an admin's own session; none `400`; `lookup` needs no actor), a challenge bound to `STRUT_PUBLIC_URL`, else the request's origin; `503` when nothing signs it (the capability's `no_secret:`). `GET /people/accounts/lookup?account=<kind>:<key>` resolves a linked account to its actor and metadata (`{ linked: true, actor, role?, name?, address?, at }` or `{ linked: false }`), and `POST /people/accounts` idempotently links or updates `{ account, role?, name?, address? }` for the request's actor (`409 linked_elsewhere:` if linked to another actor). `_shared.ts`'s `requireAccounts`: only a FIRST-PARTY page's own call for its viewer (`RUN_STEP_FLOW`), never an agent's tool or another app's — the Jamie app's Connect panel

### `src/devices.ts`

PAIRED DEVICES ("Paired devices" above): `createDevices(people)` — `start()` (a code and its poll handle; the codes that wait, in memory, at most `PENDING_MAX`), `poll(handle)` (pending, gone, or the paired token once the code's device is linked), and `capability(channels)`, the `device/*` steps' door on `ctx.services.devices` (`pair`, `list`, `remove`); `deviceAccount` / `deviceActor` (`device:<id>`), `normalCode` (a code as typed).

### `src/steps/lib/device/`

`device/pair { code, name }`, `device/list`, `device/remove { device }`: an app's paired devices over `ctx.services.devices`, only as an admin's own page call of that app (`deviceDoor`).

### `src/steps/lib/secret/`

secret/add { name, value } (plans/member-rights.md "Adding a secret"): a secret a PERSON types into strut's own app — a job's or the assistant's reply names it in `ask.secret` (`replyOf`, src/wake.ts, puts the name on the conversation's turn), Jamie's SecretBox stores it — FILLING A BLANK through `ctx.services.secretBlanks` (src/secret-store.ts `secretBlanks`, set by createStrut when strut owns the store): refused (`secret_set:`) when the name has a value in the store or the environment, so a member never replaces the team's model or GitHub key; never lists, reads, changes or deletes one. `fill(name, value, actor)` fills that ACTOR's blank instead (refused only when the actor has a value of their own; `secret_actor:` on a server with no actor store) — `ssh/keygen`'s door, never `secret/add`'s. Answers `{ name }` alone. Runs only as a first-party page's own call (a one-step run, for its viewer), never an agent's tool or a model-written page's; its `value` is `redact`ed from the run's events (`StepDef.redact`, runner.ts), so no log, sink or kept run holds it

### `src/tests.ts`

LOAD TESTS (plans/scale-tests.md items 4 and 5; "Load tests" above): the record `{ id, by, address?, until, createdAt, people }` in `<dataDir>/tests.json` (memory where the run store is), its token's hash alone; `signUp` (a live token adds a person `known` says this box never saw, once: `known` first, then one synchronous check-and-add, no queue), the file written at most one in flight and one behind (`saved` answers when the state is on disk), `wrote` (one line appended to `tests-wrote.jsonl` for each node or edge a test person creates, from the writers' listeners) / `wroteBy` (read at DELETE alone; `remove` drops the deleted test's people's lines, the file's one rewrite), `isTestPerson` (what every sats door asks), `inLiveTest` (a LIVE test's people: the per-person caps skip them, item 5), `passes(token, address)` (item 5: a live test's token from its own address, read synchronously on each request; createStrut's `testPass` asks it), `remove` (the test forgotten after its cleanup, its people `cleared`), `clearedSession` (a session started before the clearing). `TEST_HEADER` is `x-strut-test`.

### `src/test-cleanup.ts`

`clearTestPeople(people, deps)`: every store strut keeps by person, one after another, then each installed package's `provides.cleanup` step with `{ people }`; answers `cleared` (counts by store), `kept` (packages that name none) and `failed`. And the stores' clearers createStrut hands it: `runsOf` (a run still going is `StillRunning`, the DELETE's 409), `sessionOfPeople`, `appStateOf`, `graphOf` (what was recorded as written, and `created_by`).
