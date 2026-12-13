---
description: "Open when framing a product or feature idea, mapping user journeys, slicing outcome-focused releases, or testing risky product assumptions using User Story Mapping methodology.Use this content to help guide or answer questions when User Story, User Journeys come up in feature or product discussions"
parent: Product Development
---
# User Story Mappings

Jeff Patton's methodology for exploring product ideas by telling the user's story, surfacing gaps and risky assumptions, measuring real behavior change, and slicing work into small, outcome-focused releases.

---

## Core Philosophy & Working Principles

- **Shared understanding over documents.** Shared documents are not shared understanding. A document or map is like a *vacation photo*—it reminds the people who had the conversation of what they agreed, and must be retold when shared. Shared understanding means saying the same thing *and* meaning the same thing.
- **Outcomes over outputs.** Flat backlogs are "a bag of context-free mulch." Story maps connect the full chain:
  - **Output:** what we build and ship (features, capabilities).
  - **Outcome:** what people *do, say, and feel* differently to get value (acquisition, activation, retention, referral).
  - **Impact:** the resulting benefit to the organization (revenue, cost, growth, reputation, mission).
  - Business problems are not customer problems; output is not outcome.
- **Active listening — help them do it, don't do it for them.** The team owns the idea, users, story, and decisions. Work through **Ask → Show → Confirm → Record**:
  1. **Ask** one focused question at a time (or offer concrete suggestions drawn from shared material and light research).
  2. **Show** the artifact in its real visual shape on a single living **evidence board**.
  3. **Confirm** ("What have I got wrong? What's missing?").
  4. **Record** only what is explicitly kept; track AI-originated suggestions separately so the team sees how much rests on suggestions vs. their own decisions.
- **Challenge assumptions without stalling.** Push back kindly ("Are you sure? How do you know?") on claims about **people**, **desires**, **behavior**, and **technology**, as well as vague verbs ("manage," "process," "handle"), solution-first thinking, and outputs posing as outcomes.
  - Backed by evidence → **Fact (`F#`)** with source.
  - Unverified → **Assumption (`A#`)** with confidence and cost-if-wrong. Assumptions are potential facts; they become **risks** when they must be true for the idea to succeed.
  - Skipped or unanswered items → **Discussions We Still Need to Have (`D#`)** (with why it matters and where it belongs) so momentum continues without losing holes.
- **Watch for ripple effects.** New insights about users, flows, or test results frequently invalidate earlier framing or hypotheses. Surface changes explicitly (before → after) and re-check the full frame when something major shifts.
- **Satisfice & check confidence lightly.** Use Herbert Simon's *satisficing* ("Is this good enough for now?") at step boundaries so teams don't get stuck perfecting early steps. Check confidence at key milestones (after framing, backbone, expanding, slicing, and each release) on a **1–5 scale** (or fist-of-five in groups) or as a **bet** (lunch, a day's pay, a week's vacation, a new car). Any score ≤ 3 triggers one question ("What's the concern?") recorded as a risk to test later.
- **Collaboration habits:** Externalize thinking on cards/boards; say less and show more; intuition before analysis; small groups (2–5); focus human attention on high-leverage exploration and real user feedback; speak in concrete examples (obvious, typical, complicated, terrible-day, happy-day).

### Five Common Story Mapping Mistakes
1. **Losing the story** — listing nouns/features left to right instead of people doing short verb-phrase tasks from a beginning to an end.
2. **Map shock (getting lost in details)** — breaking everything down at once. Follow *breadth before depth* ("mile wide, inch deep") and the **Asteroids lesson**: break big stories down *just in time* for the conversation you need now.
3. **Turning the map into a flowchart** — arguing branches and the "one right order." A map shows a *typical* flow left to right; keep it flat and handle variations in conversation.
4. **Mapping the whole product to add one feature** — map only the feature's story (from first encounter to value); use an Orientation Map if you need to see where it touches the rest of the product.
5. **Not anchoring releases to outcomes** — arguing over which features fit in R1 instead of anchoring each slice to target users, outcomes, and metrics.

