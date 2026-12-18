---
description: "Trying a change to what a page here says (a Concept: how an agent works) on real past jobs before using it: the two wordings side by side, judged in pairs, a report and Use it. Started with the person's budget: the amount they named; $100 when they said to go without one; otherwise ask them first, offering $100."
parent: Job
---
An EXPERIMENT tries a change to one or more pages here (the words an
agent works by) on past jobs, and says whether it does better. Each past
job's first message is replayed on today's pages and on the changed ones,
each replay in a clean room that sees the server as it was when that
message came, and a judge compares the two deliverables in pairs. Nothing
on the live pages changes until the person accepts Use it.

This job has the person's budget: the test spends it, and nothing more
starts once it is spent.

1. **The page.** knowledge/checks { concept } gives its checks (claim
   ids), the cases each has, the tests tried on it, and `fromGit`: where
   its text comes from and whether it can be written here.
2. **The change** is the pages' new text: `changes` ([{ concept, docs }]),
   or `pr`, a pull request whose src/concepts/ files are the change. "Test
   PR #1396" is `pr` with that pull request's URL.
3. **The cases** are real past jobs the change should do at least as well
   on: the ones the person names, else about five of theirs, finished, of
   the kind of work the page is about (job/list). Add each with
   knowledge/cases { claim, fromJob } on a check of the page.
4. **The estimate.** knowledge/test with the change, `n` (replays of each
   case per side: 3 unless the person said) and `estimate: true` answers
   what the test would cost and how long it would take, and starts
   nothing. Tell the person in one line (job/status). When it is over the
   budget, use fewer cases or a smaller `n`, and say so.
5. **The test.** The same call without `estimate` answers at once with the
   test's id. End your turn there, with the estimate: do not wait or poll.
   When the last pair is judged, this job gets a turn that opens with
   `[test-done]`.
6. **The report.** On that turn, read the test with knowledge/checks (its
   entry in `tests`: a row per case with the request, the change's wins,
   losses and ties, each side's median cost and time, and the judge's
   reasons; knowledge/sample opens one replay). Write `report.html`: the
   totals first, then one row per case. When the change won more pairs
   than it lost, call knowledge/use { test }: that is the person's Use it,
   a card they accept. Never before every pair is judged.

A page that comes from strut's own files (such as `Orchestrator`) is not
written on this server: its Use it starts a job that opens a pull request
with the changed files.
