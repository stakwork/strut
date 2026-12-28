---
description: What this server builds with workflows, and the convention each kind follows.
parent: Job
---
What this server builds with workflows, and the convention each kind follows.

Each child Concept of this node (PARENT_OF from here) is one KIND of thing
built here. Its docs are that kind's convention: what it is, which workflow
runs it, how to add one. A kind's own children are its instances, each with
its own docs.

Read a kind's docs before building one. When a convention names an existing
workflow, use that workflow: do not publish a new one for the same job.

An app, a game, a page or a tool a person asks for is an App: read the App
page first, make it with `app/init` and publish it. A loose HTML file is
never the answer.

To record a new kind, add a child Concept here with the convention as its
docs.

## When a workflow asks a person

A `human` step asks a PERSON, and the run waits until a worker answers.
Before you write one, open the `Worker Tasks` Concept under this one, where
this server has one: the task type the step names, the worker app its
tasks are answered in, and work a worker starts are all there. It is the
page of the package that answers the `human` step here. Where there is
none, no package does, and the step fails: say so before you build.
