# Browser workers — sign in and withdraw with no app

> **2026-12-14: strut keeps no task store of its own now** (plans/retire-task-store.md).
> The store this plan built, its `task/*`, `grade/*` and `staff/*` steps and the
> `strut/tasks` app are gone; the package that answers the `human` step keeps
> the work. What stays in strut is in docs/tasks.md. The rest is a record.

Status: BUILT (2026-12-03), all three steps in one PR. The rulings are at
the end; "Built differently" says where the build left the plan.

Source: Evan, 2026-12-03, on openwork.stadeum.ai: "i cant sign in when i
load directly in a web browser … instead of forcing users to download peel,
what about supporting plain web browser? Where they can withdraw (if they
have the right balance) by paying directly a LN invoice from the
sphinx-daemon in stadeum".

This revises `human-steps.md` §8.2 for one case only, a worker whose
sign-in gave no Sphinx address: its ruling 10 ("In v1 a worker withdraws
only through Peel") and its "Not taken" on invoices. A worker in Peel is
paid exactly as today.

Written against strut `main` @5eedc6f1 and sphinx @cde9e38a.

## The decision

A worker opens the link in any browser, taps once to sign in, works, and
withdraws to any Lightning wallet or exchange by pasting an invoice. Later,
by typing a Lightning address once.

## What is there today

- **Browser sign-in is built and off.** The `key` method makes a
  non-extractable P-256 key in the browser at the first sign-in and signs
  the challenge with it (`web/src/visitor-signin.ts` `signInWithKey`; the
  actor is `p256:<hex>`). When it is the only method the browser can do,
  it is one tap with no sheet (`web/src/components/AppHost.tsx`). The
  session lasts 30 days (`src/auth.ts` `VISITOR_SESSION_DAYS`).
- **A public view that names no sign-in offers `sphinx` alone**
  (`src/public-surface.ts` `DEFAULT_SIGN_IN`). A plain browser cannot do
  `sphinx`, so the host answers the page's sign-in with an error
  (`no sign-in this browser can do here`) and the page's button does
  nothing. Seen on openwork.
- **A withdrawal pays only the Sphinx address the session carries**, by
  keysend (`src/payments/payouts.ts`). A `key` sign-in has none:
  `no_address`.
- **The wallet already pays an invoice** through the daemon's `POST /pay`
  (`src/payments/payer.ts`), for an admin's Withdraw and for a purchase
  (`src/payments/withdrawals.ts`).
- **A double withdrawal is already stopped at the reserve**
  (`ledger-sqlite.ts` `reservePayout`): one transaction checks the switch,
  the minimum, the balance and the day's caps, then takes
  `msat + maxFeeMsat` off the balance before anything is sent. One payout
  per worker may be out, held by a unique index (`payouts_out_worker`).

## The worker's flow

1. Open the link. The page loads as it does now.
2. Tap the page's sign-in. Signed in at once.
3. Work and earn.
4. Tap Withdraw. A sheet asks for an invoice, shows the amount and the
   fee cap it read from it, and pays on one more tap.
5. With a Lightning address (PR 3): type it once. Every later withdrawal
   is the amount and one tap.

## Sign-in

- **A public view that names no sign-in offers `sphinx` and `key`.** In
  Peel nothing changes: the host asks the wallet first. In a browser it is
  the one tap above. A view that names its methods keeps them.
- **A page whose host can do none of the offered methods says so**, in
  place of a button that does nothing.
- **The account lives in that browser.** Clearing its data, another
  device or a private window is a new worker with no balance. Safari
  removes a site's stored data after about a week without a visit. The
  sheet says this once, at the first withdrawal. Keeping an account for
  good is not in this plan (below).

## Withdraw

### The host asks where it goes, never the page

§8.2 refused "the page hands strut an invoice or an address": a page a
model wrote would choose where a worker's money goes. That stays.

- The step is unchanged: `task/withdraw { msat }`, nothing else.
- For a session with no Sphinx address, strut's own host page
  (`web/src/app-host.ts`) answers the page's `task/withdraw` itself: it
  opens its sheet, and sends what the worker typed to strut on a route the
  page's frame cannot call. The account widget's Withdraw opens the same
  sheet. A published app needs no rebuild.
- `task/me`'s `payout` says how a withdrawal leaves: a new
  `to: "lightning"` beside `on`, in place of `why: "no_address"`, when the
  actor is a browser key and the wallet can pay an invoice.

### Each withdrawal is signed by the browser's key

Today a stolen session can pay only the worker's own address. An invoice
names its own payee, so the session alone must not be enough.

`POST /visitors/withdraw { challenge, sig, invoice }`, beside the sign-in
routes, with the visitor's session:

- `challenge` is a fresh one from `GET /visitors/challenge` (a minute,
  good once, bound to the host).
- `sig` is the browser key's signature over
  `strut-payout:<challenge>:<invoice>`.
- strut verifies it with the key in the session's actor (`p256:<hex>`,
  `VERIFIERS["ecdsa-p256"]`). Nothing is stored to check it.

