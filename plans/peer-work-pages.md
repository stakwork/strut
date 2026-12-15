# A work page that lives on a linked box

Status (2026-12-15): proposed. Nothing is built yet. The questions at the end
are the owner's to answer.

Written against strut `main` @2a68096a.

## The ask

Stakwork's box ("ours") has the workers. A customer's box ("theirs") has a
work page the customer built there: a page with `tasks:` in its `app.yaml`,
such as peel's Dissertation Scanner moved to the customer's box. A worker
signs in on ours (a browser key or Peel) and opens that page the way they
open any of our work apps.

- Its files come from their box.
- Its worker calls run on OUR box, as the signed-in worker. `ctx.app` says
  the page is that peer's, and the page cannot fake it.
- Every other call it makes runs on THEIR box, as our account there.

The two boxes are already linked both ways with person tokens for the apps
alone (strut#1331). On ours, the peer record for their box is named by the
customer's id (`acme`).

## Where things stand

- **Workers open work apps through the public view.** A browser worker
  and a Peel worker are both signed-in visitors. Their host reads
  `GET /public/apps/<name>` and `/document`, and relays the page's calls to
  `POST /public/mcp` (`web/src/components/SoloApp.tsx`; Peel's remote mode,
  `&public=1&from=<box>`).
- **A peer's app can already be framed through the read-through**
  (strut#307, `plans/apps.md` §7.4): `/peers/:id/apps/...` and
  `/peers/:id/mcp`. That is a person's own strut showing them an org's app:
  admin routes only, and every call goes to the peer. It cannot split calls.
- **A page names its worker package in its document**
  (`<meta name="strut-worker">`), and the kit's worker hooks call
  `<package>/<job>`. On their box that package is `stakwork/client`.
- **The account corner is the host's.** It is the sign-in, and a page
  cannot hide it. It shows a balance and Withdraw only when `<worker>/me`
  answers a balance (`web/src/account-widget.ts` `workerOf`).

## The design

### 1. Our box lists it in the public view

A public view entry may name a linked box:

```yaml
apps:
  - name: acme/dissertation-scanner   # <peer>/<the app's name there>
    peer: acme
```

The name must start with the peer's id and a `/`, and must not be an app of
ours. It is a plain app name, so Peel's grammar and every host take it as
it is. An admin adds it in the public view, as for any app. For Stakwork,
fleet's script adds it for now.

### 2. The document comes from their box, made ours

`GET /public/apps/acme/dissertation-scanner/document` reads, with our
box's token for `acme`:

1. `GET /apps` there, for the active version;
2. `GET /apps/dissertation-scanner/<vN>/files`, for their file token;
3. `dist/index.html?t=` and `dist/build.json?t=`.

Our box serves the document with four changes:

- **Our identity for it**, signed by us over
  `peer-app:acme/dissertation-scanner@<vN>`. It opens our `/public/mcp` for
  this page and nothing else. Their identity is kept in memory beside it,
  per version.
- **The public view's mark** and our server name, as our own public apps
  get.
- **`strut-worker` names our worker package**: the package that answers
  `human` here (`stakwork/stakwork`). Only when their page names one. So
  the kit's worker hooks call `stakwork/stakwork/<job>`.
- **Our file links**: their `strut-files` meta and image origin are taken
  out, and ours put in. A worker's photos are files on our box.

`GET /public/apps/acme/dissertation-scanner` answers from `build.json`:
title, description, icon, version, `permissions` (the camera) and
`account`.

### 3. Calls split on our `/public/mcp`

A call whose identity is a peer page's:

- **Not signed in**: refused, "sign in first". A worker page is a
  signed-in worker's, and every call to their box would run as our account.
- **One of our worker package's worker steps** (`<pkg>/<job>`, a
  `provides.worker` step): runs here as the signed-in worker, exactly as
  our own work app's call does (the package's reach, the worker's payouts
  door). `ctx.app` is `{ name: "dissertation-scanner", version: "vN",
  peer: "acme" }`. `peer` is new on `AppRef`, set by the door alone.
- **`app/state`**: refused. On their box it would be one state shared by
  every worker.
- **Anything else**: our box calls `step_run` on their `/mcp` with THEIR
  identity, the type, config and input, with our box's token for `acme`.
  It runs there as our account, under their page's grants. The answer
  comes back as it is. It counts against the worker's write limit here.

### 4. The account corner stays

No kit or host change. The corner is how the worker signs in and out.
Stakwork's `me` leaves out the balance on a peer page and refuses
`withdraw`, so the corner shows the sign-in alone. Strut does not refuse
`withdraw` itself: what a worker may do is the package's.

### 5. Who may open it

The same rules as our own work apps in the public view: anyone gets the
page, and a signed-in visitor (browser key, Peel) calls. A member's
session and `/mcp` are not in this slice: workers are visitors.

## Tests

Two struts in one test, as `src/peers.test.ts` does. B publishes a page
with `worker:` and two granted steps of its own. A has a package that
answers `human` with a worker step that echoes `ctx.app` and `ctx.actor`,
a link to B, and B's page in its public view.

- A's `/public/apps/b/<name>/document` is B's page with A's identity, A's
  worker package and A's file links.
- A signed-in visitor's worker call runs on A as that visitor, with
  `peer: "b"` on `ctx.app`.
- Their other call runs on B as A's link account.
- Not signed in: every call refused. A forged identity: refused.
  `app/state`: refused.

## Not in this slice

- Live updates (`useWorkerLive`, channels): the page reads again on a
  timer (`useKept`'s `refetchInterval`).
- A file over 10 MB sent to a worker step (`app/upload` goes to their box).
- A package's own door to add a peer page to the public view (Stakwork's
  `declare` could, later).
- Strut's own UI listing a peer page to members.

## Questions for the owner

1. **The list.** A public view entry `{ name: "acme/<app>", peer: "acme" }`,
   added by an admin (fleet's script for now)?
2. **The worker map.** Our box rewrites the page's `strut-worker` to the
   package that answers `human` here, and sends every other call to their
   box?
3. **Signed in only.** On a peer page, a visitor who has not signed in
   makes no call at all, reads included?
4. **The account corner.** No change: Stakwork's `me` leaves out the
   balance on a peer page, and refuses `withdraw`?
