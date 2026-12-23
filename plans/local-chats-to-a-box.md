# Local chats, on a box: what a person's own Jamie teaches the box they share

Status (2026-12-23): a plan, nothing built. It came out of one exploration
that day (code read: strut `main` at `6e5e72e1`, the branch of
stakwork/strut#1456, and `main` of peel, jamie and stadeum) and the
owner's answers to it, marked in "Decided". The rest is proposed, each
open question with a default. Everything about today's code is from
reading it: no test was run and no live box was looked at.

Companions: `plans/organization-memory.md` (what a box does with what
arrives), `plans/people-and-hosts.md` (how one person is known on two
machines), `plans/jamie-app.md` (the screens), `docs/moving.md` (home sync,
whose shape this borrows).

## The ask

The owner:

- *"i do most of my work locally with Jamie connected to Claude Code -
  clearly, organizational stuff is not being remembered from those one!
  (except the PRs itself). My actual chat msgs with Jamie are super
  valuable for guiding concepts about how jamie should design software...
  so we need a way to register a stadeum box to upload convos / jobs to
  from local Peel Jamie?"*
- *"What could be a UX for that (possibly turning if off for certain
  convos?)"* and *"a little toggle on each chat header (only if Jamie is
  local mode in Peel?)"*
- On more than one linked box: *"single default box is enough"*.
- From the memory plan, and it holds here: *"If messages should be
  private, then you just dont send them to the graph!"*

## The picture

A box's memory learns only from what is kept on that box
(`plans/organization-memory.md`). A person who works on their own machine
leaves nothing there but pull requests. This plan sends the rest.

- **One choice, once.** A person who has linked a box in Peel picks it in
  `Send chats to`. Nothing is sent before that. From then on, each new
  chat with their own Jamie is copied to that box a few minutes after
  each turn.
- **One tap keeps a chat home.** Where the chat goes is shown on the chat
  and can be changed there, before the first message or at any time.
- **One tap takes it back.** Switched off part-way, it asks once and then
  removes the box's copy. A chat is on the box whole or not at all.
- **The box learns overnight.** The copy sits on the box under the
  person's own name, read-only. The box's dream reads it like any chat
  held there, and what it concludes lands in the box's pages, which every
  turn on the box is handed.

The box only receives. Nothing here writes back to the person's machine.

## What is there today

| | Today |
| --- | --- |
| A local chat | A file per chat (`ConversationRecord`, `src/conversations.ts`): its title, whose it is, one line per turn, its jobs. The words are read back from each turn's run, in one place (`readTurn`) |
| A turn done by Claude Code | The same `orchestrator` run. The person's message, the agent's replies and each tool call are in the run's events (`src/steps/lib/acp/prompt.ts`). Checked on one Mac: of 55 such turns sampled, all 55 held the person's words and 53 a reply |
| Linking a box | Peel does it. Each linked box becomes a peer of the local strut, with the person's own token for that box, renewed daily (`syncPeers`, peel `Sources/PeelAgent/Peers.swift`). So the box knows who is calling. A peer record has no date, and `GET /peers` also lists the `home` peer, peers held by a plain key and older boxes. The Jamie desktop app cannot link a box |
| Asking a box from a local chat | `@<box>` sends one message and opens a chat on the box under `<the person on the box>/<the local chat's id>` (peel `docs/box-agent-peer.md`) |
| What else travels to a box | Not chats, not jobs. Home sync sends dictation changes up and pulls memory down; its box side (`STRUT_HOME_SYNC=box`) hands the whole memory to any person token and works only on a LadybugDB box. The events sink sends timings, costs and error messages, never a chat's words |
| A chat nobody may continue | A host's chat, refused by its `host/<name>/` prefix (`src/session-store.ts`). A chat under a person's own id is theirs to continue |
| Deleting a chat | Nothing deletes a conversation today |
| The box's dream | Reads the chats kept on the box, from their files (`dream/turns`, through `conversations.get()`). It stops at a turn that is still running, and a box's first dream marks turns older than 14 days as read without reading them. #1456 adds jobs, deliverables and decisions. It ships switched off, and Stadeum's shipped config does not switch it on |

## Proposal

### 1. What is sent

| Sent | Never sent |
| --- | --- |
| The person's messages | Tool calls and their output |
| Jamie's replies | Files and attachments (their names only) |
| Each job the chat started: its title, its result, its pull requests' links and state | A chat that is not under the person's own id: one with Peel's own agent, which reads their private messages, or a host's |
| The chat's title and dates | Anything from a chat set to stay home |

A chat goes to one box. It is sent whole each time and replaces the copy
there, so the two never drift apart and nothing has to be merged. Every
turn is sent as ended, with its number kept, so the box's dream does not
stop at one that was still running when it left.

Only a one-person strut sends. The pass has no person of its own: it
calls the box with the token in the peer record, which is that one
person's.

### 2. When

