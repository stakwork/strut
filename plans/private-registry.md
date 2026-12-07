# A box as a private package registry

> **Status (2026-12-07): proposed. Step 1 (the pull, §1) is built on
> `feature/private-registry-plan`, not merged. The push (§2, §3) is not.**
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
subscription at once (§2.3).

## 2. Push: a release sent to the box

### 2.1 On the box: `POST /packages/releases`

`?channel=<name>[&base=<digest>]`, and the body is the package's plain tar,
the bytes `GET …/archive?format=tar` serves.

1. **Who.** Full scope: any channel. A person token (`peer:person`): only a
   channel an admin made pushable (§2.2). A shared peer key (a strut, not a
   person), a member's session and a visitor: 403.
2. **Read.** Unpacked under the archive's rules (`unpackArchive`) and read
   into the cache (`packageStore.putDir`). The box computes the digest itself.
   Nothing is installed on the box.
3. **Name.** The package is under this box's publisher name, as a publish
   requires.
4. **Fast-forward.** The channel holds the package at `base`, or holds none of
   it and `base` is absent. Otherwise `409 release_behind: <channel> holds
   <package> at <digest>`, with `current` in the answer.
5. **Requirements.** Each `requires.packages` pin is a release in this
   catalog, or has a `git+` or `pk:` source a subscriber can read. Otherwise
   `409 release_requirement:`. A subscriber reads required packages from the
   same catalog (`subscriptions.ts`, `fetchAll`).
6. **Release.** `publishRelease` with the tar's sha256 and infohash, the
   channel moved, one write at a time with the rest. Subscribers are pinged as
   after a publish. `201 { package, version, digest, channel, catalog }`.

The gate adds the route to what a person token may POST.

### 2.2 Channels a person may push to

`PUT /packages/channels/:channel/push { push: true | false }`, full scope,
kept on the publisher record beside `publicChannels` as `pushChannels`.

A pushable channel is the team's working line (`main`). `stable` stays an
admin's: they move it to a pushed release with `PUT /packages/channels/stable`,
as today. That mirrors git, where everyone pushes to main and a release is a
tag.

### 2.3 On the desktop: `POST /packages/push`

`{ peer, channel, …the build request }`: the body of `POST /packages/build`
plus where it goes. Full scope here, one write at a time.

1. **Build** the package here (`buildPackage`) and pack its plain tar
   (`packTar`).
2. **`base`**: the digest the package is installed at here, when a
   subscription to that peer installed it. None for a package made here.
3. **Send** it through `peers.forPrincipal(actor)` to `POST /packages/releases`.
4. **On 201**, sync the subscription that follows the package, or make one
   (`{ peer, channel, package }`) when none does. From then on the pusher's
   copy follows the box, as Open repo keeps the branch it follows.
5. **On `release_behind`**, see §3.

**The pushed items stop being forks.** Today the distro door leaves a fork
whose content equals the release a fork (`planItem`, `src/packages/install.ts`).
The pusher's edited items would then stay forks, and every later release from
a teammate would wait beside them as `diverged`. So the sync after a push
stamps each fork whose content is the pushed release's, as the repo door
stamps a commit's. It stamps only that release's items; any other fork stays a
fork.

**For an agent:** a `package/push` step in the pattern of `package/commit`.
The agent asks and the person accepts. Its card says where it pushes, the
channel, and what changed.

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

- **History, diffs between releases, review.** A team that needs them keeps
  the package in a private git repo, which works today.
- **Access per package.** Anyone linked to the box reads every package in its
  catalog, private channels included.
- **The index.** Unchanged. A channel made public and listed is crawled as
  today, and nothing private reaches an index.
- **Hosts.** No host changes. A desktop shell that links to a box and puts it
  on its local strut as a peer (Peel does) gets all of this.

## Open

### Proposed, not ruled

| # | Proposal | Why |
| --- | --- | --- |
| 1 | **A subscription names the peer, not a URL** | The record says where the box is now, so a move needs nothing from its subscribers. The token is found by id, as every other reach to a peer finds it (`strut/run-workflow`, `job/start`) |
| 2 | **The key is read from the box at the `PUT`** | The link already vouches for the box. Typing a key is what makes today's form hand-wired. The record pins it, so a different box under the same id is refused |
| 3 | **Pushable channels, not roles** | A person token never says its role on the box (`member-rights.md`), so "admins push, members ask" can't be told apart through a link. Which channel people push to is what an admin decides |
| 4 | **The box never installs a pushed release** | It holds and serves it. An admin who wants it running on the box subscribes the box, or installs it |
| 5 | **A first push subscribes the pusher** | Otherwise the pusher's copy follows nothing, and the next teammate's push never reaches them |
| 6 | **Only the pushed release's forks are stamped** | It's the one case where the person's edit IS upstream. Which forks converge in general is `managed-packages.md`'s question |
| 7 | **One automatic retry when nothing overlaps** | Two people on different items of one package is the common case, and it needs no person |
| 8 | **The body is the plain tar** | It is the bytes the catalog's `tar` names and a subscriber fetches. Import takes the zip, which a browser downloads |

### Questions

1. **Who pushed.** The catalog's seal says the box released it. Should the box
   record the person per release, in a file of its own or as a member of the
   release that older readers ignore?
2. **Telling desktops at once.** Is a 10-minute poll enough, or should a push
   reach linked people's open rooms?
3. **A requirement the catalog doesn't hold.** Refuse it (§2.1 step 5), or let
   one push send both packages?
4. **Every fork equal to a release.** Should the distro door stamp all of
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
2. **Push, the box's half** (§2.1, §2.2): the route, the gate, pushable
   channels, and the refusals.
3. **Push, the desktop's half** (§2.3, §3): the route, the stamping after a
   push, the behind path, and `package/push`. Tested over two real servers:
   two desktops and one box.
4. **Docs**: `docs/packages.md`, `docs/security.md` (the gate),
   `specs/API.md`.
