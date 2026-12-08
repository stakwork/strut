# A box as a private package registry

> **Status (2026-12-07): proposed. Steps 1 (the pull, §1), 2 (the push,
> the box's half, §2.1–§2.4) and 3 (the push from the person's own strut,
> §2.6, §3) are built on `feature/private-registry-plan`, not merged.
> Stadeum's section (§2.5) is not.**
>
> - **Written against:** strut `main` @bbc74126.
> - **Builds on:** `marketplace.md` §12.1 (subscriptions to a catalog),
>   `followed-repos.md` §1 (subscriptions to a git branch),
>   `peer-person-links.md` (a person's own token for a peer) and
>   `member-rights.md` (what a person token may do).
> - **Leaves to** `managed-packages.md` (stakwork/strut#591, open): bringing
>   an edit onto a newer release by itself.
> - **Decided** holds only what Evan ruled. Everything this plan chose
>   itself is under **Open**, with its reason.

## Problem

A person runs strut on their desktop and is linked to their online box. They
share some packages on the index, and want others kept private: held on their
box, and pulled and pushed by their own desktops and their teammates'.

Git does this today, with a private repo. Each desktop opens the repo (Open,
Commit, Pull) or follows a branch, read with that person's own token for the
host. But every person and the box needs an account and a token on that host.

The box's own catalog can hold private packages, but five things are in the
way:

1. **Pulling needs a hand-made token.** A subscription to a catalog reads it
   with a read token an admin mints (`POST /publisher/tokens`) and copies to
   the subscriber, sent as `?t=`. The person's link token can already read the
   catalog and every archive (a peer may read), but a subscription can't use
   it.
2. **A catalog subscription takes a whole channel.** It installs every package
   the channel holds. A git subscription follows one package.
3. **Nothing pushes.** `POST /packages/publish` builds from the box's own
   workspace, and a peer may not call it.
4. **Two people on one package overwrite each other.** A publish doesn't say
   what it was built on, so the second replaces the first.
5. **The box can't tell a desktop.** A publish pings the box's peers. A desktop
   is not one of them and is behind NAT. The poll (`STRUT_DISTRO_POLL_MINUTES`,
   10 by default) still reaches it.

## Decided

| # | Question | Ruled |
| --- | --- | --- |
| 1 | Where private packages live | **On the person's online box.** Their desktops and their teammates' pull from it and push to it through their link (Evan, 2026-12-07: asked for this plan, push included) |
| 2 | What an admin sets | **Nothing about channels.** Two fixed channels, `main` (pushes land there) and `stable` (what an admin released), and one box setting, "Members can push packages". Releasing and rolling back are buttons on Stadeum's Publishing page (§2.1, §2.4, §2.5). Replaces a push flag per channel (Evan, 2026-12-07) |
| 3 | "Members can push packages" at first | **Off.** A box takes nothing from a link until an admin turns it on (Evan, 2026-12-07) |
| 4 | A review before a push reaches the team | **Yes, a third value of the setting: "Review first".** A member's push waits as a release on no channel; an admin sees its diff and merges or declines it (§2.3). Built with the push, not later. No comments on a push: a team that wants discussion uses the git route (Evan, 2026-12-07) |

## 1. Pull: a subscription through a peer

A subscription is a catalog `{ key, url, channel?, token? }` or a git branch
`{ ref }`. It gains a third form:

```
{ peer, channel?, package?, key? }
```

- **`peer`**: a peer id on file here (`PUT /peers/:id`), such as the person's
  linked box. The peer's `baseUrl` is the address, so a box that moves keeps
  its subscribers.
- **The token**: the subscription's person's own token for that peer, else the
  box's (`peers.forPrincipal(actor)`, the rule `peer-person-links.md` ruled),
  sent as `Authorization: Bearer`. It is never kept on the subscription. With
  neither, the sync fails `peer_unknown:`.
- **`key`**: read from the peer's `GET /publisher` at the `PUT` and written on
  the record. Every later catalog must be sealed by it, as today. A `PUT` that
  names `key` checks it against the peer's.
- **`package`**: one package, and the packages it requires that the catalog
  lists. Without it, the whole channel, as today.
- **`channel`**: as today.

`peer` excludes `url` and `token`. `{ key, url, token }` stays for a fleet
whose operator wires it (hive's strut-peers cron).

| | Git subscription | Peer subscription |
| --- | --- | --- |
| Address | `git+https://github.com/acme/tool@main` | `{ peer: "acme", package: "acme/tool", channel: "main" }` |
| Token | the person's own, for the host (`src/git-hosts.ts`) | the person's own, for the peer, else the box's |
| Moves when | the branch moves to a commit | the channel moves to a release |
| Trust | the host and the token | the box's key, pinned at the `PUT` |
| Follows | one package (or a bundle's parts) | one package, or a whole channel |

**On the box nothing changes.** The gate already lets a person token read
`GET /packages/catalog` (the full catalog, private channels included) and
`GET /packages/:publisher/:name/archive`.

**Updates** arrive by the poll. A push also syncs the pusher's own
subscription at once (§2.6).

## 2. Push: a release sent to the box

### 2.1 Two channels and one setting

A box that takes pushes has two channels, by these names:

- **`main`**: where a push lands once it is in. Teammates' desktops follow
  it.
- **`stable`**: what an admin released. A desktop that wants only released
  packages follows it.

Nobody creates, names or configures them. `POST /packages/publish` and
`PUT /packages/channels/:channel` still take any channel, as today, for a
fleet's own use.

One setting on the box decides what a member's push does:
`PUT /publisher { membersPush: "off" | "review" | "on" }`, full scope, kept
on the publisher record and shown on `GET /publisher`.

| Setting | A member's push |
| --- | --- |
| `off`, the default | Refused |
| `review` | Waits for an admin to merge it (§2.3) |
| `on` | Goes straight to `main` |

It can't tell admins from members: a person token never says its role on
the box (`member-rights.md`). So every push through a link is a member's,
and an admin who wants theirs on `main` at once merges it.

### 2.2 On the box: `POST /packages/releases`

`?base=<digest>`, optional. The body is the package's plain tar, the bytes
`GET …/archive?format=tar` serves.

1. **Who.** A person token (`peer:person`) when `membersPush` is `review`
   or `on`, else 403 `release_push_off:`. Full scope always, as `on`. A
   shared peer key (a strut, not a person), a member's session and a
   visitor: 403.
2. **Read.** Unpacked under the archive's rules (`unpackArchive`) and read
   into the cache (`packageStore.putDir`). The box computes the digest
   itself. Nothing is installed on the box.
3. **Name.** The package is under this box's publisher name, as a publish
   requires.
4. **Fast-forward.** `main` holds the package at `base`, or holds none of it
   and `base` is absent. Otherwise `409 release_behind: main holds
   <package> at <digest>`, with `current` in the answer.
5. **Requirements.** Each `requires.packages` pin is a release in this
   catalog, or has a `git+` or `pk:` source a subscriber can read. Otherwise
   `409 release_requirement:`. A subscriber reads required packages from the
   same catalog (`subscriptions.ts`, `fetchAll`).
6. **Release.** `publishRelease` with the tar's sha256 and infohash, one
   write at a time with the rest:
   - `on`: onto `main`. Subscribers are pinged as after a publish.
     `201 { package, version, digest, catalog }`.
   - `review`: into the catalog on no channel, so nothing installs it.
     `202 { package, version, digest, waiting: true }`.
7. **The record.** The box keeps every push in `<dataDir>/packages/pushes.json`,
   its own file, never the signed catalog: `{ package, version, digest,
   base?, actor, at, state }`, `state` one of `main` (it went straight in),
   `waiting`, `merged` or `declined` (with `by` and `decidedAt`). A
   catalog's seal says the box released it, and a reader of a public
   catalog never learns a teammate's id. `GET /packages/releases` lists
   them, waiting ones first, then newest first.

The gate adds `POST /packages/releases` to what a person token may POST.

### 2.3 Review

A waiting push is a release on no channel, plus its line in the record.

- **The diff.** `GET /packages/releases/:digest/diff` → each item that
  differs between the push and the release it was built on (`base`; none:
  every item is new), as `{ kind, name, change: "added" | "changed" |
  "removed", diff? }`. `diff` is a unified diff for an item kept as text: a
  workflow's YAML, a step's code, a Concept page, a type. An app lists the
  files that changed. Both releases are in the box's cache by digest.
- **Merge.** `POST /packages/releases/:digest/merge`, full scope (an
  admin): the same fast-forward check as a push (§2.2 step 4), then `main`
  moves to it, subscribers are pinged, and the record says `merged`. When
  `main` moved since its `base`, `409 release_behind:` and it stays
  waiting: the pusher pulls and pushes again (§3), and the admin declines
  the old one.
- **Decline.** `POST /packages/releases/:digest/decline`, full scope: the
  record says `declined`. The release stays in the catalog on no channel,
  and nothing installs it.

The pusher's desktop reads the box's `GET /packages/releases` through the
peer (a person token may read), so it can show "waiting for review".

### 2.4 Releasing

**Release** points `stable` at what `main` holds, and **Roll back** points
it at an earlier release. Both are `PUT /packages/channels/stable
{ package, digest }`, which exists. No new route.

For an agent: `package/release { package, digest? }` (no `digest`: what
`main` holds) and `package/merge { digest }`, whose calls are proposals only
an admin accepts (`approver: "admin"`, as `package/install`). Each card
says which release goes where, and what it replaces. So an admin can tell
the box's Jamie "merge bo's push" or "release acme/tool".

### 2.5 What Stadeum draws

The admin's screen is Stadeum's, not strut's (strut's own UI is for
developing strut). On the Publishing page, beside the packages kept in git:

```text
Team packages                Members can push  [ Off | Review first | On ]

acme/tool     Latest   1.3 · ana, 2 hours ago        [Release 1.3]
              Released 1.2                           Roll back ▾
              Waiting  1.4 · bo, 10 minutes ago      [Review]
acme/notes    Latest   0.4 · bo, yesterday           Released
```

**Review** opens the diff, item by item, with **Merge** and **Decline**. A
waiting push that `main` moved past says "Out of date" and can't be merged.

- **Reads:** `GET /publisher` (the setting), `GET /packages/catalog` (what
  each channel holds, every release), `GET /packages/releases` (who pushed,
  when, and what waits), `GET /packages/releases/:digest/diff`.
- **Writes:** `PUT /publisher { membersPush }`, `PUT /packages/channels/stable`,
  `POST /packages/releases/:digest/merge` and `…/decline`.
- **Words:** "Latest", "Released", "Waiting", "Review", "Merge", "Decline".
  The screen never says "channel", `main` or `stable`.

### 2.6 On the desktop: `POST /packages/push`

`{ peer, …the build request }`: the body of `POST /packages/build` plus the
peer it goes to. Full scope here, one write at a time.

1. **Build** the package here (`buildPackage`) and pack its plain tar
   (`packTar`).
2. **`base`**: the digest the package is installed at here, when a
   subscription to that peer installed it. None for a package made here.
3. **Send** it through `peers.forPrincipal(actor)` to `POST /packages/releases`.
4. **On 201 or 202**, the desktop keeps the pushed digest, and makes a
   subscription (`{ peer, channel: "main", package }`) when none follows the
   package. From then on the pusher's copy follows the box, as Open repo
   keeps the branch it follows. On 201 it syncs at once.
5. **On `release_behind`**, see §3.

**The pushed items stop being forks.** Today the distro door leaves a fork
whose content equals the release a fork (`planItem`, `src/packages/install.ts`).
The pusher's edited items would then stay forks, and every later release from
a teammate would wait beside them as `diverged`. So the sync that first
applies a digest this desktop pushed (at once on `on`, after the merge on
`review`) stamps each fork whose content is that release's, as the repo door
stamps a commit's. It stamps only that release's items; any other fork stays
a fork. A declined push stamps nothing: the edits stay this desktop's.

**For an agent:** a `package/push` step in the pattern of `package/commit`.
The agent asks and the person accepts. Its card says which box it pushes to,
what changed, and whether it goes in at once or waits for review.

## 3. Behind: two people on one package

Pushes are fast-forward only, checked item by item (workflow, step, app,
Concept page, type), and no text is merged. On `release_behind` the desktop:

1. **Syncs** its subscription. Items nobody here edited take the newer
   release. Edited ones stay active, with the release's version beside them
   (`diverged`), as today.
2. **Compares** each edited item between the two releases, `base` and
   `current`, both in the cache by digest. An item that differs between them
   was changed on both sides.
3. **None changed on both sides:** builds again and pushes with `base` set to
   `current`, once.
4. **Some did:** stops with `409 release_conflict: <items> changed on <peer>
   since you took it`. The person (or Jamie) takes theirs, or brings the edit
   onto it, and pushes again.

## What this does not do

- **Discussion and history.** No comments on a push, and no history beyond
  the releases and the record of pushes. A team that needs them keeps the
  package in a private git repo, which works today.
- **Access per package.** Anyone linked to the box reads every package in its
  catalog, private channels included.
- **The index.** Unchanged. A channel made public and listed is crawled as
  today, and nothing private reaches an index.
- **Other hosts.** Stadeum draws the admin's section (§2.5). Nothing else
  changes: a desktop shell that links to a box and puts it on its local strut
  as a peer (Peel does) gets the pull and the push.

## Open

### Proposed, not ruled

| # | Proposal | Why |
| --- | --- | --- |
| 1 | **A subscription names the peer, not a URL** | The record says where the box is now, so a move needs nothing from its subscribers. The token is found by id, as every other reach to a peer finds it (`strut/run-workflow`, `job/start`) |
| 2 | **The key is read from the box at the `PUT`** | The link already vouches for the box. Typing a key is what makes today's form hand-wired. The record pins it, so a different box under the same id is refused |
| 3 | **The box never installs a pushed release** | It holds and serves it. An admin who wants it running on the box subscribes the box, or installs it |
| 4 | **A first push subscribes the pusher** | Otherwise the pusher's copy follows nothing, and the next teammate's push never reaches them |
| 5 | **Only the pushed release's forks are stamped** | It's the one case where the person's edit IS upstream. Which forks converge in general is `managed-packages.md`'s question |
| 6 | **One automatic retry when nothing overlaps** | Two people on different items of one package is the common case, and it needs no person |
| 7 | **The body is the plain tar** | It is the bytes the catalog's `tar` names and a subscriber fetches. Import takes the zip, which a browser downloads |
| 8 | **Who pushed is the box's own file, not the catalog** | Stadeum's row needs it ("ana, 2 hours ago"). The catalog's seal says the box released it; putting teammates' ids in it would carry them into a public catalog once a release is made public |
| 9 | **A push always lands on `main`** | With fixed channels there is nothing to choose, so the route takes no channel. A fleet that wants another channel still publishes on the box |
| 10 | **A waiting push is a release on no channel** | No new store: the catalog already holds releases no channel points at, and nothing installs one. Merge is a channel move behind the fast-forward check |
| 11 | **The diff is against the release the push was built on** | It shows the pusher's change alone. Whether it still fits is the fast-forward check's question, not the diff's |
| 12 | **A waiting push that `main` moved past can't be merged** | Merging it would drop the other change. The pusher pulls and pushes again (§3), as a git PR is rebased; the admin declines the old one |
| 13 | **Merge and Decline are full scope only** | Only an admin decides, and a person token never says its role on the box. An admin reaches them through Stadeum, or through `package/merge` on the box's Jamie |

### Questions

1. **Telling desktops at once.** Is a 10-minute poll enough, or should a push
   reach linked people's open rooms?
2. **A requirement the catalog doesn't hold.** Refuse it (§2.2 step 5), or let
   one push send both packages?
3. **Every fork equal to a release.** Should the distro door stamp all of
   them, not only after a push? `managed-packages.md` lists it as a known
   limit.

## Steps

1. **Pull** (§1): the subscription's third form, its sync through the peers
   capability, and tests over two real servers. Cover the person's own token,
   the box's fallback, a peer whose `baseUrl` moved, and a wrong key refused.
   **Built 2026-12-07** (`src/packages/subscriptions.ts`; tests in
   `subscriptions.test.ts`, "a desktop following its box through a peer").
   `package` works on a `url` subscription too. A package the channel
   doesn't hold installs nothing for it and is named in `warnings`. The
   Packages page shows such a subscription as `@<peer> · <package>`.
2. **Push, the box's half** (§2.1–§2.4): the `membersPush` setting,
   `POST /packages/releases` and its refusals, the gate, the record of
   pushes and `GET /packages/releases`, the review routes (diff, merge,
   decline), `package/release` and `package/merge`.
   **Built 2026-12-07** (`src/packages/pushes.ts`, the setting and
   `markRelease` in `publisher.ts`, the two steps in
   `src/steps/lib/package/`; tests in `src/packages/pushes.test.ts` over a
   box, a desktop that builds and a teammate that follows `main`). A
   waiting push is held out of "newest release" readers by a yank,
   `waiting for review`, which the merge clears; a declined one is yanked
   `declined`. The diff is git's, in a repo diff's shape (`gitDiff`, moved
   out of `repos.ts` to share it), so Stadeum can draw both alike.
   `package/release` refuses a withdrawn release. The orchestrator alone
   grants the two steps.
3. **Push, the desktop's half** (§2.6, §3): the route, the stamping when a
   pushed release arrives, the behind path, and `package/push`. Tested over
   two real servers: two desktops and one box, under `on` and `review`.
   **Built 2026-12-07** (`createPushSender` in `src/packages/pushes.ts`,
   `converge` in `install.ts`, `pushed` and `markPushed` on a
   subscription, `src/steps/lib/package/push.ts`; tests in
   `pushes.test.ts`, "desktops pushing to their box"). With no picks a push
   carries everything under the package's name; with no version it counts
   on from the base (1.4.0 → 1.4.1), and a build at the base's own version
   tells "nothing changed" apart. Refused before anything is sent: a
   package opened as a repo, one followed from elsewhere or on a channel
   other than `main`, and a release whose `strut.yaml` holds keys a build
   here does not write (`schedules`, `job:`…: such a package lives in git).
   Known limit: a Concept page edited here still reads as an edit after
   its push.
4. **Docs**: `docs/packages.md`, `docs/security.md` (the gate),
   `specs/API.md`.
5. **Stadeum** (its own repo, after step 2 is released): the Team packages
   section, the setting and Review on the Publishing page (§2.5).
