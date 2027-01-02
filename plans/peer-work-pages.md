# A customer's work page, served by the box with the workers

Status (2026-12-15): ruled ("Yes, copy + relay", Evan). Built in the pull
request this plan is in.

Written against strut `main` @2a68096a.

## The ask

Stakwork's box ("ours") has the workers. A customer's box ("theirs") has a
work page the customer built there with Jamie, such as peel's Dissertation
Scanner. A worker signs in on ours (a browser key or Peel) and opens that
page the way they open any of our work apps. Everything our work apps have
must work on it: live updates, files of any size, the account corner.

The two boxes are already linked both ways with person tokens for the apps
alone (strut#1331). On ours, the peer record for their box is named by the
customer's id (`acme`).

## The idea

**Our box keeps a copy of the page and serves it as one of its own work
apps.** The page is built and published on their box. Our box copies that
version through the link and publishes it here as `acme/<app>`. From then
on it is an ordinary app here, so everything our work apps have works:
sign-in, Peel, channels, uploads, file links, the account corner.

**Its worker calls run here; its other calls go to their box.** A work
page is mostly worker calls, but not only: the Dissertation Scanner also
runs `title-online-check` on the first page's photo (is it postgraduate
STEM, a duplicate, already online?). That logic is the customer's, so our
box relays it to their box.

The worker signs in on our box alone. Their box never sees a worker: it
sees our link account. A browser's key is per box, so a worker signed in
on two boxes would be two people.

## The design

### 1. Our box lists it in the public view

```yaml
apps:
  - name: acme/dissertation-scanner   # <peer>/<the app's name there>
    peer: acme
```

The name starts with the peer's id and a `/`. An admin adds it, as for any
public app; a script does for now. Later a customer's `declare` (step 3 in
stakwork/stakwork `customers.md`) can add it.

Built 2026-12-17: the package that answers `human` adds it
(`ctx.services.peerPages.show(peer, app)`), and stakwork/stakwork's
`declare-work` calls it, so a page a customer's Jamie publishes reaches our
workers with no hand edit here. An end-to-end test found the gap: a
customer's page declared its work, and our box never served the page.

### 2. The copy