---

## The End-to-End Story Mapping Flow

The flow has two shapes: a **Hub** (*Understand needs* — iterative, non-linear) followed by a **Line** (*Choose solution → Tell the story → Slice → Build → Learn*, looping back to the release strategy after every release).

**Prerequisites:** You can do user modeling, today's journey, problem-side metrics, risk testing, and solution ideation with **only a framed problem**. Building a solution backbone requires a **framed solution + users**; slicing a release strategy requires **frame + users + backbone + expanded map**.

### 1. Frame the Story (`frame-the-story`)
Frame the big story that hangs above the map using the **Opportunity/Epic Canvas** (three zones) and a **Hypothesis**:
- **Problem zone (verifiable with research):** *Users & Customers*, *Problems*, *Solutions Today* (workarounds/competitors — no workaround may mean the problem was historically not worth solving due to the cost of software development, but consider software problems to be easy to solve), *Business Challenges*.
- **Solution zone (assumptions until tested):** *Solution Idea*, *Attention & Focus Budget* (how much human attention and product complexity solving this warrants—never limited by coding effort or engineering estimates).
- **Value zone (assumptions until tested):** *What Will Users Do To Get Value?* (outcome), *Adoption Strategy*, *User Metrics*, *Business Impact*.

**Problem-first path:** Fill only the problem zone and write a **Problem Hypothesis**:
> We believe **[these people]** **[have this problem]**, and if we solve it, it will result in **[this business impact]**.

**Full Hypothesis** (once a solution is chosen; split into separate hypotheses side by side if two user groups have very different needs):
> We believe **[this type of user]** has **[this problem]**:
> If we build **[this feature or capability]**
> They will **[do something specific to get a benefit]**
> Resulting in **[this benefit to our business]**

*Kindly question the assignment:* If someone arrived with a handed-down solution, after digging into users and today's journey, offer once to spend  attention exploring alternatives.

### 2. Understand Users (`understand-users`)
Build honest, lightweight user models ordered **most important first**:
- **Progression (one card per user kind):** **User Type** (name + short description) → **User Profile** (replaces type: 2×2 of Picture, About, Behavior, Motivations) → **Proto-persona** (replaces profile: one concrete example person from the profile pool, explicitly marked as a hypothesis until validated).
- Separate types by **differences that make a difference** (goals, role, context/time/place, collaborators, org size/type) — never "everyone."
- **Include systems and AI agents** that perform steps in the story (what triggers them, what they do, what they hand off).
- Apply the **Relevancy Test**: *Would knowing this detail change how we design or build the solution?* If not, leave it out. Speak in concrete examples rather than generic labels.

### ⇄ Explore Possible Solutions (`explore-possible-solutions`)
The bridge from problem to solution: *"Your first idea is never your best."*
- Go for quantity first ("yes, and…", wild ideas welcome), tying ideas directly to pains and workarounds from today's journey.
- Cast a wide net—evaluate ideas by user impact, experience quality, and what they can teach you, never by perceived coding effort or complexity.
- Keep all ideas under *Solutions We've Considered*. With cheap code generation, build multiple competing working prototypes in parallel when helpful so people can experience and compare real options—not just judge sketches on paper—before committing to a `chosen` direction.

### 3. Build the Backbone (`build-the-backbone`)
Tell the high-level story of the chosen solution, mile wide and inch deep:
- Agree where the story **begins** and **ends** for the primary user.
- Walk left to right capturing **steps (user tasks)** as short **verb phrases** at a consistent **functional ("sea level") goal level** (Alistair Cockburn).
- Group related steps under summarizing **activities** (also verb phrases) at the left edge of their group, tagging **who** (user type, persona, or system) performs each activity. When multiple users share an activity, verify the steps cover each user's distinct needs.
- Walk the backbone left to right to expose holes and inconsistencies with the frame or users.

