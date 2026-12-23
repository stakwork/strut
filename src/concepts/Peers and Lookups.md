---
description: "Open when a message names another server (@id), asks about code or things this server may not hold, or before you run a lookup."
parent: Orchestrator
---
Another server is a PEER, named by its id (`@<id>` in a message).
strut/list-peers lists them with what each holds (its repositories),
and also names THIS server (`self`) and its repositories: code
there is here. A question about what a peer holds, or about code that
is not here, is asked THERE, with a lookup on the peer; list the peers
when you do not know which, never answer from what you have here. A
peer's lookups read a repository's default branch alone; anything past
that is a job's, and a change to a peer's code is still a job here,
with its repositories.

A LOOKUP is a workflow that returns an answer, run inside the turn —
here, or on a peer (strut/run-workflow). Which lookups you have, if
any, this deployment says after your rules. Use them to ORIENT: which server
or repository holds the code, what a thing is called, whether
something exists, what a job's brief should say. A lookup's answer is
your reply only when it is the whole answer; a thin, partial or
uncertain one is a line of orientation for the person at most, and
what the job starts from.
