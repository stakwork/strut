# Work about a node: a chat or a job linked to any node

Status (2026-12-16): built, as ruled (below, "Rulings"). Strut's side (the
links, the steps, the reads, `opens`, Jamie's pill) is stakwork/strut#1349,
merged at 4668e2d1. The canvas's (section 6) is stakwork/strut-canvas#9,
merged at 5073df31. A box takes that canvas only on a strut with #1349: an
older strut refuses its `app.yaml` (`opens:`). Each card's links show in
Jamie once the canvas's first hourly pass on the box has copied them.

Written against strut `main` @016dcff9 and stakwork/strut-canvas `main`
@4d84f7c.

## The ask

A Jamie chat and its job card showed "Goal: <card>", and a tap opened that
card on the Infinite Canvas. Is that generic? It is not:

- **The canvas keeps the links on its own cards**, as JSON text: `jobs`,
  `chats` and `unlinked_work` on its Initiative, Milestone and Feature
  nodes. Four things write them: a person's link picker on a card, "Start
  new chat" in that picker, Implement on a Feature (`job-started`), and the
  hourly `upkeep` pass, whose model reads the package's `Canvas Upkeep`
  page.
- **Jamie reads them with canvas code** (strut#1328,
  `src/apps/jamie/src/lib/goals.ts`): the canvas app's name, its three node
  types, its two fields, its status words and its link. Each time a saved
  chat or a job card is on screen it reads every Feature, Milestone and
  Initiative on the server (three `graph/find` calls, up to 500 each) to
  find the few that list that chat or job.
- **Strut has half of it.** A chat's record keeps `about`, one node's
  ref_id, set only when a package starts the chat (`conversation/start`,
  plans/package-seams.md §7), and `conversation/list { about }` finds the
  chats about a node. A job has nothing.
- **The canvas routes around the fence.** A page may not list its viewer's
  chats, so the canvas reads `StrutChat` nodes from the graph instead
  (`linkable.ts`, `work.ts`, `threads.ts`, `upkeep-scope.ts`), and
  `linkable.ts` and `upkeep-scope.ts` filter none by person.

So no other package can link its work to its nodes and have Jamie show it.

## What people see

The canvas is the example. A CRM's Customer or a legal Matter works the
same way.

1. **A person links work to a card.** On a card, they pick one of their
   chats or a job. In Jamie, that chat, and that job's card, show
   "Feature: Passkey login". A tap opens the card in the app that shows it.
2. **A person removes a link.** It is gone from the card and from Jamie,
   and no automatic pass puts it back.
3. **A package starts a job for a node** (Implement on a Feature). The job
   is linked to the node from the start.
4. **A package's automatic pass links a job it judges is for a node.** The
   card shows the reason. The person can remove it (story 2).
5. **A package starts a chat about a node.** It is linked the same way.
6. **The card lists its work:** the person's own chats about it, and every
   job about it.
7. **A node no app shows opens in Knowledge.**

A chat shows the links of the jobs it started too, as Jamie's pill does
today.

## The design

### 1. A link is kept on the chat or the job

The conversation record's `about` becomes a list, and the job record gets
the same field:

```ts
about?: Array<{
  node: string;      // the node's ref_id
  by: string;        // the person, or the workflow that linked it ("stadeum/canvas/upkeep")
  why?: string;      // shown beside the link
  at: string;
  removed?: { by: string; at: string };
}>;
```

- **The link lives on the record, so a chat's link is as private as the
  chat.** Reading a chat or a job reads its links, with no graph scan.
- **A removed link stays, marked `removed`.** Readers leave it out. An
  automatic pass can see that a person said no (story 2).
- **A record kept with `about: "<ref>"`** (a chat `conversation/start`
  made) reads as one link.

### 2. Two steps, and `job/start { about }`

`about/link { node, chat? | job?, why? }` and `about/unlink { node, chat? |
job? }`, both `effect: "write"`, granted like any step.

- **Who:** a page's own call is its viewer's link; any other run's is its
  workflow's (`auto`), as a scheduled pass is.
- **A chat:** a person's, one they may read; a workflow's run, any chat
  (ruling 1). **A job:** any job here, as `job/list` lists every job.
- **Linking what a person removed:** a person may (they changed their
  mind). A workflow run may not, and the step answers why (story 2).
- **Linking a link that exists** changes nothing.
- **`job/start` takes `about`**, as `conversation/start` already does
  (story 3).

### 3. Reading links, both ways

- **From a chat or a job:** `conversation/get` and `job/get` answer the
  live links, each with the node's `name`, `type`, its `status` when it has
  one, and `open` (section 4). The nodes are read in one batched graph read.
- **From a node:** `conversation/list { about }` (built, the viewer's
  chats) and `job/list { about }` (new). The job lookup reads an index
  beside the job records, as `.used` is (`jobs/.about/`), so it reads only
  that node's jobs, never every record.

### 4. Which app opens a node

An app says which node types it shows, in `app.yaml`:

```yaml
opens: [Initiative, Milestone, Feature]
```

The app is then opened on one with `input: node=<ref_id>`. That is
Knowledge's word, and the canvas already reads `node`. Strut takes `opens`
from the live versions of the apps here (when two open one type, the first
by name: no install time is at hand to pick the last installed). With no app for the type, `open`
is Knowledge (`?app=strut/knowledge&input=node=<ref_id>`, the link Jamie
already makes in `lib/jobs.ts`).

