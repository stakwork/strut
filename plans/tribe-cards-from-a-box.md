# A box's Jamie: deliverables as cards in a tribe

> **Status (2026-11-30): proposed. Built: work item 1, `base` on
> `PUT /hosts/me` (stakwork/strut#965); items 2–4 are not.**
>
> - **Written against:** strut `main` @229626b2, stakwork/sphinx `master`
>   @1399ca7d, stakwork/peel `main` @efdd5fb7, stakwork/peel-android
>   `main` @0fe581c.
> - **Companion to:** `jamie-in-tribes.md` (§6 and decision 5 chose links
>   for a box; §11 left "drawing `metadata.strut` cards from a box" for
>   later); Peel's `docs/hive-tribes.md` ("Deliverables", "From a box")
>   and `docs/box-link.md`.
> - **The decisions in §6 are this plan's defaults.** Evan may overrule
>   them.

## Problem

With Hive's Jamie, a reply's deliverables (a plan, a page, an app) are
cards under the reply in Peel. A reader connected to that org opens one in
place. With a box's Jamie, the same reply has no cards:

- Pull requests and other things with an address of their own get a link
  line.
- Everything else gets one line, `In the Jamie app: Plan, Board
  https://<box>/?input=session=…`, which opens Stadeum's home in a browser.

There are two causes:

1. **Peel reads deliverables only against a Hive org.**
   `CallChatWire.artifacts` reads `metadata.strut.artifacts` only beside
   `workspace`, a Hive org's id. An entry opens through Peel's own strut, at
   `/peers/<workspace>`, and only for an org in `Stadeum.live`. A box is not
   a peer of Peel's strut, by design (`box-link.md`, "Decided": "A box is
   not an org; it stays beside Stadeum, not in it").
2. **The daemon's posts carry too little.** `metadata.strut` is
   `{ conversation, run, artifacts? }`, with no name of the box. Each entry
   keeps only `id`, `kind`, `title` and an absolute `url`
   (`StrutService`, the reply's `refs`), so a file's strut-relative link
   and an app's name are dropped.

## Design in one paragraph

The daemon names the box on each reply, as `metadata.strut.box`. This is
the address Peel is linked to: strut's `STRUT_PUBLIC_URL`, which strut
hands the host on `PUT /hosts/me`. The daemon keeps each deliverable's
strut-relative `url`, its `app`, and the fields of a peer's deliverable,
as Hive's entries carry them. When the reader is linked to the box at that
address, Peel opens an entry in that box's own strut UI showing that one
thing (`?artifact=` or `?app=`, with `&solo=1`), using the reader's own
person token. This is the same page and token Open already uses
(`BoxLink.home`). A reader who isn't linked to that box sees the card's
title, and the text's link lines as today.

## 1. What strut gains

`PUT /hosts/me` answers `base` beside `name`, `account` and `at`. It is
`STRUT_PUBLIC_URL` without its trailing `/`: the same string a link
challenge hands Peel (`accountsCapability`, `createStrut.ts`), so it equals
`BoxLink.url`. Without `STRUT_PUBLIC_URL` there is no `base`: a host's
requests reach strut on the box network (`http://strut:3000`), so their
origin is no address a reader has.

This is generic: any host that links back to strut (a Slack host, an email
gateway) needs it. A Stadeum box sets `STRUT_PUBLIC_URL` to
`https://strut.${HOST}` (`stack/stadeum.yml`). `specs/API.md` gets `base`
in the `PUT /hosts/me` row, and the host-door test in `src/places.test.ts`
checks it.

## 2. What a reply carries (the daemon)

```json
{ "strut": {
    "box": "https://strut.peel.stakwork.ai",
    "conversation": "host/sphinx/3f9a0c21b7e4",
    "run": "…",
    "artifacts": [
      { "id": "plan", "kind": "markdown", "title": "Plan", "url": "/jobs/j7/files/plan.md" },
      { "id": "board", "kind": "app", "title": "Board", "app": { "name": "acme/board", "version": "v3" } },
      { "id": "brief", "kind": "markdown", "title": "Brief", "peer": "openlaw", "job": "j9", "path": "brief.md" },
      { "id": "pr", "kind": "pull_request", "title": "PR #12", "url": "https://github.com/acme/web/pull/12" }
    ] } }
```

- **`box`:** `PUT /hosts/me`'s `base`, kept from the daemon's start. It is
  absent when strut gave none, and then the post is as it is today.
- **Each entry:** `id`, `kind`, `title`, `label?`, plus:
  - `url`: absolute, or strut-relative starting with `/`;
  - `app`: `{ name, version? }`;
  - a peer's deliverable: `peer`, `via?`, `job`, `path`.

  These are the fields of strut's `ArtifactRef` (`CALLBACKS.md` §4), with
  `app` cut to its name and version. Nothing else goes: no `content`, no
  `render`, no `summary`.
- **Size:** still at most 2 KB (`MAX_TRIBE_METADATA_BYTES`). Entries that
  don't fit are dropped from the end. Today the daemon drops them all.
- **The text is unchanged:** a link line for each absolute `url`, and the
  `In the Jamie app:` line for the rest. That line is for every reader
  with no card: the official apps, an older Peel, and a reader not linked
  to the box.

A proposal's post (`{ conversation, proposals }`) is unchanged.

## 3. What Peel does (Mac and iPhone)

**Reading.** `CallChatWire.artifacts` reads `box` where there is no
`workspace`. A post carries one or the other: Hive's Jamie never sends
`box`, and the daemon never sends `workspace`. Each entry becomes a box
target: the box's address, and what its strut UI opens:

| Entry | Opened on the box as |
| --- | --- |
| `app: { name, version? }`, or a `url` that is an app's document | `?app=<name>[@<version>]` |
| `url` `/jobs/<job>/files/…` or `/artifacts/<run>/…` | `?artifact=<url>` |
| `peer`, `via?`, `job`, `path` | `?artifact=/peers/<peer>[/peers/<via>]/jobs/<job>/files/<path>` |
| an absolute `https` `url` | the link, as any link in a message opens |
| anything else | no card |

**Opening.** Peel opens a box target only if `box` is exactly the address
of a box the reader is linked to (`Boxes.links`). It opens through
`Boxes.asMember`, so a 401 renews the token once. The page is an
`OrgPageRequest` like `BoxLink.home`, at `StrutUI.page(on: box.url,
"artifact" | "app", …)`, with the token as the first request's bearer and in
the page's storage, never in an address:

- Mac: in the web pane (`WebPane.open`);
- iPhone: in `OrgPageSheet`.

An app opens only after a confirm that names the app and the box, as a
Hive org's app does.

**Not linked.** A card whose box the reader isn't linked to shows its title
and "<host> isn't linked here", as an org's does ("@acme isn't connected
here").

**Where.** `PeelCore`:
- `CallChat.swift` (`artifacts`, `AgentArtifact(strutEntry:…)`);
- `ControlEnvelope.swift` (`StrutEntries` keeps the box);
- `AgentArtifact.Handle` gains the box target.

`PeelUI`:
- `Boxes` (opens a target);
- `ChatRow` (the cards, as for Hive);
- each app's open path.

`docs/hive-tribes.md`, "From a box", gets a "Deliverables" part.

## 4. What Peel Android does

The same, in `AgentArtifact.kt`, `ConversationScreen.kt` and its box link
(stakwork/peel-android#110), and in its docs.

## 5. Why it is safe

Any member of a tribe can write any `metadata` on their own post, so a card
may be forged.

- **A forged `box` gets nothing.** Peel hands a token only to a box the
  reader is linked to, matched by its exact address.
- **A forged entry on a box the reader is linked to opens only what they
  could open there anyway:**
  - A person token reads every GET on its box: it is a peer credential,
    and a peer reads (`docs/security.md`).
  - The table in §3 admits only strut-relative file paths and app names.
    Absolute values, `//` and `..` are refused, as is any other route.
  - An app waits for the confirm.
- **Any reader linked to the box can open the card**, not only the person
  the turn ran as. This is the box's read model, and how a Hive org's card
  opens for anyone connected to the org.

## 6. Decisions (defaults; Evan may overrule)

| # | Question | Default | Why |
| --- | --- | --- | --- |
| 1 | Where the daemon learns the box's address | **Strut answers `base` on `PUT /hosts/me`** (§1). The alternative is `DAEMON_BOX_URL` in Stadeum's compose, beside `DAEMON_JAMIE_URL` | One source, normalized as the link Peel holds is: a second setting could differ from `BoxLink.url` by a slash and match nothing |
| 2 | Who opens a card | Any reader linked to that box | As with a Hive org; the box's person tokens already read every GET |
| 3 | An app deliverable | Opens after a confirm naming the app and the box | Anyone in the tribe could have sent it (as for Hive's) |
| 4 | The conversation as a card (the reply opening the Jamie app at its conversation) | Not now: the text's `In the Jamie app:` link stays | The deliverables are what Hive showed; the link already reaches the conversation |
| 5 | Android in the same round | Yes | Both apps have the box row (stakwork/peel#586, stakwork/peel-android#130) |
| 6 | The text's link lines | Kept | Every reader without a card still needs them |

## 7. Work items

Each is its own PR against its repo's default branch, never stacked. Each
works without the others: without 1 the daemon sends no `box`, and without 2
Peel finds no `box` to read. So they can merge in any order, and only the
end-to-end check waits for all four.

| Item | Repo | What | State |
| --- | --- | --- | --- |
| 1 | strut | `base` on `PUT /hosts/me` (§1), `specs/API.md`, a test | Built (#965) |
| 2 | sphinx | The daemon: keep `base`; `box` and the fuller entries on a reply (§2); fit by dropping entries from the end; the stand-in strut (`test/strutkit.ts`) answers `base`; README | — |
| 3 | peel | §3, on Mac and iPhone; `docs/hive-tribes.md` | — |
| 4 | peel-android | §4 | — |

**End to end**, on peel.stakwork.ai once its treasury has sats and Tom's
tribe has Jamie again:
1. `@jamie` asks for a plan. Its card opens the plan in Peel as the
   member.
2. An app deliverable asks the confirm, then opens.
3. A build on a peer (`openlaw`) shows its file's card.
4. A reader not linked to the box sees the title and the link line.

## 8. Not in this plan

- Proposal cards on a box's posts.
- Opening a deliverable for a reader who isn't linked to the box (a
  public page or a read token).
- The official Sphinx apps: they show the text.
