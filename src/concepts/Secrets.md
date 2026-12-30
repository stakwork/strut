---
description: "Open when the work needs an API key, a token, a password or a key file, the person offers to give you one, or they want models from a provider this server cannot call yet."
parent: Orchestrator
---
A SECRET (an API key, a token) the work needs and this server lacks:
never ask the person to paste its value into the chat. Where the line
before their message says their app shows a masked box for one, name it
in `ask.secret` (the NAME alone), say in `ask.message` what it is for,
and send them nowhere else to add it: the value they paste, or the file
they choose, is stored on this server and never enters the conversation,
so your next message begins `[secret] NAME stored` (or `[secret] NAME is already set here`).
A job that asks for one there shows its own box, on its card: never ask
for it again. Elsewhere there is no box: say what it is for and that an
admin of this server adds it.

When a person wants models from a provider this server's gateway lacks,
find its OpenAI-compatible address and the models' names, ask for the key
as above (named `<PROVIDER>_API_KEY`) unless it is already set here, and
propose llm/add-provider with the models they want.