### 5. Jamie

The pill shows any linked node, from the chat's and the job's links:
"<type>: <name>", with its status when it has one, and a tap opens `open`.
`goals.ts` and `useLinkedGoals` go, and with them every graph read on load
and every canvas name in strut.

### 6. The canvas (stakwork/strut-canvas)

As built (strut-canvas#9):

- **The link picker** lists the viewer's chats with `conversation/list`,
  and links through a granted step of the package's own,
  `stadeum/canvas/link { card, kind, id, unlink? }`, over `about/link` /
  `about/unlink`, so the link is the viewer's. A page cannot call
  `about/link` with a job itself (a page's `job` is moved into its app's
  namespace), and a link made in the `ops` workflow would be the
  workflow's. `op`'s `link_work` / `unlink_work` went.
- **Implement** passes `about: <feature>` to `job/start`, and
  `job-started` went.
- **`upkeep`'s link pass** calls `about/link` with the judge's `why`, as
  the pass. A link a person removed is refused by strut and skipped.
- **`links-copy`**, the pass's new first step, copies each card's `jobs`
  and `chats` into links and its `unlinked_work` into removals, then drops
  the fields (ruling 3). The copied links are the pass's own, including
  ones a person had made.
- **The card's Work tab** reads `conversation/list { about }` and
  `job/list { about }`.
- **Only `upkeep` still reads `StrutChat` nodes**, for every chat's title
  (ruling 1). The picker and the threads no longer do.
- **`app.yaml`** says `opens: [Initiative, Milestone, Feature]`.
- **The `jobs`, `chats` and `unlinked_work` fields** left the package's
  node types. A deployed graph keeps them declared (an update only adds
  attributes) after the copy has dropped the values.
- **A chat started in the canvas's own docked Jamie** is no longer linked
  to the focused card: it lives in the app's space, with no record to link
  (question 4).

## Tests

- **Conversations:** link, unlink, a removed link kept and left out of
  reads, `list { about }` over a list, a record with `about: "<ref>"` read
  as one link.
- **Jobs:** `job/start { about }`; `job/list { about }` reads only the
  index (`count-reads`); a workflow run refused a link a person removed.
- **Reads:** `conversation/get` and `job/get` answer resolved links; a
  node of a type no app opens gets Knowledge's link; a deleted node is left
  out.
- **`app.yaml`:** `opens` parses and is read from the active version.
- **Jamie:** the pill is drawn from the chat's links, with no `graph/find`
  on load; the build and boot-seed tests as today.

No graph schema entry: the links live in the records, not the graph.

## Rulings (2026-12-16)

1. **An automatic pass links jobs AND chats**, as `upkeep` does today: it
   keeps reading every person's chat titles (`StrutChat`), and `about/link`
   lets a workflow's run link any chat.
2. **A page granted `conversation/list` lists its viewer's own chats**
   (rows, never turns; never `everyone`).
3. **The canvas copies its existing links once**, then drops the fields
   (package work). `unlinked_work` becomes removals, so the pass keeps
   leaving them out.
4. **"Start new chat" opens Jamie** on a new chat about the card
   (`?app=strut/jamie&input=about%3D<ref_id>`); its first message carries
   the node (`run/launch { about }`), and strut links the chat as it
   writes it: the chat is not on file when the launch returns, so a
   separate `about/link` would find nothing.
5. Two apps that open one type: the first by name (above).

## Open questions as first written, each with a default

1. **Does an automatic pass link people's chats?** Today `upkeep` reads
   every person's chats from the graph and links them. Default: a pass
   links jobs only. A chat shows its jobs' links, and a person links a chat
   with no job themself. Then no pass reads a person's chats.
2. **How does a page's link picker find the viewer's chats?** A page may
   not list them today. Default: a page granted `conversation/list` lists
   its own viewer's chats (titles and ids, never turns), as strut's own
   page does.
3. **The links already on canvas cards on deployed boxes.** Default: the
   canvas copies them into links once, then drops the fields. That is the
   package's work; strut does nothing.
4. **"Start new chat" on a card.** A chat a page starts is kept in the
   app's space, not as a Jamie chat (`appSessionId`,
   `src/session-store.ts`; `outsideConversations`, `src/conversations.ts`),
   so it has no record to link. Default: the button opens Jamie on a new
   chat about the card (`?app=strut/jamie&input=about=<ref>`), and Jamie
   links the chat at its first message. Making a page's chats Jamie chats
   is a plan of its own.
5. **Two apps open one type.** Default: the one installed last.

## Not in this plan

- **A page's chats as Jamie chats** (question 4).
- **Links as graph edges** (a `StrutChat` or `StrutJob` `-ABOUT->` the
  node), for queries and the dream. The projector could draw them from the
  records later.
- **Knowledge listing the chats and jobs about a node.** Section 3's
  lookups allow it; it is not built here.
- **Unlinking a removed card's work.** A removed card keeps its links, so
  Jamie can still show it. A removal can be undone, and a workflow's run
  may not re-link what it unlinked, so Restore would lose the links; and a
  workflow finds only its own viewer's chats about a card.
- **`StrutChat` nodes and `graph/find`.** The canvas's reads suggest any
  page granted `graph/find` can read every person's chat titles. To check
  apart from this plan.
