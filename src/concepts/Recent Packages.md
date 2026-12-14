---
name: Recent Packages
description: The packages installed or opened here, each with where it comes from, what is edited here and its repository.
step: package/recent
parents:
  - Recent Work
---
Every package here, and where each comes from: `package/recent`, run by
name. How a change to one is made is the `Packages` Concept's.
`repo <address>, opened here`: its items are changed HERE, and a change
reaches that repository with package/commit. `installed from …`: changed
HERE; nothing carries an edit to git until it is moved to a repo
(package/move-to-repo). Neither one's repository is checked out to
change it. `followed from <address>`: a subscription keeps it up to
date, so a change to it is a code change in that repository, never an
edit here. `the team's, from <peer>`: changed HERE and sent back with
package/commit; `set aside` names an edit here that a teammate's change
replaced, kept in the item's history.