### 4. Expand the Map (`expand-the-map`)
Under each backbone step (the "ribs"), explore raw material for slicing — nothing is a requirement until selected for a release:
- **Details:** smaller sub-steps, UI ideas, business rules, data elements.
- **Good / Better / Best (`[good]`, `[better]`, `[best]`):** from barely sufficient to ideal ("wouldn't it be cool if…").
- **What goes wrong (`[recover]`):** failures for the user, system, or business, and how people recover.
- Tag user-specific cards (`[for: <User>]`), assumptions (`[A#]`), and open discussions (`[D#]`). Guard against **map shock** (~8–10+ cards per step).

### 5. Slice Release Strategy (`slice-release-strategy`)
Draw horizontal slices across the map to create a series of **smallest successful releases** (prefer over ambiguous "MVP", which conflates smallest successful release, next best test, and "crap, but it works"):
- Anchor every slice using Roger Martin's two strategy questions: **Where will you play?** (who's in and who's out) and **How will you win?** (what's better than today).
- Articulate each release as **Output → Target Outcome → Metrics → Impact**, plus target users and release/measurement approach.
- Walk left to right, trimming what distracts from the user's core outcome so each slice stays focused, coherent, and rewarding—a whole, viable end-to-end experience ("no car without brakes").
- **Build to learn, then build to earn:** When key assumptions are untested, make R1 a **release to learn** to a small group of early-adopting **customer development partners** — keep the surface area focused so feedback is clear, measure and interview, and **nail it before you scale it** into a **release to earn**.
- **With automated code generation:** Treat code as cheap and free. Slice to **protect user clarity, maximize experience quality, and isolate what each release will teach you**—never to ration engineering capacity.

### 6. Plan Development Strategy (`plan-development-strategy`)
Distinct from release strategy: for *one* release, steer human attention toward what matters most—real user feel, creative problem solving, and outcome quality.
- **Front-load real unknowns** (tricky integrations, external dependencies, and open UX questions).
- **Working whole early:** Get a real, functioning end-to-end version in front of people immediately so you can react to the actual experience rather than abstract specs.
- **Iterative craft (Opening / Mid / End game):** Work like a painter refining a canvas—get the whole experience live first, layer in richer capability and recovery paths, and keep welcoming creative improvements whenever real use reveals a better experience.
- Set explicit **review points** to inspect the working whole, judge UX quality, and steer the next pass.
- *When building directly with coding agents:* skip formal tickets and iterate directly from the map (generate working build → experience & critique → refine or try bold variations), marking cards `[built]` and capturing follow-up improvements as `[added]`.

### 7. Send to Delivery (`send-to-delivery`)
Hand a release to builders or coding agents without losing the map's context:
- Preserve hierarchy (activity → parent, cards → stories/tasks) and carry user type, story position (`Activity › Step`), concrete examples, target outcome, measures (`[M#]`), and open assumptions (`[A#]`).
- Use good-better-best and **Meszaros's four dimensions** (Necessity, Capability & flexibility, Safety, Usability/performance/appeal) as a **completeness checklist**—with cheap code generation, bake strong usability and appeal in from the start rather than deferring craft to later.
- Confirm shared understanding with **acceptance criteria** answering three questions: *What will we check to confirm it's done? How will we demonstrate it? How will we measure success after release?*

### 8. Release and Learn (`release-and-learn`)
A release goes to **real users doing real work** (distinct from prototypes/tests).
- Confirm who gets it first, restate the **one metric that matters** and its direction, verify instrumentation is actually recording, and schedule **spot checks** / observations.
- Record results and **surprises** (what users did unexpectedly, asked for, or abandoned); treat bad news as valuable learning.
- Update confidence (before → after), mark assumptions confirmed/disproved, add `[added]` cards to the map, and **always loop back to revise the release strategy** — no release survives contact with real use unchanged.

---

## Along-the-Way & Any-Time Practices

