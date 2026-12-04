---
name: Recent Packages
description: The packages installed or opened here, each with where it comes from, what is edited here and its repository.
step: package/recent
parents:
  - Recent Work
---
Every package here: the Packages tab (`GET /packages`). A package's
workflows, steps and apps are changed HERE, whatever its line says, as
the `Packages` page says. `repo <address>, opened here`: its repository
is that one; a change reaches it with package/commit. `installed from
…`: nothing carries an edit to git until it is moved to a repo
(package/move-to-repo). A repository named on a line is never checked out
to change the package.
