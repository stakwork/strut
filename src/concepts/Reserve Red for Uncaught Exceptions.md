---
description: "Applies to every interface we produce: reserve red strictly for uncaught exceptions, infrastructure failures, or unhandled code states (such as HTTP 500), and use yellow (amber) for alerts, warnings, and handled status messages."
parent: Product Development
---
Reserve the color red strictly for times when the system is in an uncaught exception. Apply this rule in every interface we produce.

- Use red only to indicate an infrastructure failure or code in an unhandled state (for example, a Server 500 error).
- Never use red for alerts, warnings, validation messages, or handled status issues (such as a failed action due to missing credentials or a normal error state).
- Use yellow (amber) for alerts, warnings, and handled status messages instead of red.
- Treat red exclusively as an infrastructure-level failure color.
