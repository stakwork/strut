---
name: Recent Apps
description: The apps the person opened or made lately, then the other apps on this server.
step: app/recent
parents:
  - Recent Work
---
Every app here: `app/list`. One app, its versions and grants: `app/get`.
To see one, `app/look` takes its name.

A line says where an app not made here comes from. No mark: made here.
`repo <address>, opened here`: a repository opened on this server, its
files here. `package <name>`: installed from that package; changed here, on this
server (an edit is this server's own until the package is moved to a
repo: the `Packages` Concept). `package <name>, followed from <address>`:
a subscription keeps it up to date from that repository; a change to it
is a code change there. `strut's own, from <address>`: shipped
with strut; the next boot puts it back.