A small pass on the local strut, in the shape of home sync's: it looks for
chats that changed since it last sent them (`conversations.changed(since)`,
with a mark per chat as the dream keeps its own), and sends each one **ten
minutes after its last turn ended**. The ten minutes are the time to
switch a chat off before anything leaves. A job that changes after its
chat went quiet (its pull request merges) sends the chat again.

Offline, it sends when the box can be reached again. A send that fails is
tried again on the next pass. Nothing is kept in a run.

### 3. What the box keeps

- **Whose it is.** The call arrives with the person's own token. The copy
  is kept under that token's person and each turn's author is set to them,
  whatever the sender wrote. A person can send, replace and remove only
  their own.
- **Its own id.** A copy's id is `<person>/local/<the local chat's id>`,
  and the record is marked as a copy. The new routes touch only records
  with that mark, so a copy never lands on the chat that `@<box>` opened
  from the same local chat.
- **Read-only.** A new check on the record refuses a turn in a copy. It
  cannot be continued or forked on the box: the agent's own session is
  not there. It cannot be shared either.
- **Its words are stored with it.** The runs behind the turns are not on
  the box, so the copy holds the words itself and `readTurn` answers from
  them. `dream/turns` then needs no change. A copy is drawn without job
  cards or files, and only web links in it are kept.
- **Dated by when it arrived, separately.** The dream finds changed chats
  by date, so a copy carries an arrival date that only `changed()` and
  its day log read. The chat's own dates are kept, so earlier chats do
  not arrive as a pile of unread chats from today.
- **Who can read it.** The person, and the box's admins, as with every
  chat on a box. Other members never read the chat. They get what the
  dream concluded from it.

### 4. Keeping a chat home, and taking one back

- Each chat records its box at its first turn. A chat set to stay home is
  never sent, and neither are its jobs.
- Switching a sent chat off removes the box's copy: the record, its row
  in each viewer's list, and its jobs' records. A job that another sent
  chat also continued stays. The pass does the removal, and the chat says
  so until it is done.
- Switching a chat on sends all of it.
- Changing a chat's box removes it from the old one and sends it to the
  new one.
- The person can also remove a copy on the box itself, from the box's
  Jamie.
- What the dream already wrote from a chat stays: a lesson on a page is
  the box's, and is changed like any page.

### 5. The screens

All of it is in Jamie, so Peel and the desktop app get the same thing.
The labels below are the whole text.

A box counts here when it is linked with a person token and says it takes
chats. Other peers are never offered.

**On a new chat.** The choice sits beside the model picker and goes with
the first message. A new chat's header is not drawn and takes no taps.

**On a started chat: a pill in the header.** It sits where the share menu
does, a place that is empty on a one-person strut (`Thread.tsx`). It shows
only for a chat on the machine's own strut. A chat with a box's Jamie
already lives on that box.

| Boxes | The pill | A tap |
| --- | --- | --- |
| None, or none chosen | Not shown | |
| One | The box's name, or a lock and `Only this Mac` | Switches between the two |
| Several | The chat's box, or the lock | Opens a menu: each box, then `Only this Mac` |

Switching off a chat that was already sent asks `Remove this chat from
<box>?` with `Remove` and `Cancel`. While a send or a removal is pending
the pill reads `Waiting for <box>` or `Removing from <box>`.

**The default.** A small panel from the chat list's header (Jamie has no
settings screen): `Send chats to`, with each box and then `Only this Mac`.
Under it: `Admins there can read them.` It starts at `Only this Mac`, and
nothing is sent until the person picks a box. Linking a box does not
choose it: a person who linked one before this existed sends nothing
until they do.

**Earlier chats.** In the same panel: `Earlier chats (27)` and `Send`. A
chat with no box recorded is an earlier chat, and goes only when the
person presses it. On a box whose dream has never run, the first dream
skips what is older than 14 days, so it should run once before `Send`.

**The chat list.** Only the exception is marked: a lock on a chat that
stays home.

### 6. A secret pasted into a chat

Before a chat is sent, every value kept in the machine's own Secrets is
blanked in it, the shared ones and the person's own
(`maskSecretValues`, `src/shell.ts`). It blanks the exact values it is
given and skips ones shorter than six characters. That catches a secret
strut knows and no other. The ten minutes, and `Remove`, are what a
person has for the rest. The plan does not promise more than that.

### 7. Jobs

A job the chat started goes with it as a record on the box (`StrutJob`,
`StrutArtifact`, as the projector writes them), linked to the person, so
another person's turn can find "the export work" though it ran on
someone's own machine.

- The record says the job lives elsewhere, since `job/get` on the box
  cannot open it, and it is kept apart from the box's own jobs, which
  share the key (`job_id`).
- It carries its pull requests' state from the sender, since the box's
  own pass reads only jobs on its disk.
- A job continued from two sent chats stays until both are gone.

This item waits for #1456, where jobs become things the memory reads.

### 8. Proof

Each item has its own tests. The end-to-end check is two struts on one
machine, one as the person's and one as the box, linked as peers with a
person token:

- nothing is sent until a box is picked;
- a chat is sent ten minutes after its turn, and not before;
- a second turn replaces the copy, and the chat `@<box>` opened from the
  same local chat is untouched;
- a chat set to stay home never arrives, and one switched off is gone
  from the box, from every list, with its jobs;
- a copy takes no turn and cannot be shared;
- a stored secret's value is blank in the copy;
- another person's token can neither read, replace nor remove it;
- the box's dream reads the copy and writes a page from it.

## Decided

| # | Question | Answer | Status |
| --- | --- | --- | --- |
| 1 | What is private | What is not sent. The box's dream has no privacy rule of its own | owner, 2026-12-22 |
| 2 | Sessions held directly in Claude Code, outside Jamie | Not in this plan | owner, 2026-12-23 |
| 3 | A new chat, once a box is chosen | Sent unless switched off | owner, 2026-12-23 |
| 4 | Switching a chat off | Also removes the box's copy | owner, 2026-12-23 |
| 5 | Chats from before | Only when the person presses `Send` | owner, 2026-12-23 |
| 6 | More than one linked box | One default. A chat can be given another box by hand | owner, 2026-12-23 |
| 7 | What comes next | The person's own Jamie reads the box's memory, read-only | owner, 2026-12-23 |
| 8 | Where the switch is | On the chat, only for a chat on the machine's own strut | owner asked for it, 2026-12-23 |
| 9 | Choosing the box | The person picks it once. Linking a box does not choose it | proposed |
| 10 | What is sent | Words and job records, never tool output or files | proposed |
| 11 | When | Ten minutes after a turn ends | proposed |
| 12 | The copy on the box | Read-only, under the person's name, with its own id, replaced whole | proposed |

## Open questions, each with a default

1. **Should linking a box choose it?** Default: no. A person with a box
   already linked would otherwise start sending at the next Peel update
   without having chosen to, and strut cannot tell which box was linked
   first. The cost is one tap, once.
2. **Where `Send chats to` lives.** Default: in Jamie, in a panel from
   the chat list's header, so Peel needs no new screen for it. The
   alternative is Peel's screen of linked boxes.
3. **Blanking keys by their shape** (a string that looks like a
   provider's key). Default: no. Strut has nothing that does it today,
   and a filter that hides secrets is the thing that failed before.
4. **Unlinking a box.** Default: the copies stay there, and Peel's own
   dialog for forgetting a box says so first. Removing them needs the
   link, or the person removes them on the box.
5. **The label on a machine that is not a Mac.** Default: `Only this
   computer`.
6. **How long ten minutes should be.** Default: ten, one setting.
7. **Opening the box's copy from the local chat.** Default: not in the
   first version. A plain link lands on the box's sign-in.

## Work items, in order

Each is its own pull request to `main`, with its tests.

1. The box receives, replaces and removes a person's chat: the entries
   in the gate for a person token (`CONVERSATION_POSTS`,
   `src/createStrut.ts`), the copy's id and mark, its stored words, the
   read-only check, the arrival date, removal from the lists, and how a
   copy is drawn. Chats are files on every backend, so no schema entry.
   `specs/API.md`, `docs/jobs.md`, `docs/security.md`.
2. The local side: the box a chat records at its first turn and the
   default, the pass, its marks and retries, blanking stored secrets.
   `docs/moving.md`.
3. Jamie's screens: the choice on a new chat, the pill and its menu, the
   `Send chats to` panel, `Earlier chats`, the lock in the list, the
   pending states; the new grants in `src/apps/jamie/app.yaml`.
   `docs/apps.md`.
4. Jobs as records on the box, after #1456: the attribute that says a
   job lives elsewhere in `src/graph/strut-schemas.ts`, a case in
   `src/test-util/workspace-conformance.ts`, `npm run test:graph`.
   `docs/graph.md`.
5. §8's two-strut check, over items 1 to 3.

Outside this repository:

- **peel:** ship the strut that has items 1 to 3, and say in the dialog
  for forgetting a box that its copies stay.
- **stadeum:** switch on the `Organization` memory and the dream on the
  boxes that should learn. Without it, items 1 to 3 teach a box nothing.
- **jamie:** link a box from the desktop app. Until then this works from
  Peel only.

## Not in this plan

- **Sessions held directly in Claude Code.** No strut sees them. On the
  machine that was checked, the newest guidance was there and not in
  Jamie's chats, so this is the larger gap. Owner: not for now.
- **The person's own Jamie reading the box's memory.** Lessons land on the
  box and nothing hands them back to the machine they came from. It is
  the next piece.
- **A strut with more than one person sending.** The pass uses the one
  token a one-person strut holds.
- **A default box per workspace.** Owner: one default is enough.
- **Sending tool output, files or whole run logs.**
- **Hiding single messages.** A chat is on the box whole or not at all.
- **Checking a lesson against the run it came from.** The box does not
  hold the run, so what was said cannot count as evidence for or against
  a page's claim.
- **Two-way sync** of chats.