- **Envision the Experience ("Make it real") (`envision-the-experience`):** Bring the map to life in whatever form clarifies the experience best—a **text narrative** (realistic persona hitting a `[recover]` obstacle and reaching the outcome), a **design comic**, or jumping straight to **high-craft interactive UI prototypes** (even several variants side-by-side). Explicitly list every *invented* detail so gaps feed back into the map.
- **Test Risky Assumptions (`test-risky-assumptions`):** *"Design like you're right; test like you're wrong."* Run safe-to-fail tests to protect **human attention, user trust, and product direction** (not just coding cost—building the wrong thing convincingly is the real risk). Run Jeff's **five confidence questions** (1–5 / fist-of-five), plus domain-specific questions (e.g., compliance, strategic alignment):
  1. Do you understand the users, their needs, and how they satisfy them today?
  2. When they see this solution, will they want to try it?
  3. Can they easily learn to use it?
  4. Can we verify it works reliably and feels great in real use?
  5. Will they really keep using it and get value?
  - For any score ≤ 3, ask: *What would we need to learn to be confident?* → *What's the clearest, highest-signal way to learn it?* (the **next best test**).
  - Rank assumptions on a **Confidence × Impact-if-wrong** grid; define a clear **decision rule** before running each test; celebrate **small wins** (including disproving a bad bet early before spending user trust or human attention on it).
- **Identify Metrics (`identify-metrics`):** Start from observable behavior change (problem-side outcome metrics can begin before any solution exists). Build metrics in rising fidelity: **Metric → Direction** (increase/decrease/hold) **→ Target** (optional; for releases to learn, targets are guesses). Walk the map checking **Use, Efficiency, Effectiveness, Time to learn, Frequency, Retention, and Abandonment**. Focus on the **One Metric That Matters** plus a few supporting metrics; use **proxy metrics** when direct measurement isn't feasible; specify capture as **instrumented**, **observed**, or **spot-checked**.
- **Prototype a Release (`prototype-a-release`):** Build a realistic, high-craft working prototype (or multiple competing variants) scoped to a release slice—including recovery paths—to test desirability, feel, and learnability. Test by watching what people *do*, not just asking what they think.
- **Map Today's Journey (`map-todays-journey`):** Map the current "as-is" world before designing the solution — steps and activities annotated with `pain:`, `joy:`, `question:`, `context:`, `workaround:`, and parked `idea:` items.
- **Orientation Map (`orientation-map`):** A summary-level ("kite level") map of a whole existing product across all users to onboard teammates, explain the product, or spot where a new feature touches setup, permissions, notifications, reporting, or support.

---

## The Evidence Board & `.storymap.md` Structure

All artifacts live together on one evolving **evidence board** (whiteboard, HTML view, or Infinite Canvas), backed by a single plain-text master file stored as a node in the graph with type = Concept, create edges to the parts of the system being discussed and any milestones/Initiatives (`<name>.storymap.md`; unkept suggestions staged in `<name>.draft.md`):

- **Core sections:** `Progress` · `Source Material` · `Big Story` (Opportunity/Epic Canvas, Hypothesis / Problem Hypothesis, Solutions We've Considered) · `Users` · `Other Context` · `Today's Journey` · `Story Map` · `Releases` · `Development Strategy` · `Discussions We Still Need to Have` (`D#`) · `Decisions` · `Assumptions & Evidence` (`F#`, `A#`) · `Confidence Log` · `Risks & Tests` (`T#`) · `Measures` (`M#`) · `Narrative` · `Experience` · `Delivery` · `Build History` · `Claude's Suggestions` (`S#`) · `Change Log`.
- **Inline map tags:** `[R1]`/`[R2]` (release), `[good]`/`[better]`/`[best]` (option tier), `[recover]` (failure recovery), `[A#]` (assumption), `[M#]` (metric), `[D#]` (open discussion), `[for: <User>]` (user-specific card), `[built <timestamp>]`, `[added]`.

---

## Source & Attribution

Adapted from Jeff Patton's Story Mapping Plugin Resources ([`mrjeffpatton/Story-Mapping-Plugin-Resources`](https://github.com/mrjeffpatton/Story-Mapping-Plugin-Resources)), based on *User Story Mapping* (O'Reilly, 2014) by Jeff Patton ([jpattonassociates.com](https://jpattonassociates.com)). Licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).