A stolen token cannot sign. What remains is a script running in the host
page in the worker's own browser, which is the floor for anything a
browser holds.

Only a `key` sign-in withdraws this way in this plan. `lnurl`, `nostr`
and `ticket` stay `no_address`.

### What strut checks

In `payouts.pay`, the same checks in the same order, with these changes:

1. **Where it goes.** The invoice decodes (`src/payments/bolt11.ts`), is
   for mainnet, names an amount, and has not expired. `msat` is the
   invoice's amount: the sheet showed it, and the worker confirmed it.
2. **The wallet can pay an invoice** (`payer.pay`), not keysend. An NWC
   wallet can.
3. Solvency, unchanged.
4. **The reserve, unchanged, keyed by the invoice's payment hash.** The
   payout's `key` is the payment hash, so the same invoice a second time
   meets the table's primary key and is refused. `address` holds the
   invoice. No schema change.

The worker pays the routing fee, at most its cap (0.5%, or 5 sats when
that is more), as ruling 3 has it. To an outside wallet the fee is real.

### Sending and ending

`withdrawals.ts` gains a worker's invoice send: kept on file before it
goes, as an invoice's send is, with the keysend's two hooks into the
ledger (`payoutSettled`, `payoutFailed`).

- **The reserve comes back only on `failed`.** Pending is unknown, never
  failed.
- **Stale** is the invoice rule: past its expiry plus the margin. It then
  waits for staff (ruling 9). There is no cancel for an invoice.
- **What `failed` means below strut.** The mixer debits the account and
  records the payment together, then ends it as CLN answers. A payment
  CLN has not answered stays open, and a reconciler asks CLN once a minute.
  It refunds only when CLN shows nothing complete and nothing in flight on
  two looks 30 s apart (sphinx `mixer/src/outpay.rs`, `send.rs` `openpay`;
  since sphinx 9fd9fc15, 2026-11-10). So an invoice held open stays
  pending and cannot read as failed. `withdrawals.ts` still says the mixer
  never refunds an unanswered pay; the build checks which mixer the box's
  LSP runs and corrects the note.
- **One gap, in the daemon.** It writes `failed` for any answer that is
  not complete (sphinx `wasm/daemon/src/wallet.ts` `finish`), and the LSP
  answers a second send of a settled invoice as failed, "invoice already
  paid". With the payment hash as the payout's key, strut never sends one
  invoice twice. It needs a daemon that lost its ledger, the case §8.2
  already names for a keysend. The fix is the daemon's: already paid is
  not failed.

### A Lightning address (PR 3)

One more way to get the invoice; everything above holds.

- The route also takes `{ challenge, sig, address, msat }`, signed over
  `strut-payout:<challenge>:<address>:<msat>`.
- strut asks the address for an invoice (LUD-16, LUD-06) through
  `src/guarded-http.ts`, which refuses private and loopback addresses. The
  invoice must be for exactly `msat` and carry the hash of the metadata
  the address gave. Then the same path.
- The host page remembers the address in the browser, beside the session.
  Nothing is stored on the server.

## Abuse

What §8.2's table gains or changes:

