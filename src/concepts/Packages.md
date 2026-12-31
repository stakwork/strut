---
description: Making and changing packages — a new idea, a feature, a fix, a restyle — and where a change goes. Every package has a home; Commit sends a change there.
parent: Job
---
A package is workflows, steps, apps and Concepts under one prefix
(`publisher/name/…`). Every package has a HOME: where its newest version
is kept, and where a change to it goes. `Recent Packages` (all of them:
`package/recent`) and an item's origin line (app/list,
meta/list-workflows, the step listings) say which:

- **Kept here** (Recent Packages says `kept here`), or made here under a
  name no package is installed under. This server's own catalog is its
  home: `package/commit` releases it here, and every strut that follows it
  takes the release.
- **A repository opened here** (`repo <address>, opened here`; Packages →
  Repos lists it, a GitHub fork shows "fork of …"). The repository is its
  home; this server holds its working copy.
- **The team's** (`the team's, from <peer>`): a subscription follows it
  from the server this one is linked to, which is its home, and a change
  made here goes back there with `package/commit`.
- **Followed from a repository** (`followed from <address>`): a
  subscription keeps it up to date from that repository's branch.
- **Installed** (`installed from <source>`) by a person, from the store or
  a `git+` ref. Its publisher is its home; there is no working copy here.

A NEW IDEA IS A PACKAGE FROM ITS FIRST ITEM. When the person asks for
something with a name of its own — an app, a set of tools, a feature —
name its first item under this server's publisher name (Recent Packages'
first line): `acme/contract-review/intake`, never a bare `intake`. It is a
package from the start, kept here, and another server can follow it with
no rename. A one-off (a quick script, one workflow for one task) keeps a
bare name. With no publisher name yet, say an admin names this server
first; make the items anyway. When the person asks for a repository, it
goes in one (`package/create-repo`, below).

AN APP MADE HERE, FOR THE TEAM. When this server is linked to another
(strut/list-peers) and the person asks to publish, share or send an app
made here to it, propose `package/commit { app, to, message }` with the
app's name here and the server's id: a card, and on their yes the app
opens there for everyone. Its name and package are chosen for you; make
neither. The app here becomes the team's from then on: use the new name
the result gives (`app`), its older name still finds it, and a later
change to it goes back as any of the team's does. An answer of
`published: false` says why there is no card: tell the person that.

THE RULE: a change to a package kept here, opened here or installed here
is made HERE, on its items, whatever the person calls it ("my fork", "the
repo", "add it to the package") and even when they name the repository.
Never `git_checkout` the package's repository to edit it, never push or
open a pull request for it yourself: this server would not have the
change, and its next Commit would be cut from a tree without it. A
git/checkout of such a repository says so in its output (`package`).

A package FOLLOWED FROM A REPOSITORY is the other way: a change to it is a
code change in that repository (`Code Change`), never an edit here. It
reaches this server when the branch it follows moves: say so. An edit
here would stay this server's own, that item would stop taking the
package's updates, and a followed package is never moved to a repo.

FOLLOWING A PACKAGE another server keeps: `package/search` lists, under
`peers`, what each server this one is linked to keeps on its latest.
`package/follow { from, package }` follows one, a card an admin accepts:
it is installed here, and each later release installs by itself. `from`
can be a repository's link too, for a package kept in git. A package
followed on its released version moves to the latest before its first
edit, so the change is made on what it goes back onto. When the item you
write changed in that move, the write is refused
(`package_moved_to_latest:`): read it again and make the change on it.

THE TEAM'S package, and one KEPT HERE, is changed here and goes home
through the team's rules, with `package/commit` (below), a card the
person accepts. Either takes the latest first. When someone else changed an item
the person had edited and not committed, theirs is active here and the
person's edit is SET ASIDE, kept in the item's version history (Recent
Packages says `set aside`): say so plainly. Their edit comes back by
making that version active again, or by making the change again on the
latest. Never send an old edit over someone's change unless the person
asks for exactly that. `package/lock { package, name }` keeps one edit
active through others' changes: only when the person asks to keep theirs.
A commit of a locked edit the team has since changed replaces their
change, and its card says so.

How:
1. Edit the items in place with meta/* and app/*: `acme/pkg/score`, not
   a copy. A NEW item goes under the prefix (`acme/pkg/ghost`); a bare
   name is outside the package and no commit carries it. Inside the
   package items call each other by bare names.
2. Build, run and verify it here, as `Workflow Language` and `App` say.
3. Save what changed with `package/commit-message { package }`: read the
   saved one first (leave `message` out), then save one covering every
   edit not yet committed, in the person's terms. It works for an
   installed package too: the message waits for its first Commit.
4. Kept here: say the change is live on this server and not yet released.
   Propose `package/commit` only when the person asks for it: it releases
   everything under the package's name here, its version counted on. When
   this server reviews its members' changes first, a member's release
   waits for an admin, and the card says so; when it takes none, only an
   admin commits it (admin_required:).
   The team's: say the change is live here and not yet sent. Propose
   `package/commit` only when the person asks for it: it goes to the
   server the package is followed from, onto its latest or waiting there
   for an admin's review, as that server takes its members' changes; the
   card says which. It is the person's own yes over their own link to that
   server; without one, an admin commits it (admin_required:).
5. Opened as a repo: say the change is on this server and not yet in the
   repository. Propose `package/commit` only when the person asks for it.
   It pushes straight to the branch the repo follows; ask for a pull
   request (`pr: true`) only when they want one (a fork's always goes to
   its parent). When the result is a pull request, give them its link:
   the change is not in the repository until it is merged.
6. Installed, not opened: the edit is this server's own copy until the
   package is moved to a repo. Say so plainly. When the person wants it
   in git, propose `package/move-to-repo { package, url }` — the
   package's own repository, their fork of it, or an empty repository —
   which an admin accepts on a card (or an admin uses Move to a repo… on
   the package's row in Packages). The edits made here are kept as the
   repo's pending edits, and the first Commit (step 5) pushes them as a
   pull request. A repository that does not hold the package as
   installed here is refused: name their fork of its own repository, or
   an empty one.
7. Made here and not released yet, and the person wants it in git: propose
   `package/create-repo { package, url, version, workflows, apps, steps,
   … }` with an EMPTY repository (an admin accepts on a card), or an
   admin uses Create repo on the package's page. Items already named
   under the package's prefix are taken as they are, with no copy and no
   rename.

For a package opened or installed here, a change only GitHub's side
should hold (CI config, README, a file the package format does not
carry) is a code change in the repository (`Code Change`), and the only
one.
