# The store keeps each package's file

> **Status (2026-12-11): RULED, nothing built.** The owner ruled the
> Requirements card (v1) on 2026-12-11 and said Go. Work item 0 is this
> document. Items 1–5 follow, each its own PR against `main`; item 4 waits
> for stakwork/strut#1003.
>
> - **Written against:** strut `main` @8ce2883f (2026-12-11).
> - **Builds on:** [`marketplace.md`](marketplace.md) (packages, the
>   archive, the index §7, keys and catalogs §13),
>   [`index-listing.md`](index-listing.md) (the listing request this
>   extends) and [`private-registry.md`](private-registry.md) (a desktop's
>   send to its Stadeum, unchanged). For selling, the payments that already
>   exist: [`paid-runs.md`](paid-runs.md) (the ledger, earnings, the payer)
>   and [`docs/payments.md`](../docs/payments.md) (pay rows, payouts, the
>   payout settings).
> - **Beside:** [`torrents.md`](torrents.md) §8. The store keeps the very
>   plain tar a torrent shares; neither waits on the other.
> - **Rulings** holds what the owner ruled. What the plan chose after them
>   is under **Decided**, "Decided by the plan".

Maps to the **Package** abstraction (the catalog card, the archive, the
index row, the listing request) and, for selling, to the payments that
already exist (the ledger's pay rows, payouts to an invoice, the payout
settings). No new abstraction, node type or service.

## Overview

When this is done:
- A person publishing from a desktop presses **Put on the store** on a
  package. A desktop here is a strut with no address anyone can reach.
- Their strut sends the store its signed public catalog and the package's
  file. Anyone may do this at once, first come first served.
- From then on the store hands both to anyone who installs, and every box
  that installed the package updates from the store, whether the desktop is
  on or off. The store keeps the newest few releases of each package and
  whatever is Released.
- Each Release, Roll back or withdrawal on the desktop is sent the moment
  the desktop is on.
- A priced package can be bought on the store while the desktop is off. The
  store takes the sats and keeps them for the seller, whose desktop collects
  them when it is back on.
- Anyone can report a package, and the owner takes it down.
- The store can't change anything: every install checks the publisher's
  signature and the file's digest, as today.

**What the plan leaves out:**
- Stadeum packages: still served by their Stadeum, as now (ruling d5).
- Torrents.
- A publisher taking a package back off the store (ruled out for now).
- Peel's and Stadeum's own choice of where a desktop sends: their
  repositories, not strut's.

**Installing struts don't change.** An install already tries the URLs on the
store's signed row in order, and reads the archive from the address beside
the catalog it was served. So the store only serves a kept copy at an
address of that shape and puts that address on the row.

## Where things stand (read, not assumed)

- **The store only lists.** index.stadeum.ai is a strut with the index role
  (`src/packages/index.ts`). Its signed card binds a name to a publisher key
  and the URLs where that publisher's public catalog is served. It crawls
  each catalog and, for its package pages, fetches each package's newest
  release into its own cache (`derivePages`), but serves none of it to
  installs. Its archive route (`GET /packages/:publisher/:name/archive`)
  opens only what its *own* public catalog lists.
- **An install by name** works like this (`installByName` in
  `createStrut.ts`; `releaseUrls` in `pk.ts`):
  - It resolves the row to `pk:<row key>/<name>` and tries the row's `urls`
    in order, moving on only when a host doesn't answer.
  - It checks the catalog's seal against the row's key, and its `seq`
    against the last one seen.
  - It fetches the archive from the route beside the catalog, then from the
    release's own `urls`, and checks the unpacked tree against the digest.
  - It pins the key and the catalog URL that served it. Updates read that
    URL.
- **A desktop can't be listed today.** A listing request names a `base`, and
  the store reads `<base>/packages/catalog?public=1`
  ([`index-listing.md`](index-listing.md) §1). A desktop has no base.
- **A desktop with a Stadeum already sends its packages there**
  (`POST /packages/releases`, `pushes.ts`,
  [`private-registry.md`](private-registry.md)). The Stadeum seals them in
  its own catalog, under its own key, as the team's publisher. That path is
  unchanged.
