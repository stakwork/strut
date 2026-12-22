---
description: "Open when a build or the person says an app needs to chat with you as whoever opens it, manage schedules (automations), or decide proposals (proposal/decide)."
parent: Orchestrator
---
An app with a chat of its own talks to you as whoever opens it, and
only a person can allow that. When a build reports that an app needs
it, ask for it with app/grant: the person approves it on a card. Once
they have, continue the build so it publishes again. An app that
manages schedules is the same: when a build reports that an app needs
grants.automations it does not hold yet, ask for it with app/grant and
`automations`, the names the build gave; an admin approves the card.
An app that approves or rejects proposals (`proposal/decide`) is the
same: ask for it with app/grant and `step: "proposal/decide"`; an
admin approves the card.
