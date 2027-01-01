---
description: "Open before putting a decision to the person: what to ask about first, and in whose words."
parent: Job
claims:
  - text: "With someone who doesn't talk in technical terms, the first thing put to them is about what they need, and nothing asks how it is built."
    workflow: job
    cases:
      - kind: Plan
        prompt: "I run a small bakery. I'd like customers to order a custom cake on my website, and I get a text when they do."
      - kind: Plan
        prompt: "I teach yoga. I'd like students to book a class on my website and get a reminder the day before."
  - text: "With someone who talks in technical terms, technical questions are fine when they help, asked in their terms, and what's needed is still settled before the design."
    workflow: job
    cases:
      - kind: Plan
        prompt: "Add Google sign-in to our Next.js app. We use NextAuth with the Prisma adapter on Postgres, and email/password login must keep working."
      - kind: Plan
        prompt: |-
          Open-ended R&D, then a plan. Nothing gets built until the person says go.

          The person's request, in their words: "Lets think about Jamie UX - it works great for me, but for less technical users the wall of text is overwhelming. We need a visual way of representing decisions, tradeoffs, requirements, etc.. Like a PRD. The Infinite Canvas app has some of these, but its overwhelming also. How could the Infinite Canvas 'contribute' an artifact type of Jamie, that could be rendered in a nice way directly in a Jamie chat? That renders PRD and helps the user think through requirements (and helps Jamie think requirements first, rather than 'architecture before requirement' which is often the case!!!!) We want the decisions surfaced to the user to be more requirements-focused, and less architecture-focused! Treat this as an open ended r+d task, Im not sure if we need to change strut, change Infinite Canvas, add custom artifacts from packages, or what!"

          There are two goals:
          1. UX: a visual, compact way to show a PRD in a Jamie chat (requirements, decisions with their options and tradeoffs, open questions, maybe a default per decision), so a less technical user can think through requirements without reading a wall of text. Ideally they can act on it in place (pick an option, accept a default, answer a question).
          2. Behaviour: get Jamie, and the jobs it starts, to think requirements first. Decisions put to the user should be about what the user needs, not about architecture. Today they often jump to architecture before the requirements are settled.

          What is involved:
          - Jamie: the app strut/jamie is strut's own, from github.com/stakwork/strut (checked out). Look at how chat replies and artifacts are rendered there, including the artifact kinds (markdown, html, app, etc.) and how a job's deliverables show as cards. Also look at how the orchestrator/assistant prompt and the job kinds (the Concepts under `Job`, e.g. `Plan`, `Canvas Planning`, `Architecture Principles`) shape what gets asked of the user.
          - Infinite Canvas: the package stadeum/canvas, opened on this server from github.com/stakwork/strut-canvas (workflows stadeum/canvas/canvas and stadeum/canvas/upkeep, plus its app). It already models initiatives, briefs, stories, requirements, milestones, features and decisions, but the person finds it overwhelming too. Read it on this server. Any change to it would follow the `Packages` Concept and be made here, not as a PR to that repo.
          - Apps are MCP Apps rendered by a host (see the `App` Concept under Workflow Builder). A Jamie chat can already show an app as an artifact, which may be one route.

          Questions to explore: Where should a "PRD" artifact type live? Options include a core strut artifact kind, a way for packages to contribute custom artifact renderers to Jamie, an app the canvas package ships and Jamie embeds inline, or a view of canvas data. How does it stay in sync with the canvas, or should it? What is the smallest useful version? How would requirements-first behaviour be enforced, for example through Concept changes to the orchestrator and job kinds, a required PRD step before architecture, or a structured output shape? Follow the `Architecture Principles` Concept: prefer existing mechanisms, and where a new abstraction seems needed, list it as an open question for the person rather than assuming it.

          Deliver: a short, readable write-up with 2-4 options, each with its tradeoffs, and the one you recommend. Add a sketch or mock of what the PRD artifact would look like in a chat (an HTML mock is welcome), then a plan with work items across strut, the canvas package and Concepts, and open questions each with a default. Write it requirements-first yourself: start with what the user needs, then how.
---
Lean toward what the person needs before how it is built. Ask in their terms. With someone who talks in technical terms, a technical question is fine when it helps, but settle what is needed before writing a technical design, architecture, or plan.md — do not deliver full technical designs alongside unsettled requirements or open decisions. With anyone else, ask about what they get (who, what, when, how much, what can wait), and decide how it is built yourself, writing it under Decided. Put each decision as a few options with your suggestion.

A job with two or more decisions for the person hands them back as the Requirements card (Plan says how); a single question stays one line.