- **The store shows what is Released** (`storeFollowsReleased` in
  `publisher.ts`, built 2026-12-11): a Release moves `public` for a package
  that is already public.
- **The plain tar** (`packTar` in `archive.ts`) is the same bytes on every
  strut that holds a package. A release's card names its `tar.sha256` (since
  2026-11-11).
- **Paying a person by invoice already exists**
  ([`docs/payments.md`](../docs/payments.md)). Each line here is a part
  item 4 reuses:
  - The ledger's pay rows, keyed by actor (`payeeBalance`).
  - The solvency checks, which count what is owed and refuse an admin's
    Withdraw that would spend it (`short_of_workers`).
  - The payout settings: the switch, the minimum and the day caps.
  - A payout to an invoice signed by the person's own key (`payouts.ts`
    `pay(actor, { invoice })`, `payoutMessage`, today for a browser's P-256
    key).
  - A Lightning address resolved to an invoice (`lightning-address.ts`).
- **stakwork/strut#1003 is open, not merged** (opened 2026-12-02, no
  review). It adds:
  - **Buy for N sats** on the store, through `buy: { at, sats }` on a
    package page and a Buy sheet that asks `<at>/public/buy` for an invoice.
  - Prices set in Selling (`PUT /packages/prices`).
  - A `sales` table in the ledger.

  Buying unlocks nothing. The sats go to the seller's own server, which
  must answer at the moment of Buy.

## Rulings

From the Requirements card, v1 (the owner, 2026-12-11):

| # | Question | Ruled |
| --- | --- | --- |
| d1 | Who may keep files on the store | **Anyone, at once, first come first served** (b) |
| d2 | How much the store keeps | **Only the newest few releases of each package; older ones dropped** (b) |
| d3 | Abuse | **Anyone can report; the owner takes down; hidden and no longer handed out at once** (a) |
| d4 | Selling while the desktop is off | **The store takes the buyer's payment and keeps it for the seller, who collects it when the desktop is back on** (b) |
| d5 | Stadeum packages | **Not kept: the store keeps only what desktops send** (b) |
| q1 | Space per publisher | **5 GB** |
| q2 | Largest package | **96 MB** |
| q3 | Days a taken-down package's files are kept | **30** |

All of the card's requirements were kept:

| # | Requirement |
| --- | --- |
| r1 | Someone publishing from a desktop puts a package on the store, switches the desktop off, and anyone can still install it. Servers that already have it still get what was released. |
| r2 | The store can't change a package. Every install still checks the publisher's signature and the file, as it does now. |
| r3 | A Release, Roll back or withdrawal on the desktop reaches the store as soon as the desktop is on. The desktop says when the store has everything, so the person knows they can switch off. |
| r4 | Servers already installing from the store need no update to install a package the store keeps. |
| r5 | The store limits what each publisher keeps there, and refuses anything past the limit, saying why. |
| r6 | The owner can take down a release, a package or a publisher. The store stops handing it out at once, and copies already installed are left alone. |
| r7 | Only what the publisher made public leaves their desktop. Private packages never do. |
| r8 | Where a desktop sends its packages (the store or its team's Stadeum) is Peel's and Stadeum's choice, not strut's. |
| r9 | A buyer can buy a priced package while the seller's desktop is off. The store keeps the sats for the seller until their desktop collects them. |

## How it goes, now ruled

**Ana, a desktop publisher, puts a package on the store.**
1. She presses **Put on the store**.
2. Her strut sends the store a signed listing for her name and her signed
   public catalog. The name is hers at once if nobody holds it (d1).
3. Her strut sends the files the store asks for.
4. Her line reads **On the store**, and she shuts her laptop.
5. Ben installs it from the store, and Carl's box updates from it.

**Ana releases often.** The store keeps the newest 3 releases of each
package, and every release the store currently shows (Released, or rolled
back to). An older release's file is deleted. Its entry stays in her signed
catalog, and a download of it says it is no longer kept. Her packages
together may use 5 GB, each at most 96 MB. A send past either is refused,
and her line says why (d2, q1, q2).

**Someone abuses it.** A visitor presses **Report**. The report lands in the
owner's Index tab. The owner takes down a release, a package or a whole
publisher (d3):
- It disappears from search and its page.
- Its files are answered "taken down" at once and deleted after 30 days
  (q3).
- A publisher taken down can't collect held sats until the owner releases
  them.
- Copies already installed are not touched.

**Ana sells it for 500 sats; Ben buys at night while her laptop is shut.**
1. Ben's Buy sheet asks the store, not Ana.
2. The store's own wallet makes the invoice, at the price Ana's last signed
   listing named.
3. Once Ben pays, the store records 500 sats as Ana's (d4).
4. Next time her laptop is on, her strut asks the store, signed with her
   key, and the store pays an invoice from her own wallet, or her Lightning
   address.
5. Her Earnings show the sale.

Buying still unlocks nothing: Ben could have installed it free, as #1003
has it.

**Ana withdraws 1.2 while she is away.** She can't: only her laptop holds
her key. She withdraws it when the laptop is on, and it reaches the store
at once. Until then, the owner's takedown is the brake.

## Work items

All in stakwork/strut. Each is its own PR against `main`, started only
after the previous one merged (never based on another PR). Tested with
`node:test` as the repo does, with the package suites run
(`src/packages/*.test.ts`, and `src/payments/*.test.ts` for items 4 and 5),
and UI text kept to short labels.

### 0. The plan document. Kind: Code Change (docs only).

Delivers this file, `plans/store-keeps-the-file.md`: the plan, with the
rulings, the contracts and the build steps, in one PR against `main`. It
also adds a line under [`index-listing.md`](index-listing.md)'s "Later"
pointing here for "a catalog served elsewhere".

Checked on its own: the PR touches only `plans/`, and CI passes.

### 1. The store keeps what a publisher sends. Kind: Code Change

Starts from `src/packages/index.ts`, `index-requests.ts`, `listing.ts`,
`card.ts`, `pk.ts` (`releaseUrls`, `fetchCatalog`), `archive.ts`
(`unpackArchive`, `packTar`), and the `/index` routes and the gate in
`src/createStrut.ts`.

Delivers:
- **The kept listing**: the listing request with `keep: true` and no `base`
  (Contracts). It is listed AT ONCE (d1) when:
  - the name is free and not reserved;
  - the key holds no row.

  It waits for the owner, as today's requests do, when it is a second name
  for the same key or another key asking for a held name. The row's own key
  edits its row at once.
- **The upload doors** (Contracts): the sealed public catalog, then each
  release's plain tar the store asks for.
  - A tar is taken only when its sha256 is the one a release of the kept
    catalog names, or, for a release with no `tar`, when it unpacks to the
    release's digest. So an upload can only ever be the right bytes.
  - A new catalog becomes the one the store serves only once it holds every
    file the catalog needs. Until then the previous one stays current, so a
    laptop shut mid-send never leaves a broken package.
- **Kept, and dropped** (d2): for each package, the newest 3 releases by the
  catalog's order and every release a public channel points at. The rest
  are deleted. Their archive answers `410 kept_dropped`, naming the
  releases still kept.
- **Limits**:
  - 5 GB per publisher, and 96 MB of plain tar per release (q1, q2).
  - A floor of free disk, below which the store takes nothing new.
  - The per-address budgets of the open routes.

  Each refusal names its limit. Each is a setting of the index:
  `STRUT_INDEX_KEEP_GB`, `STRUT_INDEX_KEEP_PACKAGE_MB`,
  `STRUT_INDEX_KEEP_RELEASES` and `STRUT_INDEX_KEEP_FLOOR_GB`.
- **Serving the kept copy** at an address of the shape an install already
  understands (Contracts), with the row's `urls` naming it. So a strut on
  `main` today installs and updates a kept package with no change. The
  crawl reads a kept row's catalog from its own copy.
- Docs: `docs/packages.md`, `specs/API.md` §16, `deploy/index/env.example`,
  AGENTS.md's env table.

Checked on its own (tests over real servers):
- A publisher strut with no reachable address seals a catalog and sends it,
  with its tars, to an index strut. Its name is listed at once.
- The publisher is stopped, and a third strut installs the package by name.
  It then updates to a second release that was sent before the stop.
- A fourth release drops the first. The first's archive answers
  `410 kept_dropped`, and a release rolled back to stays kept.
- These are refused with their codes:
  - a tar with other bytes;
  - a catalog with a lower `seq`;
  - a catalog sealed by another key;
  - a send past each limit.

### 2. Reports and takedowns. Kind: Code Change

Starts from item 1's kept store, the operator's routes, the Index tab
(`web/src/components/IndexPanel.tsx`) and the store page
(`web/src/components/Store.tsx`).

Delivers (d3, q3):
- **Report** on a package's store page: open, budgeted per address, a
  reason in a sentence.
- The reports in the Index tab.
- **Take down** for a release, a package or a publisher:
  - hidden from search and pages;
  - its kept files answered `410 kept_taken_down` with the reason;
  - deleted after 30 days (`STRUT_INDEX_TAKEDOWN_DAYS`);
  - **Restore** within that time.
- Each kept publisher's space used, shown in the Index tab.

Copies already installed are not touched.

Checked on its own:
- A reported package shows in the Index tab.
- After a takedown, the store page and search no longer show it, an install
  by name fails naming the takedown, and an install made before still runs.
- Restore brings it back.
- After the days pass, the files are gone.

### 3. A publisher sends its packages to the store. Kind: Code Change

Starts from `src/packages/publisher-listings.ts`, `publisher.ts` (the public
catalog), `pingPublic` in `src/createStrut.ts`,
`web/src/components/ListingLines.tsx` and the Packages tab.

Delivers:
- `POST /publisher/listings { index, keep: true }`: the kept listing, sent to
  the index the caller names. Strut doesn't decide where (r8): the
  application (Peel, Stadeum) names the index. Strut's Packages tab offers it
  only on a server with no public address.
- After every change to the public catalog, strut sends the store the new
  catalog and every tar it asks for. A change is Put on the store, a
  Release, a Roll back or a withdrawal.
- A send that fails is tried again every minute and at boot until it lands.
- The line reads **On the store**, **Sending…** or **Refused: <reason>**
  (r3).
- Only public releases ever leave: private channels stay on the desktop
  (r7).

Checked on its own:
- A desktop-like strut puts a package on a local index strut, and the line
  reads On the store.
- The desktop is stopped, and another strut installs the package.
- A Release made while the index is down lands once the index is back.

### 4. The store sells a kept package and holds the sats. Kind: Code Change

**Starts once #1003 is merged.** It reuses #1003's Buy sheet, its
`/public/buy` contract and its price checks, and is never based on its
branch. Starts from `main` with #1003 in it, plus:
- `src/payments/ledger*.ts`;
- `payouts.ts` (`pay`, `payoutMessage`), `withdrawals.ts` and
  `lightning-address.ts`;
- item 1's kept store.

Delivers (d4):
- **The price is the seller's signed word.** A kept listing may carry
  `prices` (Contracts). The newest accepted listing's prices are what the
  store charges.
- **The store's page** says `buy: { at: <the store>, sats }` for a priced
  kept package while the store has a wallet. So #1003's Buy sheet works
  unchanged.
- **The store's own `POST /public/buy`** also sells a kept package:
  - Its invoice comes from the store's wallet at the seller's price.
  - Each settled sale is booked to the seller, the actor `pk:<key>`, as a
    pay row of its own (`kept:<payment hash>`, the package-pay namespacing).
  - So the store's books and its solvency checks count it as owed, and an
    admin's Withdraw can't spend it.
- **The payout ask**, `POST /index/kept/:key/payout` (Contracts):
  - It is sealed by the publisher's public key, and answers the balance
    held and the sales since the last ask.
  - With an invoice, or a Lightning address and an amount, the store pays it
    through the existing payout door: one per invoice, the switch, the
    minimum, the day caps.
  - The routing fee comes out of the seller's balance, as a worker's does.
  - A publisher taken down is refused (`kept_payouts_held`) until the owner
    releases it.
- Docs: [`docs/payments.md`](../docs/payments.md), `specs/API.md`.

Checked on its own:
- An index strut with the fake wallet lists a kept package priced by a
  hand-sealed listing.
- Its page shows Buy, and its invoice comes from the store.
- Once settled, the publisher's held balance shows it.
- A hand-sealed ask with an invoice is paid once.
- A second ask with the same invoice pays nothing.
- An ask with a stale `seq`, another key's seal, or past the balance is
  refused.
- An admin's Withdraw that would spend the held sats is refused.

### 5. The desktop prices its packages and collects. Kind: Code Change

Starts from `main` with item 4 in it: the Selling app's prices (#1003),
`publisher-listings.ts`, item 3's sending, `earnings.ts`.

Delivers:
- **Prices**: a price set in Selling on a server that keeps its packages on
  a store is sent with the kept listing whenever it changes.
- **Collecting**: when the desktop is on, it reads its balance at each
  store it keeps on. When the balance is at least the store's minimum, it
  asks for it with an invoice from its own wallet, or the Lightning address
  set in Selling when it has no wallet.
- **Earnings** shows **Held at the store** and records each payout as the
  packages it sold, so the books balance.

Checked on its own:
- A desktop-like strut with the fake wallet prices a kept package, and a
  sale is made on the index strut while the desktop is stopped.
- The desktop is started: it collects, and its Earnings show the sale.
- With no wallet and a Lightning address, it collects to the address.

### 6. Turn it on. Kind: by hand

1. **The owner** updates index.stadeum.ai to a strut with items 1–5.
2. **The owner** sets the store's limits and gives the store a wallet
   (Earnings → Wallet).
3. **The owner** turns on its payout settings, the switch and the caps,
   since sellers are paid through them.
4. **The owner** moves strut's `stable`, so Stadeum boxes and desktops take
   the new strut.
5. **Peel** (stakwork/peel) names the store as a lone desktop's destination:
   its own change, outside this plan.

## Contracts

Items 1–5 share these. Names are proposals until this document (item 0)
merges.

**The kept listing** (a listing card, `listing.ts`, sealed by the public key
under `strut-listing\n` as today):

```
{ v, index, prefix, key, keep: true, description?, url?,
  prices?: { "<publisher>/<name>": <whole sats> },   (item 4)
  seq, sig }
```

`keep` and `base` never both. An index from before refuses the member, which
is right: only a keeping store reads it. A price change is a new listing
from the row's own key, applied at once.

**The upload doors** (on the store, open, budgeted per address):

```
POST /index/kept/:key/catalog        body: the sealed public catalog (≤ 4 MB)
  → 200 { current: <seq>, need: ["sha256:<tar hex>", …] }     the tars still to send
  → 403 kept_not_listed · 409 catalog_rollback | catalog_conflict · 413 kept_over_limit
PUT  /index/kept/:key/tars/:sha256   body: one release's plain tar (≤ 96 MB)
  → 201 { have, need }
  → 404 kept_not_asked (no kept release names it) · 409 kept_mismatch · 413 kept_over_limit
```

**The kept copy, served** (open, like `/index/catalog`):

```
GET /index/kept/:key/packages/catalog?public=1
GET /index/kept/:key/packages/:publisher/:name/archive?digest=sha256:…&public=1[&format=tar]
  → 410 kept_dropped { kept: [digest…] } · 410 kept_taken_down { reason }
```

The row's `urls` name the first, for example
`["https://index.stadeum.ai/index/kept/<key>/packages/catalog?public=1"]`.
Because the path ends in `/packages/catalog`, `releaseUrls` builds the
second from it, so no installing strut changes.

**Reports and takedowns** (item 2):
- `POST /index/reports { package, digest?, reason }`: open, budgeted.
- `GET /index/reports`: full scope.
- `POST /index/kept/:key/takedown { package?, digest?, reason }` and
  `…/restore`: full scope.

**Selling** (item 4):
- On the store's package page: `buy: { at: "<the store's base>", sats }`.
  This is #1003's field.
- `POST /public/buy { package }` on the store sells a kept package as #1003's
  contract says.

**The payout ask** (item 4): one card, sealed by the publisher's public key
under `strut-payout\n` (`card.ts`'s seal, as the listing):

```
POST /index/kept/:key/payout
  body: { v, index, key, seq, invoice? | (address, msat)?, sig }
  → 200 { heldMsat, sales: [{ package, msat, at }…], payout?: { state, msat, feeMsat } }
  → 401 bad seal · 409 kept_payouts_held | payout refusals as payouts.ts names them · 429
```

With no invoice and no address, the ask only reads. `seq` is fresh (within
10 minutes) and above the last from that key, as a listing's is.

## Decided

**Ruled by the owner before this plan:**
- Every strut has a parent: a desktop's is its team's Stadeum, a Stadeum's
  is the store, and a desktop with no Stadeum publishes straight to the
  store.
- Strut stays generic: where things go is the application's choice.
- Trust doesn't move. The desktop signs with its own key, an install checks
  the signature and the digest, and the store can keep a file but never
  change one.
- The store shows what is Released, and a Release moves it. Put on the store
  is per package and, for now, can't be undone.
- No DRM.

**Ruled by the owner, 2026-12-11:** d1–d5 and q1–q3, in the table under
Rulings.

**Decided by the plan, after the rulings:**
- **"Newest few" is 3** per package, plus every release a public channel
  points at, so a Roll back never points at a dropped file. It is a setting
  of the store.
- **One name per key at once, as listing has it today.** A second name for
  the same key, or another key asking for a held name, waits for the owner.
  Reserved names stay reserved. With d1, this keeps a single key from
  grabbing many names unseen.
- **A floor of free disk on the store**, below which it takes nothing new.
  With anyone able to keep 5 GB, the floor is what protects the store's
  disk.
- **No cut for the store on a sale.** The routing fee of each payout comes
  out of the seller's balance, as a worker's does.
- **No holding period on a sale.** Lightning payments are final. A publisher
  taken down can't collect until the owner releases them.
- **The seller's sats are owed money in the store's books.** They are pay
  rows on the existing ledger, counted by the solvency checks, so the
  store's admin can't withdraw them.
- **Item 4 waits for #1003** and reuses its Buy sheet, its route and its
  price checks. If #1003 isn't to be merged, item 4 brings those parts
  itself.
- **No change to installing struts.** The store serves its kept copy at an
  address an install already understands, and its own signed row names it.
- **An upload is proven by the publisher's own seal, not an account.** Only
  the key's holder can make a newer catalog, and a tar is taken only when a
  release of that catalog names its bytes.
- **The store serves a new catalog only once it holds every file the
  catalog needs.**
- **Updates, roll backs and withdrawals happen only with the desktop on**,
  and reach the store at once. The owner's takedown covers the time between.
- **Only public releases leave the desktop.**
- **A team's package stays the Stadeum's**, sealed by the Stadeum's key, as
  [`private-registry.md`](private-registry.md) built it. The desktop's own
  key signs only what it publishes itself.
- **"Parent" is not a new strut setting.** The application names the index
  (or the Stadeum) strut sends to, and strut takes it as an argument.
- **The store can still serve an older catalog than the newest**, as any
  host can today. A reader that saw a newer one refuses it by `seq`.
- **Torrents.** The store keeps each release as its plain tar, the exact
  file [`torrents.md`](torrents.md) §8 shares, and its download address is
  a ready web seed. Torrents spread one file across many holders; the store
  is one holder that never sleeps. Neither waits on the other, and this plan
  changes nothing in `torrents.md`.

## Later

- A publisher taking a package off the store.
- Held sats a seller never collects: a time after which the owner is told.
- A warning on installed copies of a package taken down (a revocation member
  on the store's card, [`index-listing.md`](index-listing.md) "Later").
- An idle rule for names: a kept row whose catalog lists nothing for 90 days
  is dropped.
- Updates of an installed package trying the row's other URLs when the
  pinned one fails.
- Stadeum packages kept as a backup.
- Paid space.
- The store seeding torrents of what it keeps.
