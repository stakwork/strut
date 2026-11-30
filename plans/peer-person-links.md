# A person's own link to a peer

> **Status (2026-11-29): built on `feature/peer-person-links`, not merged.**
>
> - **Written against:** strut `main` @c4d5b0f8.
> - **The strut half of** stadeum `plans/peering.md` (stakwork/stadeum#131),
>   its §4 "Two kinds of link", §5 "What strut needs" items 1 and 2, and
>   its step 3. Stadeum's step 4 pushes a person's token with the call in
>   §2 below.
> - **Decided** holds only what Evan ruled. Everything this plan chose
>   itself is under **Open**, with its reason.

## Problem

A peer record (`src/peers.ts`) holds one token, the box's: everyone on
this strut reaches the peer with it, and on the peer everything runs as
whoever that token names. A person can't link their own account on the
other box and be themselves there, and `checkPeer` refuses a record with
no token, so nobody can link a box nobody linked for everyone.

## Decided

| # | Question | Ruled |
| --- | --- | --- |
| 1 | Kinds of link | **Both:** a box's link, which an admin sets up once for everyone (strut as it is), and a person's own (Evan, 2026-11-29, stadeum `plans/peering.md` Decided 3) |
| 2 | The rule that joins them | **When a run reaches another strut, it uses the person's own token if they have one, else the box's.** Both kinds of link to one box share one peer id |
| 3 | What strut needs | Stadeum's §5 items 1 and 2: a person's token on the record beside the box's, a record with no box token, and the lookup bound to a run's principal; with neither token the peer is not there for that person. Not item 3 (a token the allowing box ends at once) |

## 1. The record

A peer record is `{ id, baseUrl, token?, label?, description?, repos?,
ca?, servername? }`: `token`, the box's, may be missing. Beside it, each
person's token, kept in the same encrypted `peers.json`, one entry each
(`T_<hex(id)>_<hex(actor)>`, beside the record's `P_<hex(id)>`). No new
store, and no read-modify-write: setting one person's token never rewrites
the record or anyone else's.

Nothing reads a token back. `GET /peers` says `token: true` when the box
has one, and nothing about people.

## 2. The call Stadeum makes

Full scope only, as `PUT /peers/:id` (the gate keeps every non-POST off a
peer's credential, and a member's session, a visitor's and a host key off
these routes).

| Call | Does |
| --- | --- |
| `PUT /peers/:id { baseUrl, token?, label?, … }` | As today, but `token` may be left out: a record with no box token. Replaces the record and the box's token, and keeps the people's tokens |
| `PUT /peers/:id/people/:actor { token }` | Sets that person's token. 404 when no record is on file |
| `DELETE /peers/:id/people/:actor` | Removes it. 404 when there was none |
| `DELETE /peers/:id` | Removes the record and every person's token on it |

`:actor` is this strut's actor id for the person (what a run's principal
is), percent-encoded.

Stadeum's personal link, then:

1. Connect, for a box with no record here: `PUT /peers/:id { baseUrl, label }`,
   then `PUT /peers/:id/people/:actor { token }`. With a record on file
   (the box's link, or someone's own), the second call alone.
2. Renewal: `PUT /peers/:id/people/:actor { token }`.
3. Remove: `DELETE /peers/:id/people/:actor`, and `DELETE /peers/:id`
   when it was the last link of either kind.

The box's link removed while people keep theirs: `PUT /peers/:id {
baseUrl, label }`, with no token.

## 3. The lookup

`ctx.services.peers` gains `forPrincipal`, and `bindPrincipal`
(`src/runner.ts`) binds it with `secrets`, `llm` and `remote`. A bound
view's `fetch(id)` sends the person's own token if they have one, else the
box's; with neither the peer is `peer_unknown` for that person, and
`list()` leaves it out. Re-binding replaces the person, as `secrets` does.

The unbound capability is the box's alone: a run with no principal, and
every reach strut makes for nobody, uses the box's token, and a record
with no box token is not there.

The token is looked up on every request, so a person's token removed
while their run waits on a peer's tail takes effect at the next read: the
box's, or `peer_unknown:`, which ends the tail.

Every place that reaches a peer:

| Where | Whose token |
| --- | --- |
| A run's steps (`strut/run-workflow`, `strut/list-peers`, `home/sync`, anything on `ctx.services.peers`) | The run's principal's, by `bindPrincipal` |
| `strut/run-workflow`'s reattach after a restart | The same: the resumed run's principal comes off its `run.start` |
| A proposal's apply (a gated `strut/run-workflow`) | The proposer's, bound beside `secrets` (`src/proposals.ts`) |
| A follow-up's look | Its principal's, by `bindPrincipal` already |
| The builder chat and the MCP doors' tools (`list_peers`, `peer` on the workflow tools) | The chat's actor's (`builderDeps`) |
| `GET /peers/:id/…` and `POST /peers/:id/mcp` | The request's actor's (`resolveActor`). A plain peer key names its actor by header, so it reaches the peer as the person it names, as its launches here already run with that person's secrets |
| A peer's app channel (`POST /apps/:name/channel-ticket { peer }`, the relay) | The ticket's actor's |
| The package fence | The run's, as above, and `forPrincipal` taken off a package step's `peers`: re-bound, it could send another person's token |
| `GET /packages/search` over the peers' installs | The box's (Open, proposal 4) |
| Pinging the peers when this strut's catalog moved | The box's: nobody's work, so a record with no box token is skipped |

## 4. A run with no principal, and a nobody-run

- **No principal** (the key with no actor, an automation on a box that
  bills nobody, a workflow with no owner): the box's token. The run acts
  for nobody, and a person's own link is for work done as that person.
- **A nobody-run** (`runsAs`, `src/workspace.ts`: a package's schedule
  and other work no person launches): it runs as the workflow's owner, so
  it is that owner's run, with their own token if they have one, else the
  box's. The same rule as its secrets.

## Open

### Proposed, not ruled

| # | Proposal | Why |
| --- | --- | --- |
| 1 | **Each person's token is its own entry in `peers.json`,** not a map on the record | Setting one never rewrites the record or another person's, so two people linking at once can't lose one; `PUT /peers/:id` keeps replacing the record without touching them |
| 2 | **`PUT /peers/:id/people/:actor` needs the record first** (404), and `PUT /peers/:id` without `token` drops the box's | The record says where the peer is, the people's tokens who reaches it: one call each, nothing merged behind the caller's back. Stadeum's own links say which records exist. The other way, a person's call that makes the record when there is none, saves Stadeum one call on a first link but has to say what it does with a `baseUrl` that differs from the record's |
| 3 | **`GET /peers` says `token: true` and nothing about people, and a peer's credential sees only the records with a box token, unmarked** | Stadeum keeps who linked what in its own database, so strut needn't answer it. A shared peer key names its actor by header, so any per-person answer would let another strut ask who linked what; and before this change it saw only records with a box token, so that is what it still sees |
| 4 | **The package search over peers' installs stays the box's** | It lists what the box's peers installed, the same for everyone who searches; a person's own link is for the work done as them. A record with no box token is left out of it, not an error |
| 5 | **`DELETE /peers/:id` removes the people's tokens** | A token minted by one box must never reach another: an id reused for a different box would otherwise send the old people's tokens there |

### Questions

1. **A record pointed elsewhere.** `PUT /peers/:id` with a new `baseUrl`
   keeps the people's tokens, so a box that moved keeps working (stadeum
   §3.1, renewal follows a new strut address). An admin who reuses an id
   for another box sends those tokens there; stadeum §6.7 accepts that
   whoever runs a box can use any token in its strut. Drop them when the
   host changes instead?
2. **Removing a person here.** Stadeum's step 4 removes a member's links
   with them, one `DELETE` each. Should strut also drop a person's peer
   tokens when it drops their other things (`DELETE` of their actor
   secrets, an account's unlink)?

## Steps

1. **This plan and the change** (`feature/peer-person-links`): the record
   and the routes (§1, §2), the lookup and every place in §3's table, the
   tests over two real servers in `src/peers.test.ts`, and
   `docs/server.md`, `docs/security.md`, `specs/API.md`.
2. **Stadeum's step 4** uses §2's calls. After this is released.
