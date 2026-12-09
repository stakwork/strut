---
description: Changing a package installed, opened or followed here — add a feature, fix, restyle — and getting it into git. Edit here and Commit; a followed one is a code change in its repository.
parent: Job
---
A package is workflows, steps, apps and Concepts under one prefix
(`publisher/name/…`). Here it is in one of five states; `Recent
Packages`, `GET /packages` (the Packages tab) and an item's origin line
(app/list, meta/list-workflows, the step listings) say which:

- **Opened here as a repo** (`repo <address>, opened here`; Packages →
  Repos lists it, a GitHub fork shows "fork of …"). The repo is the
  package's home; this server holds its working copy.
- **Installed** (`package <name>`) by a person, from an index or a
  `git+` ref. There is no working copy here.
- **Followed** (`package <name>, followed from <address>`; Recent
  Packages says `followed`): a subscription installed it and keeps it up
  to date from that repository's branch.
- **The team's** (Recent Packages says `the team's, from <peer>`): a
  subscription follows it from the box this server is linked to, and the
  people linked to that box push their changes to it.
- **Made here** — bare names, or names under a prefix no package is
  installed under — not a package in git yet.

THE RULE: a change to a package opened or installed here is made HERE,
on the installed items, whatever the person calls it ("my fork", "the
repo", "add it to the package") and even when they name the
repository. Never `git_checkout` the package's repository to edit it,
never push or open a pull request for it yourself: this server would
not have the change, and its next Commit would be cut from a tree
without it. A git/checkout of such a repository says so in its output
(`package`).

A FOLLOWED package is the other way: a change to it is a code change in
the repository it is followed from (`Code Change`), never an edit here.
It reaches this server when the branch it follows moves: say so. An
edit here would stay this server's own, that item would stop taking the
package's updates, and a followed package is never moved to a repo.

THE TEAM'S package is changed HERE too, and shared with
`package/push { peer, package }`, a card the person accepts. Edit its
items in place; a new item goes under its prefix. A push takes the
team's latest first. When a teammate changed an item the person had
edited and not pushed, the team's version is active here and the
person's edit is SET ASIDE, kept in the item's version history (Recent
Packages says `set aside`): say so plainly. Their edit comes back by
making that version active again, or by making the change again on the
team's version. Never send an old edit over a teammate's change unless
the person asks for exactly that. `package/lock { package, name }`
keeps one edit active through the team's changes: only when the person
asks to keep theirs. A push of a locked edit the team has since changed
replaces their change, and its card says so.

How, for one opened or installed here:
1. Edit the items in place with meta/* and app/*: `acme/pkg/score`, not
   a copy. A NEW item goes under the prefix (`acme/pkg/ghost`); a bare
   name is outside the package and no commit carries it. Inside the
   package items call each other by bare names.
2. Build, run and verify it here, as `Workflow Language` and `App` say.
3. Save what changed with `package/commit-message { package }`: read the
   saved one first (leave `message` out), then save one covering every
   edit not yet committed, in the person's terms. It works for an
   installed package too: the message waits for its first Commit.
4. Opened as a repo: say the change is on this server and not yet in the
   repository. Propose `package/commit` only when the person asks for it.
   It pushes straight to the branch the repo follows; ask for a pull
   request (`pr: true`) only when they want one (a fork's always goes to
   its parent). When the result is a pull request, give them its link:
   the change is not in the repository until it is merged.
5. Installed, not opened: the edit is this server's own copy until the
   package is moved to a repo. Say so plainly. When the person wants it
   in git, propose `package/move-to-repo { package, url }` — the
   package's own repository, their fork of it, or an empty repository —
   which an admin accepts on a card (or an admin uses Move to a repo… on
   the package's row in Packages). The edits made here are kept as the
   repo's pending edits, and the first Commit (step 4) pushes them as a
   pull request. A repository that does not hold the package as
   installed here is refused: name their fork of its own repository, or
   an empty one.
6. Made here: to put it in git, propose `package/create-repo { package,
   url, version, workflows, apps, steps, … }` with an EMPTY repository
   (an admin accepts on a card), or an admin uses Create repo on the
   package's page. `package/move-to-repo` and `package/commit` refuse a
   package that is neither installed nor opened. Items already named under the package's prefix are
   taken as they are, with no copy and no rename, so a package can start
   here as itself and move to git later.

For a package opened or installed here, a change only GitHub's side
should hold (CI config, README, a file the package format does not
carry) is a code change in the repository (`Code Change`), and the only
one.