When a worker opens the page (its public read or its document, or the
public view's list), our box asks their box for the app's active version,
at most once a minute. A version it has not copied is copied before the
page is served. If their box can't be reached, the copy it has is served.

The copy reads, with our box's token for `acme`:

1. `GET /apps` there, for the active version;
2. `GET /apps/<app>/<vN>/files`, the version's file list and token;
3. each file but `dist/`, and `dist/index.html` for their identity.

Our box publishes the files here as `acme/<app>` (`apps.publish`, as
`POST /apps` does). It refuses to copy over an app of ours that no copy
made.

The copy's `app.yaml` is theirs, rewritten:

- **Worker steps run here.** `worker:` names the package that answers
  `human` here (`stakwork/stakwork`). For each worker job (`next`, `save`,
  `submit`, `skip`, `file`, `history`, `me`, `withdraw`, `list`) their
  grants reach under their `worker:`, the copy grants ours:
  `stakwork/client/next` becomes `stakwork/stakwork/next`.
- **Their other grants are relayed.** Their `grants.steps` and
  `grants.workflows` are kept beside the copy, not in its `app.yaml`.
- **Nothing else.** `sqlite`, `automations`, `data`, `hosts`, `wallet`,
  `csp` (so the page loads from no host but ours), `tasks`, `admin` and
  `workers` are dropped. A shared state here would be every worker's at once.
- **Live video from our server alone** (2027-01-02). A page whose app.yaml
  asks for `live-video` keeps it when the package that answers `human` here
  names a video server (`provides.human.video`, the secret that holds its
  address): the copy's `csp.resourceDomains` is that one origin, never what
  theirs lists, which would be a way out for what a worker sees and types.
  With no server named the permission is dropped, as before. The copy is made
  again when the server moves.
- **Their files alone.** The copy takes their app's files but `dist/`
  (built here), `journeys/` and `db/` (2026-12-15, Evan: "Yes, fix
  strut"). Their journeys are played on their box, in practice mode, and
  open apps of theirs: a build here checks that each app a journey opens is
  on this box, so cfj's Document Scanner, whose journey ends in cfj's
  Documents app, never built on Stakwork's box. Their migrations would make
  a database here that the copy cannot read (`sqlite` is dropped).

Kept: title, description, icon, entry, screenshots, account and the other
permissions (the camera).

What else a build here reads off this box: the workflows its grants name
(none: the copy grants no workflow), its screenshots (its own files), and
the apps its code imports (below, not in this slice).

**The copy's record** is a file strut alone writes (`peer-pages.json` in
the data directory). For each of our versions: the peer, their app and
version, and what is relayed. A version an admin publishes over the copy is
in no record, so it is a plain app of ours.

**A copy that fails** (2026-12-15, Evan: "Build it"). Strut keeps each
page's last failed copy in the record (`failed: { version?, at, why }`):
their version it was copying (absent when their box could not be asked
which), when, and why (a build's own errors, or what went wrong). The log
line stays. It is cleared whenever the copy here is their live version:
after a good copy, or a check that finds nothing new. The package that
answers `human` reads one peer's pages, a page never copied included, with
`ctx.services.peerPages.list(peer)`: `[{ name, app, failed? }]`. Its fence
binds it from the server's `peerPageReads` (refused once another package
answers `human`), and no other step's bag has either. So Stakwork shows a
customer why their page is not served, or not their latest.

### 3. A call from the copy

`step_run` on `/public/mcp` or `/mcp`, with our identity for the copy:

- **A worker step the copy grants** runs here, as the signed-in worker, as
  on any work app. `ctx.app.peer` is `"acme"`. `AppRef` gains `peer`; the
  door sets it from the copy's record, never from the page.
- **A step or workflow their app grants** (`run/*` on one of their
  workflows) goes to their `/mcp` as `step_run`, with their identity for
  that version and our box's token. It runs there as our account, under
  their app's grants. Their answer comes back as it is. It needs a
  signed-in worker, and counts against a visitor's write limit here.
- **Anything else** is checked against the copy's own grants, so it is
  refused.

If their box is down, only the relayed calls fail.

**A relayed call's files** (2026-12-15, Evan: "Yes, fix the relay"). A
page sends a file over 10 MB in parts first (`app/upload`, which every page
has, so it runs here for a copy) and names it by its `upload`: `{ name,
mediaType?, upload }`, wherever it would put `{ name, mediaType?, data }`.
Before a relayed call goes, each file it names that way (`namesUpload`,
the test every reader of a call's files applies) is sent to their box in
parts through their own `app/upload`, as our account with their identity,
and the call names their upload in its place. The call takes ours, sent or
not. An upload this box does not have refuses the call, and a part their
box refuses refuses it too: their box is never sent an upload it does not
have. A file inside the call (`data`) goes as it is.

### 4. The account corner

Unchanged: the copy is one of our apps. Stakwork's package decides what
`me` and `withdraw` answer on a customer's page (`ctx.app.peer`).

## Tests

Two struts in one test, as `src/peers.test.ts` does. B's page grants its
worker's steps, a step of its own and a workflow of its own. A has a
package that answers `human` with worker steps, a link to B, and B's page
in its public view.

- A's `/public/apps/b/<app>/document` copies and serves B's page.
- The copy's `app.yaml` has A's worker package, the worker grants moved
  over, and none of B's other grants.
- A signed-in visitor's worker call runs on A as that visitor, with
  `peer: "b"` on `ctx.app`.
- B's own step and a launch of B's workflow, from the copy, run on B as
  A's link account.
- Not signed in: a relayed call is refused. A step nobody granted:
  refused.
- B publishes again: A serves the new version once the minute has passed.
- B is down: the worker call still runs; the relayed call fails.
- A page of B's that does not build on A (it imports a kit of B's): no
  copy, and A's `human` package reads B's version, when and why, for B
  alone; another package of A's has no such read. B's next version builds:
  once the minute is past, A copies it and the failure is gone.
- A launch of B's workflow with a file over 10 MB sent in parts here:
  their box takes two parts through its own `app/upload`, and their run
  reads the same bytes. A file inside the call goes as it is. An upload A
  does not have is refused, and B is sent nothing.

## Not in this slice

- A page whose code imports another app of theirs (`import … from
  "<app>/…"`, plans/apps.md §3.4): the build here finds no such app, and
  the copy is refused, naming it. Its code needs that app, so it can't be
  left out the way a journey is; copying the apps it imports would be the
  fix, when a page needs it.