| Case | What stops it |
| --- | --- |
| A page that wants the money | The page still gives only an amount. The host asks the worker, and signs what they typed |
| A stolen session token | It cannot sign a withdrawal |
| A script in the host page | It can ask the key to sign while the page is open. The minimum, one payout out, and the day's cap bound it |
| The same invoice twice | The payout's key is the payment hash; and Lightning pays an invoice once |
| An invoice held open | It stays pending, and the worker has one payout out: they lock only their own money |
| A payment that settles after staff dropped it | A person's drop gives the reserve back. As for an admin's withdrawal today, the page says a dropped payment that later settles was paid twice |
| A Lightning address whose server lies | The invoice must be for the amount asked and match the address's metadata |
| An address that points inside the box's network | The guarded fetch |
| Many free browser accounts | Nothing in the withdraw path. The type's hold, its budget, the check at hand-in, the day's caps and the per-address limits. openwork's type has no hold today |

## Built differently

- **No network check on the invoice.** The plan had "is for mainnet". The
  wallet refuses another network's invoice itself, and a regtest box pays
  regtest invoices.
- **`address` holds what the worker gave**: the invoice, or the Lightning
  address it came from. The plan said the invoice.
- **A stale payout is read from the pending list**, not from the row: an
  invoice's expiry is not on it.
- **The Lightning address's server is asked only after `task/me` says the
  worker may withdraw that amount**, so a session with no balance makes no
  request leave the server.
- **The sheet says the account is kept in this browser every time**, not
  once.
- **A read of a failed invoice sends it again** while the invoice lasts, as
  the daemon's read does: a payout fails for good when that fails too, or
  when the invoice has run out.
- **`strut/tasks`' own Withdraw skips its confirm dialog** for such a
  worker: the host's sheet is the confirmation.
- **A box that chose Sphinx alone before this reads as one that never
  chose.** That choice was kept as an absent record, which now means both.
  It must be set again to keep browsers out.
- **`withdrawals.ts`'s note on the mixer was corrected** from the sphinx
  source. Which mixer each box's LSP runs was not checked.

## Tests that prove it

- A browser key signs in, earns on a paid type, and withdraws to an
  invoice through the route: settled, pending and failed, with the fake
  wallet.
- The route refuses: no session, another actor's signature, a spent or
  expired challenge, a signature over another invoice, an invoice with no
  amount, expired, or already used.
- Two calls at once: one payout, the other `payout_out`.
- `failed` gives the reserve back once; pending never does.
- A session with a Sphinx address still keysends, and the route refuses
  it.
- The host page answers a page's `task/withdraw` with its sheet, and a
  page's frame cannot reach the route.
- A view that names no sign-in offers both methods; one that names its
  own keeps them.
- For the address: an invoice for another amount, or with another
  description hash, is refused; a private address is never fetched.

## PRs

1. **Sign-in.** The default offers `key`; a page says when its host can do
   no method. Small, alone.
2. **Withdraw to an invoice.** The route, `payouts.ts`, `withdrawals.ts`,
   `task/me`'s view, the host's sheet, `docs/tasks.md`, `docs/public.md`,
   `docs/payments.md`, `specs/API.md`.
3. **A Lightning address.**

Outside strut, named only and not done: the daemon's "already paid"
(stakwork/sphinx), and the Payouts list in stakwork/strut-workers, which
shows `address` and now may hold an invoice.

## Not in this plan

- **Keeping an account for good**: a passkey (`webauthn` is a named
  verifier, not built), or moving a browser account into a Sphinx account.
- **Automatic payouts** to a saved address.
- **LNURL-withdraw.** §8.2: whoever reads its link takes the money.
- **Support messages** to a browser worker: they have no Sphinx address.
- **A member working inside Stadeum.** Their session has no Sphinx
  address either and no browser key. Leo's and Evan's test pages on
  openwork were done this way, so that pay has no way out today.

## Ruled (2026-12-03)

Evan, on the five questions this plan was written with, each with its
default: "Yes, all stand."

1. **`key` is offered by default beside `sphinx`.** Every box whose public
   view names no sign-in gains browser sign-in on upgrade. An invite-only
   type still hands a stranger no work.
2. **A stale invoice payout waits for staff, with no automatic
   give-back.** §8.2's ruling 9 as it stands.
3. **The Lightning address is in this plan, as PR 3.**
4. **The minimum stays 1,000 sats.** An exchange may have a higher
   minimum of its own.
5. **No rule in strut ties a hold to browser sign-in.** The staff editor
   keeps the choice. Set a hold on openwork's type before sharing its
   link.
