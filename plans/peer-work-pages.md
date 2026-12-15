# A customer's work page, served by the box with the workers

Status (2026-12-15): proposed. Nothing is built yet. The questions at the end
are the owner's to answer.

Written against strut `main` @2a68096a.

## The ask

Stakwork's box ("ours") has the workers. A customer's box ("theirs") has a
work page the customer built there with Jamie, such as peel's Dissertation
Scanner. A worker signs in on ours (a browser key or Peel) and opens that
page the way they open any of our work apps. Everything our work apps have
must work on it: live updates, files of any size, the account corner,
Withdraw.

The two boxes are already linked both ways with person tokens for the apps
alone (strut#1331). On ours, the peer record for their box is named by the
customer's id (`acme`).

## The idea

**Our box keeps a copy of the page and serves it as one of its own work
apps.** The page is built and published on their box. Our box copies that
version through the link and publishes it here as `acme/<app>`. From then
on it is an ordinary app here, so everything our work apps have works with
no new code: sign-in, Peel, channels, uploads, file links, the account
corner and Withdraw.

A work page needs nothing else from their box. The Dissertation Scanner
calls the worker steps and nothing else (its `app.yaml` grants them alone).
Their box learns about the work the way it does today: through the link
(`changed`, then the answers in their own workflows).

The worker signs in on our box alone. Their box never sees a worker. That
matters because a browser's key is per box: a worker signed in on two
boxes would be two people. (Peel's Sphinx key is the same actor everywhere,
but a browser's key is not.)

## The design

### 1. Our box lists it in the public view

```yaml
apps:
  - name: acme/dissertation-scanner   # <peer>/<the app's name there>
    peer: acme
```

The name starts with the peer's id and a `/`. It is refused if an app of
ours already has that name. An admin adds it, as for any public app; for
Stakwork, fleet's script does for now.

### 2. The copy

For such an entry our box reads, with its token for `acme`:

1. `GET /apps` there, for the app's active version;
2. `GET /apps/<app>/<vN>/files`, the version's files, and each file with
   the listing's token.

Our box publishes the source files here as `acme/<app>`, through the same
`apps.publish` as `POST /apps`. The version records where it came from:
`from: { peer: "acme", app, version }`.

The copy's `app.yaml` is theirs with a fixed rewrite. **A linked box's
page, served here, calls this box's worker steps and nothing else:**

- `worker:` names the package that answers `human` here
  (`stakwork/stakwork`).
- `grants.steps` keeps only their worker-step grants, moved over:
  `stakwork/client/next` becomes `stakwork/stakwork/next`.
- Everything else that reaches out is dropped: other steps, workflows,
  `sqlite`, `automations`, `data`, `hosts`, `wallet`, `csp` (so the page
  reaches no host but ours), and the `live-video` permission.
- `tasks:` is dropped. Stakwork learns the page's tasks from the client's
  `declare` at their publish (Stakwork's side, already planned).

Kept: title, description, icon, entry, screenshots, account and the other
permissions (the camera).

**Kept fresh.** When a worker opens the page, our box asks their box for the
active version, at most once a minute. A new version is copied before the
page is served. If their box can't be reached, the copy we have is served.

### 3. `ctx.app` names the peer

`AppRef` gains `peer`. The door sets it from the version's `from`, never
from the page: `{ name: "acme/dissertation-scanner", version: "v4",
peer: "acme" }`. Stakwork's package uses it to answer only acme's work on
that page.

### 4. Who may open it

The same rules as our own work apps, because it is one.

## Tests

Two struts in one test, as `src/peers.test.ts` does.

- B publishes a page that grants its worker's steps and a step of its own.
- A has a package that answers `human` with a worker step that echoes
  `ctx.app` and `ctx.actor`, a link to B, and B's page in its public view.

Checks:

- A's `/public/apps/b/<app>/document` copies and serves B's page.
- The copy's `app.yaml` has A's worker package, the moved worker grants,
  and none of B's other grants.
- A signed-in visitor's worker call runs on A as that visitor, with
  `peer: "b"` on `ctx.app`.
- The step B's page granted for itself is refused on A.
- B publishes again: A serves the new version once the minute has passed.

## Not in this slice

- A package's own door to add a peer's page to the public view. Stakwork's
  `declare` could do it later.
- A page that needs calls to its own box. None does yet.

## Questions for the owner

1. **The list.** A public view entry `{ name: "acme/<app>", peer: "acme" }`,
   added by an admin (fleet's script for now)?
2. **Worker steps only.** The copy calls this box's worker steps and nothing
   else, with every other grant dropped?
3. **Tasks.** The copy leaves `tasks:` out, and Stakwork learns them from the
   client's `declare` forward?
4. **Freshness.** Check their version at most once a minute when a worker
   opens the page?
