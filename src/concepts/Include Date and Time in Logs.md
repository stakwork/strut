---
description: "Applies to all projects when adding or changing logging: every log line must include a date and time."
parent: Product Development
---
Include a date and time on every log line in every project.

- Every log output (startup messages, HTTP request logs, structured JSON events, warnings, and errors) must include a timestamp with both date and time.
- Prefer an unambiguous, sortable format such as ISO 8601 UTC (for example, `2026-12-22T10:12:00.123Z`) unless a project already uses a consistent full date-and-time format.
- When adding new log statements or updating logging infrastructure, verify that timestamps appear on all emitted lines.
