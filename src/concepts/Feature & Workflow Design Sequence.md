---
description: "Open when designing a feature, workflow, or system unless it is super straightforward — step through ~10 chronological high-level user stories first, distill requirements focused on user intent and interaction, then review the technical architecture (workflows, live updates, storage, security, and scalability) before building."
parent: Product Development
---
When designing a new feature, workflow, or system, follow this three-step sequence unless the change is super straightforward and unambiguous:

## 1. User Stories First (Chronological & High Level)
- Step through user stories individually in chronological order of the user journey (for example, creating an account before signing in).
- Keep the set high level and limited to around 10 stories.
- Start with standard defaults rather than diving into secondary edge cases (for example, settle the login method without detailing password reset flows).
- Ask about organization-specific choices where relevant (for example, which authentication method applies).

## 2. Distill & Review Requirements
- Once the user stories are settled, distill concrete requirements from those choices and present them for review.
- Do not just list what was stated: analyze whether the requirements truly fulfill the creator's intent by asking *"What would they likely need?"*, focusing on **ease of use** and how the user interacts with the feature.
- Keep security, performance, and scalability out of requirements unless they directly affect how the user interacts with the feature (for example, saving a recovery token or seeing a spend cap).

## 3. Architecture Review
- Review the technical design for fulfilling each requirement before building:
  - What will be implemented as a workflow vs app UI or repository code.
  - How live updates to the front end are implemented.
  - What is stored in the graph vs markdown or other files.
- Conduct the deep **security, performance, and scalability** analysis here (access control, data isolation, settlement speed, queueing, abuse caps, and scaling limits).

## When to Skip
- If a feature or workflow change is super straightforward (small, unambiguous, and self-contained), skip the multi-step walkthrough and go straight to requirements or implementation.

## Related
- `User Story Mappings` (under `Product Development`)
- `Requirements First` (under `Job`)
