# A box as a private package registry

> **Status (2026-12-07): proposed. Steps 1 (the pull, §1) and 2 (the push,
> the box's half, §2.1–§2.4) are merged (stakwork/strut#1118). Step 3 (the
> push from the person's own strut, §2.6, §3) is built on
> `feature/private-registry-desktop-push` (stakwork/strut#1120), not
> merged. Stadeum's section (§2.5) is not built.**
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

The aim (Evan, 2026-12-07): the power real software development has —
work on your own copy, share it, take everyone else's, never overwrite a
teammate, a review before it reaches the team, a released version — for
everyday people who do not want to understand a release pipeline.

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
| 5 | A teammate changed something you edited and have not pushed | **The team's change wins, and yours is set aside**, kept in the item's history (§3). The default (Evan, 2026-12-07) |
| 6 | Keeping yours instead | **A lock on the one item, off by default.** It sits behind a single icon and is not easy to find. No setting for a whole package (Evan, 2026-12-07) |
| 7 | Getting an edit back once it was set aside | **From the item's version history.** A lock does not bring it back: you pick yours from the history, then lock it if you want that not to happen again (Evan, 2026-12-07) |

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

`{ peer, …the build request, replace? }`: the body of `POST /packages/build`
plus the peer it goes to. Full scope here, one write at a time. The version
may be left out: it counts on from the release it builds on (1.4.0 → 1.4.1),
and a package's first push is 1.0.0.

1. **Take the team's latest** first, by the sync the poll runs (§3).
2. **Build** the package here (`buildPackage`) and pack its plain tar
   (`packTar`). With no picks: every workflow, step and app under its name,
   and the Concept pages and types the release it builds on carries.
3. **`base`**: the digest the package is installed at here, when a
   subscription to that peer installed it. None for a package made here.
4. **Send** it through `peers.forPrincipal(actor)` to `POST /packages/releases`.
5. **On 201 or 202**, the desktop keeps the pushed digest, and makes a
   subscription (`{ peer, channel: "main", package }`) when none follows the
   package. From then on the pusher's copy follows the box, as Open repo
   keeps the branch it follows. On 201 it syncs at once.
6. **On `release_behind`** (the team moved between steps 1 and 4), once
   more from step 1.

Refused before anything is sent: a package opened as a git repo, one
followed from elsewhere or on a channel other than `main`, a release that
holds what a build here does not write (a `strut.yaml` key such as
`schedules` or `job:`, a file such as `serve.yaml`: such a package lives in
git), and nothing changed.

**For an agent:** a `package/push` step in the pattern of `package/commit`.
The agent asks and the person accepts. Its card says which box it pushes to,
what changed, and whether it goes in at once or waits for review.

## 3. Two people on one package

A package followed from a peer's `main` is a **team's package**. No text is
merged, and no conflict waits to be resolved. What a person sees:

| Real software development | Here |
| --- | --- |
| Working copy, `git status` | **Your changes**: what you edited or added |
| Commit and push | **Share** (`package/push`) |
| Pull | Nothing: it updates itself |
| A PR's review | **Waiting for approval** |
| A merge conflict | "The team changed Report too. Yours is set aside." |
| main, production | Latest, Released (the admin's page, §2.5) |

Four rules, applied by the sync of a team's package (the poll's, and the
one a push runs first):

1. **Same content is the team's.** An edit here, or an item made here under
   the package's name, that has the release's content becomes the
   release's. The next release updates it. So what you pushed stops being
   an edit once it lands.
2. **The team's change wins.** When a release changed an item you edited
   and have not pushed, its version becomes active and yours is **set
   aside**: kept in the item's version list (a Concept page's is in the
   workspace history). So an edit here is always made on what is installed,
   and a push can never carry one made on an older release over a
   teammate's change. A release that left the item as your edit found it
   sets nothing aside, and neither does a release this desktop pushed: your
   later edits were made on top of it.
3. **Members add to it.** A new workflow, step or app may be made under the
   package's name. A sync leaves it alone, and the next push carries it.
4. **A push takes the team's latest first.** If that set one of your edits
   aside, the push stops with `409 release_conflict` and names it. The next
   push goes.

**Your changes** is one list (`PackageChange[]`, on `GET /packages` for a
team's package): each item `edited`, `new` or `set-aside`, with `locked`
and `replaces`. The push's card, the push and the lock read it. A set-aside
item stays listed until you edit it again or a push from here goes in.

**Getting yours back** is the item's history: make your version active
again (`PUT /workflows/:name/active`, a step's, an app's). A Concept page
has no version list: its text is in the workspace history, read there and
written again. Yours is then an edit made on the team's version, and a push
sends it knowingly.

**The lock** (`PUT /packages/:publisher/:name/lock`, `package/lock`) keeps
one edit active when a release changes the item. It is off by default and
set per item. A locked edit the team has since changed says `replaces`, and
its push names it (`replace` on the route; a field of its own on the card,
and accepting the card is the decision): it replaces the team's change.
Once your edit is pushed and lands it is the team's, and the lock goes. A
lock does not bring a set-aside edit back.

## What this does not do

- **Discussion and history.** No comments on a push, and no history beyond
  the releases and the record of pushes. A team that needs them keeps the
  package in a private git repo, which works today.
- **Merging text.** Two edits to one item are never combined: one is set
  aside. Carrying an edit onto a newer release by itself is
  `managed-packages.md`'s (stakwork/strut#591); when it lands, an edit is
  set aside only when it does not carry over.
- **Removing an item.** A push carries what is here under the package's
  name; nothing here takes an item out of a team's package.
- **A new Concept page outside the package's pages.** A page made under one
  of the package's pages goes with it. Any other is named in the picks.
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
| 5 | **In a team's package, anything with the release's content is the release's** | It replaces "only the pushed release's forks are stamped", which needed the desktop to remember each push to do it. The person's edit is upstream either way. Other subscriptions keep "a fork stays a fork" (question 3) |
| 6 | **A push takes the team's latest first, and stops once if that set an edit aside** | It replaces "one automatic retry when nothing overlaps". The conflict check ran only when the box answered behind, so a poll between two people's pushes let the second replace the first's change. Now the push and the poll run one sync and one rule |
| 7 | **The body is the plain tar** | It is the bytes the catalog's `tar` names and a subscriber fetches. Import takes the zip, which a browser downloads |
| 8 | **Who pushed is the box's own file, not the catalog** | Stadeum's row needs it ("ana, 2 hours ago"). The catalog's seal says the box released it; putting teammates' ids in it would carry them into a public catalog once a release is made public |
| 9 | **A push always lands on `main`** | With fixed channels there is nothing to choose, so the route takes no channel. A fleet that wants another channel still publishes on the box |
| 10 | **A waiting push is a release on no channel** | No new store: the catalog already holds releases no channel points at, and nothing installs one. Merge is a channel move behind the fast-forward check |
| 11 | **The diff is against the release the push was built on** | It shows the pusher's change alone. Whether it still fits is the fast-forward check's question, not the diff's |
| 12 | **A waiting push that `main` moved past can't be merged** | Merging it would drop the other change. The pusher pulls and pushes again (§3), as a git PR is rebased; the admin declines the old one |
| 13 | **Merge and Decline are full scope only** | Only an admin decides, and a person token never says its role on the box. An admin reaches them through Stadeum, or through `package/merge` on the box's Jamie |
| 14 | **The rules of §3 hold for every subscription to a peer's `main`** | `main` is where members' pushes land, so what follows it is a team's package. A fleet that follows another channel, or a catalog by URL, keeps the distro's rules |
| 15 | **A release this desktop pushed sets nothing aside** | Under Review first a push can wait for days while its person keeps editing. When it is merged, the newer edits were made on top of it. The desktop keeps its last 10 pushed digests for this |
| 16 | **A release that cannot be compared counts as a change** | When the release installed before is no longer in the cache, the team's version wins. Yours is in the history either way, and a teammate's change is never replaced by a guess |
| 17 | **A lock is on an edit of an item the team's package has** | An item made here has nothing of the team's to be kept from until it is pushed |
| 18 | **What was set aside is said until the item is edited again or a push goes in** | A poll sets an edit aside with nobody watching. It is on the package (`GET /packages`), in Jamie's Recent Packages at the next turn, and on the next push's card |
| 19 | **A first push is 1.0.0** | Nobody types a version to share with their team |

### Questions

1. **Telling desktops at once.** Is a 10-minute poll enough, or should a push
   reach linked people's open rooms?
2. **A requirement the catalog doesn't hold.** Refuse it (§2.2 step 5), or let
   one push send both packages?
3. **Every fork equal to a release.** In a team's package it is the
   release's (§3 rule 1). Should every distro subscription do the same?
   `managed-packages.md` lists it as a known limit.
4. **Telling a person at once that an edit was set aside.** Today they see
   it on the package, hear it from Jamie at their next turn, and read it on
   the next push's card. Should Jamie say it the moment it happens?
5. **Where a desktop host draws the lock.** strut's own Packages tab
   draws it (Publish → Store → Installed here: a team's package's rows,
   with one icon at the end of an edit's). Peel has no screen that lists
   packages; one that does reads `GET /packages` and calls the lock's
   route. Jamie has `package/lock`.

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
3. **Push, the desktop's half** (§2.6, §3): the route, the team's rules in
   the sync, the lock, and `package/push` and `package/lock`. Tested over
   real servers: two desktops and one box, under `on` and `review`, and a
   Concept page with each desktop on a graph of its own.
   **Built 2026-12-07** (`createPushSender` in `src/packages/pushes.ts`,
   `InstallOptions.team` in `install.ts`, `followsTeam` and the `pushed`,
   `setAside`, `locked` and `behind` marks on a subscription,
   `src/steps/lib/package/push.ts` and `lock.ts`, the `Packages` Concept
   page; tests in `pushes.test.ts`, "desktops pushing to their box" and
   "desktops pushing a team's Concept page"). The first build compared
   edits only when the box answered behind, stamped only the pusher's own
   forks, refused a new item under the package's name and kept an edited
   Concept page for good; §3 replaced it the same day.
4. **Docs**: `docs/packages.md`, `docs/security.md` (the gate),
   `specs/API.md`. **Written with each step.**
5. **Stadeum** (its own repo, after step 2 is released): the Team packages
   section, the setting and Review on the Publishing page (§2.5).
