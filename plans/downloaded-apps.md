# Apps you download from your Stadeum

> **Status (2026-12-24): items 1 and 2, large files and shared data, are
> built. The rest is proposed.** Shared data has no effect until an
> application starts strut with `STRUT_SHARED_DATA=home` (item 4, Peel).
>
> - **Written against:** strut `main` @4f6c0781, Peel `main` @37930029,
>   stadeum `main` @1b2e2fe. Read from the code, and the things below were run
>   ("What was run", below).
> - **Builds on:** [private-registry.md](private-registry.md) (a Stadeum
>   keeps packages, a linked strut follows them),
>   [peer-work-pages.md](peer-work-pages.md) (a page's calls sent on to a
>   linked server), [peer-person-links.md](peer-person-links.md) (a
>   person's own link), and Peel's `docs/add-app.md`.
> - **Decided** holds only what Evan ruled. Everything this plan chose
>   itself is under **Open**, with its reason.

## The stories

1. **A video app the whole team uses.** Each person downloads it from the
   team's Stadeum and runs it on their own Mac, because the screen
   recordings are made there and their own Claude Code does the work. The
   scripts, films and recordings are on the Stadeum, so everyone sees the
   same ones.
2. **An app for two people.** One person made it and shares it with two
   others, not with everyone on the Stadeum. Each runs it on their own Mac
   and keeps their own data there.
3. **An ordinary team app.** It runs on the Stadeum, its data is there, and
   everyone uses it. Nothing about it changes.

All three are the same thing, a package kept on a Stadeum. Three answers
differ:

| | Runs on | Its data is on | Who gets it |
| --- | --- | --- | --- |
| The video app | Your Mac | The Stadeum | Everyone |
| The app for two | Your Mac | Your Mac | Two people |
| A team app | The Stadeum | The Stadeum | Everyone |

## What works today

- A package on a Stadeum can be followed from a Mac: ask Jamie, say yes
  once, and later releases install by themselves (`package/follow`).
- The app then runs on the Mac, with the coding agents installed there.
- A change goes back with **Commit…**, and everyone gets it.
- Sending someone a `.zip` works too, with no Stadeum between.

## What is missing

1. **Shared data.** A downloaded app saves on the Mac it runs on. Two
   people who download the video app have two separate sets of films.
2. **A list to download from.** Peel's **Add app…** takes a file only.
3. **Who gets it.** Everyone linked to a Stadeum can list and download
   every package it keeps.
4. **Saving a file.** An app opened in Peel can take a file in and can't
   give one back, so a finished video has no way out.

## Decided

| # | Question | Ruled (Evan) |
| --- | --- | --- |
| 1 | One app or one per film | One app that makes all of them |
| 2 | Where the video app runs | On each person's own Mac, with their own Claude Code, downloaded from the Stadeum, its data on the Stadeum |
| 3 | An app for some people | It is downloaded from the Stadeum too, by the chosen people only. It is not urgent: a zip works |
| 4 | From earlier plans | An app never says where it runs: the application that hosts strut chooses. The admin sets things up once and a member nothing. The first install is a yes, later releases install by themselves |

## 1. Shared data

**Built** (`src/apps/shared-data.ts`), but for live updates.

### What it looks like

One line in the app's `app.yaml`:

```yaml
data:
  shared: true
```

It means: this app has one set of data, the same for everyone who has the
app. It does not say where the app runs, so Decided 4 holds. An app without
the line behaves as it does today.

Where the one set is kept follows from where the app came from:

| The app is | Its shared data is |
| --- | --- |
| On the Stadeum | There, as today |
| On a Mac, downloaded from a Stadeum | On that Stadeum |
| On a Mac, and made there or added from a zip or the store | On the Mac: there is nowhere else |

### What goes to the Stadeum, and what stays

| Goes | Stays on the Mac |
| --- | --- |
| The app's tables: `sqlite/query`, `sqlite/exec`, `sqlite/batch` | Runs, and the files a run makes (`run/*`) |
| The app's files: `job/upload`, `job/delete-upload`, `job/list`, `job/get`, `job/read`, and the new `job/file` below | Models, secrets and the person's own Claude Code |
| Live updates between open pages (`useChannel`) | What one person's page remembers (`app/state`) |

So Claude Code works in a folder on the Mac, the page follows it live, and
a film becomes everyone's when the app saves it.

### How

**The call is made on the Stadeum's copy of the same app.** Each step above
begins with one check: is this app's data kept elsewhere? If so it makes
the same call there, as this person, and returns the answer.

- **The check is in the steps, not at the page's door.** A page is one of
  three callers. A run the app started and an agent that names the app
  (`sqlite/query { app }`) save data too, and all three reach the same step.
- **The home is already known.** strut records which linked server a
  followed package comes from (`subscriptions.team(pkg).peer`).
- **The sending is already written.** `peerPages.relay`
  (`src/apps/peer-pages.ts`) makes a page's call on a linked server, with
  that server's identity for the app, and sends an uploaded file on in
  parts. It moves out to a module both use. The one difference: it goes
  with the person's own link where the strut holds one, else the strut's
  own, which on a person's Mac is theirs (Peel puts it there).
- **A run's own job stays on the Mac.** Its folder is there, so a step that
  reads the job it runs in reads it there. A page follows it with `run/*`,
  which carries a binary file of up to about 3.7 MB. A larger one is saved
  to a shared job first.
- **A step that opens the tables' file itself is refused** in an app whose
  data is elsewhere (`ctx.services.appDb`, which a package's own steps may
  use). It would save on the Mac with nobody noticing. It uses `sqlite/*`
  instead.
- **The Stadeum still decides what is allowed.** The call is held to the
  grants of the version the Stadeum runs, and `:actor` in a statement is
  the person's name there. A downloaded page can do what the same page
  opened on the Stadeum can do, and no more.

**The application turns this on.** A strut keeps shared data itself unless
it was started with `STRUT_SHARED_DATA=home`. Peel sets it for the strut on
the person's Mac. A Stadeum that follows an app from another Stadeum
doesn't, so each team keeps its own data.

**The Stadeum has the app installed**, not only its package: that is where
the tables are. Its first install there is an admin's yes, as now. Until
then the app says "Ask an admin to add this app to *(the Stadeum)*".

**A new table arrives with the release.** The Stadeum updates itself when a
change is sent to it, then each Mac does. Migrations only add, so an older
page keeps working on newer tables. A strut from before this refuses the
new line in `app.yaml`, so the Stadeum is updated before such an app goes
on it.

### Large files

**Built.** Before it, a page could send a file of up to 200 MB and couldn't
read one back:

- `job/read` refuses a video, whatever its size.
- One call answers with 5 MB of text at most, so a run's binary file loads
  up to about 3.7 MB.

The step `job/file { job, path, at }` answers one part of any file of the
app's: `{ data, size, mediaType, version }`, 3 MB at a time. `version`
changes when the file is written again, so a page never joins two files.
Only a page may call it: a part is megabytes of base64, nothing for a
model. The kit's
`useJobFileUrl(job, path)` puts the parts together and gives the page a
`blob:` address for its `<video>`, with progress. A page may already show
such an address, so its rules don't change. An app grants `job/file` like
any other step.

This is useful without the rest: an ordinary app on a Stadeum has the same
limit.

A page has the whole file before it plays, and reads it again the next time
it opens. A copy kept on the Mac can come later if that is slow in use.

### Live updates

`POST /apps/:name/channel-ticket` can already open a linked server's
channel when its caller names the server and version. For an app whose data
is on a Stadeum, strut fills those in itself. Until this is built, the page
reads again every few seconds (`useSql`'s `refetchInterval`).

### When something is wrong

| | The person sees |
| --- | --- |
| No connection to the Stadeum | "Can't reach *(the Stadeum)*". Nothing is saved on the Mac in its place, so there are never two versions to join |
| The Mac is no longer linked | "Link *(the Stadeum)* again to see this app's data" |

## 2. A list to download from

**Add app…** on the Mac shows the packages on the person's linked Stadeums,
each with its name, one line about it and which Stadeum it is on, and
**Open a file…** for a zip.

Picking one opens the panel a zip opens today, with **From** *(the
Stadeum)* in place of the file's own word on who made it. **Add** installs
it and later releases install by themselves.

This is in Peel alone. strut has the calls:

| For | Call |
| --- | --- |
| The list | `GET /packages/search?q=`: with no words, everything each linked Stadeum keeps, under `peers` |
| The panel | The Stadeum's `GET /packages/:publisher/:name/archive?digest=&format=zip`, read with the person's link and handed to the preview a zip gets (`POST /packages/import`) |
| **Add** | `PUT /packages/subscriptions/:id { peer, package, channel: "main" }` on Peel's own strut |
| **Remove** | `DELETE /packages/subscriptions/:id?uninstall=1` |

Two things for Peel to take care of:

- **An app on both.** The video app is installed on the Stadeum, for its
  data, and on the Mac. The Apps page shows the Mac's one alone.
- **An app that needs other packages.** Peel refuses such a zip, because
  the panel couldn't say what the others can use. The same rule holds here
  until the panel shows them too.

## 3. Who gets it

On Stadeum's Publishing page, each package has **Who can get it**:
**Everyone** (as now) or **Chosen people**, picked from the Stadeum's
members.

**The list each person reads is already their own request**, made with their
own link. So the Stadeum answers a person with the list of what they may
get, and refuses the download of anything else.

- **Kept** beside the publisher's other settings: a package's name and the
  people who get it. No entry means everyone. It can be set before the
  first release, so a package is never open for a moment first.
- **`GET /packages/catalog`** answers a person's link with the packages
  they may get. The answer is signed with the same key and carries the same
  number (`seq`) as the full list, the way the public list is cut from the
  full one today (`projectPublic`).
- **Changing who gets a package signs a new list with a new number.** A
  Mac refuses a list that differs from the last one under the same number
  (`catalog_conflict`), so this can't be left out. The reverse holds too:
  one person's list is the same bytes each time it is made, since the
  signature is Ed25519.
- **`GET /packages/:publisher/:name/archive`** refuses a package the person
  may not get, and so does `?digest=` on the list. The other reads
  that would name one follow (`/packages/releases`, `…/items`), and a push
  to that name by someone who may not get it is refused.
- **Who sees everything:** an admin. **Who sees only the packages open to
  everyone:** another Stadeum's link and a subscriber's read token, since
  neither is a person here.

**A person taken off the list** loses the app at their Mac's next check,
which is what happens today to any package that leaves a list. A Stadeum
that can't be reached removes nothing. Nobody can take back what was
already downloaded.

**What this does not cover.** An app *running* on the Stadeum is open to
every member there. The app for two people is kept on the Stadeum and not
installed there, so it doesn't show.

## 4. Saving a file

When an app in Peel for Mac saves a file, Peel asks where to put it, with
the app's name for it filled in. The app is never told where it went.

This is in Peel alone. strut's frame already allows downloads
(`allow-downloads`), and in a browser an app can save. Peel refuses twice:
both of its app pages pass `downloads: false`, and its shared rule takes a
download from strut's own page only, never from the app's frame inside it.

That second rule is there because an app's page may be a model's work. A
save window keeps its purpose: nothing is written until the person picks a
place, and one window shows at a time. The Peel code that receives a
download and marks the file as downloaded exists (`WebPane`), as does the
save window (`FilePanels.saveLocation`).

It applies to an app on the Mac and to a Stadeum's app opened in Peel.

## What was run

| Checked | Result |
| --- | --- |
| Two struts over HTTP, one as the Stadeum and one as the Mac. The app is released on the first and followed from the second. Its page on the Mac saves a row and a 12 MB file on the Stadeum, through two steps the app carried itself, and reads the file back in parts | The same bytes came back. A second person's page on the Stadeum saw both. The Mac kept nothing |
| A film's own code in a sandboxed frame inside the app's page, encoding 120 frames of 1080×1920 video | Works in Chrome and WebKit, with no network and no reach into the app. So a new film is data, not a new version of the app |
| A 30 MB file saved from a page sandboxed as strut's is, in a Mac web view that allows it | Saved, with the right bytes |
| Item 2: three struts over HTTP (`src/apps/shared-data.test.ts`). One keeps an app, one follows it with the setting, one without | Rows and files saved by a page, a run or an agent on the second are on the first alone. The third keeps its own. With the first stopped, a save fails and nothing is kept in its place |
| Items 1 and 2 together: the 188 MB recording below, uploaded and played by the page on the second strut, kept on the first, all on one machine | Loads in 4 s in Chrome and 6 s in WebKit, with other tests running, and plays. The second strut has no copy |
| Item 1: a 188 MB QuickTime recording (1080p, 40 s) uploaded and opened again by an app's page, on one machine | Loads in about 2.5 s in Chrome and 2 s in WebKit, plays, and the page can read its frames off a canvas |

**Not run:** any of it inside Peel, with Claude Code, or over the internet,
where a large recording takes as long as the connection needs. The first test used a person's token, not a Peel
link. strut's own tests cover a link calling an app's step
(`src/people-link-reads.test.ts`).

## Work, in order

| # | What | Where |
| --- | --- | --- |
| 1 | **Built.** Reading a large file: `job/file`, `useJobFileUrl` | strut |
| 2 | **Built.** Shared data: `data.shared`, `STRUT_SHARED_DATA`, the check in the `sqlite/*` and `job/*` steps, the sending moved out of `peer-pages.ts`. The two-strut test joins the suite | strut |
| 3 | Live updates for a shared app | strut |
| 4 | Peel's strut starts with `STRUT_SHARED_DATA=home` | Peel |
| 5 | Saving a file | Peel |
| 6 | The list in **Add app…** | Peel |
| 7 | Who gets it: the setting, the list per person, the refusals | strut |
| 8 | **Who can get it** on the Publishing page | stadeum |

1 to 5 make the video app work as in the story. 6 replaces asking Jamie. 7
and 8 are the app for two people, and wait until a zip is no longer enough.

**The video app can be started before any of this.** Built on the Stadeum it
is an ordinary app with its data in the right place, and nothing has to
move when `shared: true` is added and people download it. Item 1 was the
first thing it needed.

Each item updates its area's doc: `docs/apps.md`, `docs/packages.md`,
`docs/environment.md` and the App Concept page.

## Not in this plan

- The video app itself, and posting to X or YouTube.
- Working with no connection and catching up later.
- An agent on the Mac reading a recording that is on the Stadeum. A page
  can hand it still frames.
- Saving from an app on the iPhone. The same rule stops it there.

## Open, each with my default

| # | Question | Default |
| --- | --- | --- |
| 1 | The line's name | `data: { shared: true }`. It says what is true of the data and nothing about where the app runs |
| 2 | An app a Stadeum follows from another Stadeum | Each Stadeum keeps its own data. Two teams sharing one app shouldn't find they share its contents |
| 3 | A draft Jamie is building on a Mac | **Built so.** A draft is a preview, or a version not live yet. The live version uses the Stadeum's data, even with a change made here and not committed. A draft uses tables and files on the Mac, not the team's. A draft with a new table can't run on the Stadeum's old ones, and a half-built page shouldn't write to the team's films. The cost: a draft starts empty |
| 4 | Data saved on a Mac before the app was first sent to a Stadeum | It stays on the Mac and is not moved. An app meant to be shared is easiest started on the Stadeum. If this turns out to matter, one step that sends it up once |
| 5 | A file over 200 MB | Refused, as today |
| 6 | Who sets **Who can get it** | An admin, as with the page's other settings |
| 7 | Whether **Chosen people** also hides an app running on the Stadeum | No. That is a different question (who may use it, not who may download it), and nobody has asked for it |
| 8 | What a Mac keeps when an app is removed | The app's tables stay on the disk, as today, so adding it again finds them |
