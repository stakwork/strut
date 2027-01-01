# The agent step and agent sessions

The `agent` core step (built-in tools, `agentTools`, the stream rules) and sessions: a thread an agent continues across runs.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Key concepts

- **Agent sessions — a finished agent can be given another prompt**
  (`plans/agent-sessions.md`; `src/session-store.ts`, the `agent` step,
  `git/checkout`). `session: <id>` on an `agent` step makes it CONTINUE a
  thread: it opens the session (`ctx.services.sessions.open`, which takes
  the session's in-process lock — a second turn fails `session_busy:`),
  sends the thread's system prompt and messages followed by this turn's
  prompt, and on success appends the turn; a failed or cancelled turn
  appends nothing. The lock is also let go when the run ends, so a turn a
  force-cancel abandoned (run-control.ts `raceForce`) never holds the thread
  past its run; should it wake later, its commit is refused
  (`session_released:`). The id is a flat, GLOBAL string the CALLER supplies
  (usually `"{{ input.session }}"`, a uuid) — no run-level field, no chain
  of runs: any run of any workflow naming it joins, so the unit stays one
  run per turn. Which agents of a workflow remember is per step: several
  agents take different ids (`"{{ input.session }}/review"`; a slash is
  part of the name, not a hierarchy), an agent without `session` starts
  cold. The id format is strict (`idProblem`) because a multi-segment
  template renders a missing value as `""` — `/review` would otherwise be
  one thread shared by every run that forgot an id. A thread stays on the
  Concept BRANCH its first turn ran on (src/branches.ts): every run's view
  of `sessions` (`bindBranch`) refuses a turn from a run on another branch,
  or on main, `session_branch:`, and stamps each turn line with its run's
  `branch` (absent: main).
  **The record** is a second store (`SessionStore`, File + Memory; the
  default follows the CHAT store's kind): `system.md` written by turn 0 and
  never again, append-only `messages.jsonl`, and `turns.jsonl`, one line per
  successful turn (who, which run and step, provider, model, `offset` /
  `count`, usage, the context after it, `cacheAt` — the ISO start time of
  the turn's last real model call, absent on ACP and `scripted: true` turns) — the turn line is the commit. The
  run log records the TURN (`step.end.messages` = the system prompt + this
  turn), so logs grow linearly; `GET …/transcripts/<path>?full=1` stitches
  the thread to that turn from the store. The step's output gains
  `session: { id, turn, offset }`, with `keptSystem: true` when the step
  was handed another system prompt than the thread's first and ran on the
  first: a verify pass then leaves out the Concept pages `context/concept`
  rendered into the unused one (docs/knowledge.md "Trials and tests").
  **History is append-only**, the chat's rule: the system prompt is frozen
  by the first turn (a later step's `system` is ignored, one warn line) and
  the messages are replayed as stored, so every request begins with the
  previous one byte for byte. `retain` replaces what a
  compaction's summary is told to keep (`AGENT_RETAIN`: files, commands, and
  the Concept pages opened, by name: a page read as a tool result goes with
  the messages, so the agent opens it again) with
  the caller's own references. `carry` (`[{ text, rest?, tags? }]`) is what no
  compaction may drop, as it is: the server's memory and Recent Work, which
  sit in the thread's messages and not in the system prompt. After any
  compaction, at open or between steps, each text follows the summary in the
  `[compaction]` message; at open, where the turn's own prompt is still to
  come, only what that prompt does not have (`rest`, when the caller says,
  else the whole text unless the prompt holds it). The turn's line keeps their tags as `carried`, read off the messages
  that were sent (docs/knowledge.md "A server's memory"). `tags` (small strings) are kept on the
  turn's line for a later step of the workflow to read back; the agent
  never reads them (`context/recent` and `context/memory` keep their sections' hashes
  there, so an unchanged section is not sent again; `picked` holds the ids
  of the lines `context/memory` picked for the turn, `pages` those of what
  `context/pages` handed it). Tools, output mode and `maxSteps` are the
  current step's. Whether calls are routed through the gateway is fixed
  by the first turn (`session_mismatch:`); the model and the provider may
  change — each provider's converter drops thinking it cannot verify —
  unless the replayed thread holds another provider's server-run tool calls
  (Anthropic's web tools, direct only; `session_mismatch:` too). A thread the
  last turn left past the compaction mark (`STRUT_COMPACT_AT`, 0.9 of the
  resolved model's window) is summarized AT OPEN: the `[compaction]`
  message leads this turn, the committed line's `replayFrom` points at it,
  and the next turn replays `messages.slice(replayFrom)` — the thread is
  still whole on disk (plans/compaction.md §3). The same happens BETWEEN
  STEPS when a turn itself crosses the mark: the loop stops after the step
  (its tool results in), summarizes the request so far under its own
  system, tools and provider options, pushes the summary onto the record
  and continues from it alone, with one nested `compaction` event beside
  the tool calls (`<agentPath>/NNN-compaction`) and `compactions: n` on the
  output. One `bash` / `view` result, and what the model reads of one
  `agentTools` step's (`capToolOutput`: each string, then the whole), is
  capped at the window's headroom below the mark (`BASH_MAX_CHARS` is the
  ceiling). With compaction off (`STRUT_COMPACT_AT=1`) a thread over 90%
  is refused before any model call (`session_full:`). An `agent` called as
  a TOOL cannot take a session: the model would be choosing the id.
  **The files** follow through `workdir` on `git/checkout`, a name of its
  own (usually the job, `"{{ $job }}"`): the working copy lives inside
  that job's directory, `<dataDir>/jobs/<name>/<repo>` — the same path
  every run, the transcript is full of it — is left as the last run left
  it (`reused: true`; `ref` only applies when it is created), is held by
  one RUN at a time (`job_busy:`; a child run launched by
  `meta/run-workflow` shares it), and is removed once the job is idle
  for `STRUT_WORKDIR_TTL_DAYS` by the next kept checkout or `job/dir`.
  **Run control:** a journaled session step replays its output on resume
  and never reaches the store; "re-run from here" on one is a NEW turn — a
  thread is never rewound. A turn the process died in goes on from its
  last finished step and commits once ("A turn a restart cut off", below). **In the graph** the projector stamps each
  `StrutAgentSession` — one execution, so one TURN — with `session_id`
  (from `step.start`'s resolved config: a failed turn is grouped too) and
  `session_turn` (from the output: committed turns only), so "which nodes
  did this thread touch" is one query over `session_id` → `IN_SESSION` →
  `ACCESSED`, and keeps the turn's `message` and `reply` whole, so what
  was said in a thread is searchable. Endpoints (`/sessions`, all behind the key,
  reads included; the id is a query parameter): list (the newest 100,
  `?limit=` up to 500, `more` when there are others), one session's turn
  log, its messages, delete (409 while held). Tests:
  `storage-conformance.test.ts` (the store), `steps/core/agent-session.test.ts`
  (what a turn puts on the wire, against a stand-in provider),
  `sessions.test.ts` (runs over HTTP + the routes), `git.test.ts` (kept
  working copies).

- **`agent` core step** (`src/steps/core/agent.ts`). A general
  tool-using agent loop (AI SDK `ToolLoopAgent`) — distinct from the
  workflow-*builder* chat above. It explores a working dir (`cwd`;
  without one, the run's artifact dir, as exec's — an error on a host
  with no artifacts capability) with built-in general tools (`repo_overview` — adaptive, token-capped
  dir tree with build/dep/migration dirs collapsed; `fulltext_search` —
  ripgrep, files by hit count with up to 20 line numbers each, read as
  `path:line` only (`-M 1`) so one long matching line cannot fill its cap,
  saying when it shows fewer matches than there are, the query after `--`
  so it is never a flag (2026-12-10: a 29k-char docs line made it name 1
  file of 132);
  `bash`; `str_replace_based_edit_tool` — view/create/str_replace/insert
  files, sandboxed to `cwd` and, in `local` mode, strut's temp folder
  (`editRoots`), a link out of either refused (docs/security.md
  "Links"), and in container mode what it makes handed to the sandbox's
  user, so `bash` can change it (`textEditIn`, docs/agent-launcher.md
  "Owners") (the anthropic provider-defined text-editor
  tool, with a generic-`tool()` fallback for other providers; pure handler
  `textEdit()` is unit-tested offline); + `web_search` + `web_fetch` on
  every provider (aieo: native on anthropic; elsewhere — and everywhere when
  routed through a gateway — an Exa-backed search that needs `EXA_API_KEY`
  and a guarded HTTP fetch — no key); +
  `file_summary`, an AST structural summary that's only registered when the
  `stakgraph` CLI is on PATH), filterable via `toolFilter`, and returns one
  of three shapes: a
  `final_answer` tool's
  text (set `finalAnswer` to its description), a STRUCTURED object (set
  `schema` to a JSON Schema: it becomes the `final_answer` tool's INPUT, and
  the step returns the object it was called with — never the SDK's
  `Output.object` grammar over the loop, which forbids all free text and
  made Sonnet 5.5 mark time with `true` / `echo done` tool calls until the
  step cap; the grammar is used only for the forced final-answer turn — one
  request on the loop's own `system` and `tools`, their `execute` removed,
  the model told not to call them: under preserved thinking a replayed
  thinking block is bound to system + tools + the messages before it, and
  the tools head the prompt cache, so the salvage turn must not drop them),
  or the final assistant text. A no-op loop guard runs in every mode: after
  three consecutive steps that are one identical tool call with an
  identical result, the next step offers only `final_answer` (no tools in
  text mode). A `final_answer` call that is refused goes back to the model
  as the tool's error, and the model answers again: input that is not JSON
  (the SDK refuses it) or, in schema mode, a missing required field
  (`missingRequired`). A model step with a refused `final_answer` answers
  nothing, whatever else it called (`finalAnswerOf`): another `final_answer`
  in the same step that ran does not end the run, and with `stream: true`
  its `text` is not sent as `reply.delta` when it starts after the refusal.
  With `stream` off, the step (not a sub-agent) still writes ONE
  `reply.delta` per answer, with empty `text`, as its text begins
  (`createReplyTap`'s `startsOnly`): the mark that the reply is being
  written, which a conversation turn's `doing` reads (src/turn-doing.ts).
  With no steps left, the forced final-answer turn answers. (2026-11-21: one
  orchestrator step held the real answer, refused for malformed JSON, and a
  second call `{ text: "x" }`, which ran: a person was sent "x".)
  When even the forced turn produces no object — a REFUSAL, where the model
  declines in prose under the output grammar and emits no parseable JSON
  (`forced.output` rejects; caught, not a step failure) — schema mode relays
  the model's last text as the answer rather than failing the run with the
  words lost: `answerFromText` puts the text in a free string field named
  like a reply (`text`, `answer`, `summary`, …; a required one first, never
  an enum) and fills the other required fields with minimal valid values,
  and the output is marked `recoveredFromText: true`. This mirrors free-text
  mode, which already returns the last assistant text with a note. The hard
  "no structured answer" failure remains when there is no model text at all
  (a genuinely empty response); when the forced turn's text is an object
  that would not parse (cut off at max_tokens: half the JSON, never a reply);
  and when the schema has no reply-named field, as browser-captcha's has
  none: a schema read by code (a `status` enum, a verdict) would take prose
  in the wrong field for a value. (2026-12-02:
  orchestrator run 1796254182849 — a pentest report it declined — failed with
  "no structured answer … the forced turn produced none" where free-text mode
  would have shown the "I can't help with that".)
  A SCRIPTED turn (`reply`, with `schema`) calls no model: the object is
  the answer, committed to the `session` as a `final_answer` call and its
  result after `prompt` (the thread's first turn freezes this step's
  `system`; the line records the resolved provider, model and route plus
  `scripted: true` and no `cacheAt`, so the next turn replays it as any other
  without advancing conversation cache timers), and returned as `object` with no
  usage. strut's prepared turns (`conversation/start`,
  plans/package-seams.md §7) answer "On it." this way.
  On real non-ACP turns, the step captures the start time of the last model
  call (across the loop, compaction, nudge, and forced final-answer calls) as
  `SessionTurn.cacheAt`, and `flowCacheTtl` / `flowCacheTtlMs(flow, model)`
  resolve a workflow's guaranteed prompt-cache TTL per provider and model via
  `promptCachePolicy` (Anthropic 5m/1h, OpenAI GPT-5.6+ 30m, undefined for
  best-effort/no-cache/ACP).
  Provider-direct via aieo
  (anthropic|openai|google|openrouter|xai — inferred from the model
  name, which may be an alias like `sonnet`/`grok` or slash format like
  `openrouter/moonshotai/kimi-k2.6`), lazy-loaded; needs the provider
  key in env + `git`/`rg` on PATH. Returns
  `{ result, object?, steps, usage, cost }` (+ `session` when it continued
  one — see "Agent sessions"). `reasoning` (the AI SDK's provider-neutral
  setting; anthropic maps it to `effort`) defaults to `medium` — anthropic's
  own default is `high`, and a long agent's time is mostly thinking (swarm38,
  2026-10-07: a research job spent 26 of its 27 minutes generating, ~170k of
  203k output tokens thinking). Every model call of the step sends it —
  loop, nudge, forced answer, summarizer — so they share one cache. The full session — system
  prompt, task prompt (with the cwd preamble the model saw), every
  generated turn, as AI SDK model messages — is ALWAYS recorded on the
  step's `step.end` event as `messages` (`buildSession` + `withMessages`,
  the marker the runner lifts; a sub-agent's rides on its tool-call
  `step.end` the same way), so every agent transcript is in the run log:
  over HTTP, `GET …/runs/:runId/events` (and the SSE `/stream`) replace
  it with a `transcript` link, `GET …/runs/:runId/transcripts/<step path>`,
  which serves the bare `messages` array — sessions run to megabytes, and
  the UI's reattach replays the whole log. It is NOT in the output — templates, a parent
  agent's tool result and `run.json` stay slim — and the builder's
  `get_run` strips it. `returnMessages` (default false) additionally puts
  it in the output, for a fork/sub-agent that needs the transcript as
  data. Anything domain-
  specific lives in the CALLER's prompts, not the step (e.g. mcp's
  `/lab` `gitsee-explore-services` wires `clone → agent`).
  - **strut's tools are built in one module** (`src/agent-tools.ts`,
    `grantTools`), shared with `acp/prompt` so the two agents get the same
    ones: the registry steps of `agentTools`, `approve` as proposals, the
    caller's MCP servers and the registered ones, masking and a run event
    per call (below), and the schema-mode `final_answer`
    (`schemaAnswerTool`). The step adds its built-ins around them.
    `agent-tools.test.ts` PINS the list the step sends — names, order,
    descriptions and schemas of every kind of tool — since it heads every
    request and so the prompt cache; a deliberate change updates its hash.
  - **`agentTools` — "tools are steps"** (`buildRegistryTools`). Beyond the
    built-ins, a caller can expose any REGISTRY step-types as extra LLM tools
    via `agentTools: ["gitsee/boot", "gitsee/read-logs", …]`: each step's
    `input` schema becomes the tool schema and its `run` is the executor,
    invoked with the agent's `ctx` (so tool-steps reach `ctx.services`).
    The tool's description is the step's `description`, and its fields'
    `.describe()` text goes with it. Every tool goes out with every call, so
    a step that is a tool keeps that text short: what it does, when to pick
    it over a sibling, and the rules a model must not break. How it works
    goes in comments and docs, and instructions on Concept pages. A job's
    93 step tools were 64,000 tokens a call before their text was cut to
    42,000 (2026-12-29); the rest is schema structure. A step's YAML example
    goes in `example`: a lookup of the step returns it (`meta/get-step`, the
    chat builder's `get_step`), and a tool leaves it out.
    Resolved through the runner-populated **`ctx.registry`** (see Key
    concepts) — keeps the AI-SDK loop in the step rather than promoting `agent`
    to a container step. Merged ON TOP of the built-ins (not subject to
    `toolFilter`); unknown types are skipped. Work by people is the package's that answers
    the `human` step (src/human-provider.ts, docs/tasks.md): it is read and
    changed by the steps that package's Concept page names, run by name
    (`meta/run-step`, docs/builder.md). This is what lets mcp's `/lab`
    `gitsee-setup-and-run` drive a QA harness (boot/browser/observe/assess) as
    the core `agent` instead of a forked loop.
    A tool-step the model must SEE — a `browser/screenshot` step's frame —
    marks its output with `withMedia(output, [{ mediaType, data }])` (the
    third marker, beside `withAccessedNodes` and `withMessages`; `mediaOf`
    reads it): `buildRegistryTools` sets the tool's `toModelOutput`
    (`registryToolModelOutput`), so the model gets the output as JSON text
    plus one file part per entry, while templates, the event log and
    `run.json` see only the plain output (non-enumerable; `maskDeep` carries
    it). The recorded session (`step.end.messages`, the transcript endpoint)
    keeps what the model saw, file parts included. What the model reads
    of any tool-step's result is capped where it is made, at the cap
    `bash` gets (`capToolOutput`, the builder's: each string, then the
    whole result, long arrays kept head + tail with a `{ omitted, from, to
    }` gap; file parts left whole): before 2026-11-02 nothing bounded it
    but the 8 MB output cap. On a chat-completions
    model (`openai.chat`: xai and google routed through the gateway; `tinker.chat`) the
    AI SDK would send a tool result as one string, the image as base64 text,
    so `resolveModel` wraps that model to move the images to a user message
    right after the results (`moveToolResultImages`, `src/llm.ts`) — what
    is sent, never what is stored.
    Entries may be **glob patterns** (`expandAgentTools`): `"jarvis/*"` grants
    every registry step in that namespace (matches sorted, deduped; a pattern
    matching nothing warns). `"agent"` itself is grantable — that's the
    sub-agent primitive: recursion depth is controlled by whether the child's
    own `agentTools` list includes `"agent"` again, not by a numeric cap.
    The model writes a sub-agent's config, so it is held to its parent
    (`holdSubAgent`): an `agentTools` entry the parent does not hold is
    refused, and every step the parent asks before running (`approve`) that
    the sub-agent holds is added to the sub-agent's own `approve`.
    **`approve` holds `meta/run-step` too**: every tool call's context
    carries the types the agent asks before running (`ctx.gated`, its
    expanded `approve` with its parent agent's — a sub-agent runs on its
    parent's tool context, so it is held whatever it holds; set under an
    app too, where the gated tools are left out), and `meta/run-step`
    refuses one, by its bare type (a pin is the same step) or its name
    inside the agent's package, telling the model to call the tool, which
    proposes. Else a package's gated step (strut-gmail's `send`), which
    does not refuse for itself outside `ctx.proposal` as strut's own gated
    steps do, would run through it with no card. A type `approve` names
    that is NOT among the agent's tools (`ctx.asks`, with its parent's) is
    PROPOSED by `meta/run-step` instead, as a step that declares `approver`
    is: an agent whose `tools` leave out a gated step (the job with a
    smaller toolset, the rest reached by search) still waits for the person
    before it runs, and `knowledge/edit-page`, which has no `approver` of
    its own, never writes a page with no card. Under an app, where no card
    shows, those are refused as the gated tools are. Building is untouched: a
    workflow that holds the step publishes and runs as written. Not
    covered: a one-step workflow the agent writes and runs, and step code
    that calls the same API itself — only `builder.reach` stops those.
    **A tool-step can end the turn**: an output marked `withStop(output)`
    (core.ts, the fourth marker — a device that has not answered, an
    approval waiting on a person) stops the loop after that tool round —
    never a nudge back into it — and one answer turn follows on the loop's
    own prefix with every tool inert (the forced final-answer turn's
    request, its own prompt), so the model says what it is waiting for and
    nothing more runs (a nudge's loop stops the same way; a stream severed
    after the stop is not resumed). A marker, not a field: the model sees
    the plain output, and a step's own `stop` field means nothing. A
    sub-agent's stop ends only its own turn. The output
    gains `stopped: { tool }`. With `toolFilter: ['none']` the step needs
    neither `git` nor `rg` (only the built-ins use them).
  - **The caller's MCP servers are tools too** (`mcp`, default `true`;
    `connectMcpTools`, src/mcp-servers.ts). A run launched with `POST …/run
    { mcp }` hands every agent step its caller's servers as `ctx.mcp`; the
    step connects one client per server when it starts (inside the same
    `try` as the web tools, closed in its `finally`), adds their tools as
    `<server>_<tool>` after everything else in name order (the tool list is
    part of the cached prefix), not subject to `toolFilter`, masked of the
    credentials (`wrapToolsWithMask`) and emitting a run event per call like
    any tool. A tool whose name another tool holds is skipped; a server that
    cannot be reached, refuses the credential or does not answer in 15 s is
    skipped with a warning — the turn goes on without it. A call that fails
    is an `Error:` text the model reads; a result is capped like `bash`'s,
    and an image rides as `withMedia`. `mcp: false` keeps an agent (a judge,
    a narrow researcher) and everything it launches through its tools off
    them.
  - **SSH keys the shell uses but never holds** (`sshKeys`, default `[]`;
    src/ssh-agent.ts). Secret names, each an Ed25519 private key in PKCS#8
    PEM (what `ssh/keygen` makes, docs/steps.md). With any, the step serves
    an SSH agent IN ITS OWN PROCESS on a unix socket in a fresh 0700 temp
    directory, closed by `ctx.onRunEnd`, and `bash` gets `SSH_AUTH_SOCK`:
    `ssh`, `scp`, `rsync` and `git` over ssh log in through it. Not
    `secretsEnv`: ssh reads a key only from a file or an agent, so a key in
    the environment means a key file the shell wrote, and a shell that can
    read it can send it away. Through the agent the shell can USE a key
    while the run lasts and never copy it. It lists and signs, nothing else
    (adding, removing, locking, extensions answer failure). The names are
    resolved at every request, so a key `ssh/keygen` stores mid-turn signs
    at once, and the bash tool's note (part of the cached prefix) says the
    same thing whether a key is stored yet or not. A value that is no key
    strut can load is skipped. Not on Windows. The `job` workflow sets
    `sshKeys: [SSH_KEY]`. Verified 2026-11-19 against OpenSSH 10.3 (`ssh`
    into a local `sshd`) and the image's 9.2 (`ssh-add -L`, `ssh-keygen -Y
    sign`). In container mode the socket is in the run's socket folder,
    `<dataDir>/sandboxes/<run>/ssh-<8 hex>.sock`, which the run's sandbox
    mounts, handed to the sandbox's user: `ssh` in the sandbox signs with
    the person's key and no key file is ever in it (docs/agent-launcher.md;
    not on Docker Desktop for Mac, which can't carry the socket).
  - **Every tool call emits a nested run event** (`wrapToolsWithEmit`, applied
    to built-ins AND `agentTools` with one shared counter): a
    `step.start`/`step.end` (or `step.error`) at `<agentPath>/NNN-<tool>` with
    `stepType: "tool:<name>"`, I/O truncated for the log. So the otherwise
    opaque agent loop is **visible in the events panel / run drill-down** —
    each iteration's tool calls show in order. No-op without a runner `ctx`
    (in-code/test); skips `final_answer` + provider-executed tools (no
    `execute`). `agent.run` now consumes `ctx` (registry + emit).
  - **On a job's turn, strut tells the agent about its checklist**
    (`trackChecklist`, over the whole tool set). Only when the run has a
    job and the agent holds `job/status`, and never in a sub-agent: the
    card's list is the turn's own. Two notes, each a user-turn message that
    starts `[checklist]` (a notice in the transcript, kit's
    `NOTICE_PREFIXES`): right after the turn's message, to set the steps out
    with `job_status` before any other tool; and after `CHECKLIST_EVERY` (10)
    tool calls with no status call, the list as the person sees it ("done: …
    · doing: … · todo: …") or that they see none. The reminder comes again at
    20, 40, … quiet calls, so a turn that ignores it hears less of it; a
    status call starts the count over (one in the same round as the due call
    cancels it), and a list whose steps are all done gets nothing. A due
    reminder is a stop condition of the main loop: the loop stops after that
    step's tool results, the note goes into the record (after a summary, when
    the same stop compacts), and the loop goes on, like a compaction. The
    tools' results are never touched, and nothing sent earlier changes.
    Where it is said is the point. The job prompt's sentence and the step's
    description got a first call in one of three Pod Setup turns
    (2026-11-23). A line at the end of a tool's result (strut#862) was read
    and ignored at calls 10 and 20 (2026-11-24): a model takes a tool's
    result as data, never as instructions. After the results, in the user's
    turn, is the end of the request, where an instruction moves the model
    most; Claude Code keeps its to-do list current the same way. A user turn
    and not a mid-conversation `role: "system"` message: the gateway rewrites
    every request and every provider takes a user turn, which strut already
    sends mid-turn (the stream-error nudge, a compaction), while a system
    message would also need `allowSystemInMessages` on every call. Tests:
    `steps/core/agent-checklist.test.ts`, one of them a turn against a
    stand-in provider that checks every request begins with the one before.
  - **A `bash` command starts the run's way.** `bash`, and the `rg`,
    `stakgraph` and `git ls-files` the search tools run, start through the
    run's `ctx.startProgram` (`shell.ts` `StartProgram`; docs/engine.md
    "Shell"), `startLocal` when the run has none: never a step config's
    choice. In container mode that is the run's own sandbox, and a `cwd`
    outside its folders (the run's, its job's) fails the step at once:
    `input.cwd` naming a host's own checkout is refused (§2.3). The edit
    tool stays strut's code, on the same folder, and there it does not reach
    strut's temp folder: `bash` has its sandbox's own `/tmp`, so a path
    under strut's is refused (`escapes the working directory`) and a
    scratch file goes in the working dir or through `bash`. `file_summary` is offered
    when `stakgraph` is on strut's `PATH`, not the sandbox's (the same image
    on a box).
  - **A `bash` command is one unit of run control.** The tool runs the line
    through `runShellProcess` (`shell.ts`: `runProcess` under the platform
    shell — its own PROCESS GROUP) and watches `ctx.control.state` while it
    runs: a cancel SIGTERMs the group at once (SIGKILL 2 s later), the exec
    step's treatment, and the loop's next `prepareStep` checkpoint raises the
    `CancelledError`. `bashTimeoutMs` (default 5 min) SIGKILLs the group and
    the tool result names it; the tool description tells the model the
    budget, so a dev server or a browser behind `| tail` goes to the
    background. Before this a cancel waited out the command's 10-minute cap
    (2026-09-30, swarm38: a `chrome --screenshot … | tail` that never
    returned). What a command leaves running in its process group once it
    has returned is killed when the RUN ends (`runProcess` hands over the
    program through `onLeftover` only when something is still running; the
    step kills them from `ctx.onRunEnd`), so a backgrounded server or browser never
    outlives its run — on swarm38 (2026-10-01) the headless Chromes job runs
    left behind put the repo2graph container at 12 GB.
  - **A cancel cuts off the model call in flight.** The step watches
    `ctx.control.state` (every 100 ms, as the `bash` tool does) and aborts
    one `AbortController` the moment the run turns cancelling. Its signal
    goes with every model call of the turn: the loop's `stream`, the
    compaction's `summarize`, the nudge and the forced final answer. After
    each, the step calls `ctx.control.checkpoint()`, so it ends with the
    `CancelledError` (`status: "cancelled"`), never a stream error or a
    retry. A pause aborts nothing: the call in flight finishes. A turn that
    has its answer when the cancel lands is dropped too: `finish`
    checkpoints before it commits, so a cancelled turn never reaches the
    session store and its output is not kept. Before 2026-12-04
    (strut#1037) a cancel waited for the call in flight to end. A TOOL
    still running when the cancel lands is waited for, up to 5 s
    (`settleTools`, src/agent-tools.ts), before the step ends: since ai
    7.0.130 the SDK ends the stream on abort without waiting for it, and
    without the wait a killed command's "Command cancelled" event came
    after the step's own end.
  - **A stream that ends in an error fails the step** (`streamFailure` +
    `streamError`). The step reads `result.stream`, never `consumeStream`:
    the SDK reports a request the provider REFUSED (a 400 on a later step)
    and a throw out of `prepareStep` (a cancel) as an `error` PART on a
    stream that then closes normally, and `steps` resolves with what was
    banked — which reads exactly like a model that stopped, so the step
    used to nudge, force a final answer and return one. A connection fault
    (`isTransientStreamError`) is still resumed from the banked
    conversation, up to 5 times. Anything else throws `AgentStreamError`,
    `agent failed after N step(s) on <provider/model>[ through the gateway]:
    <message> (HTTP <status>: <body>)` — in the MESSAGE, because a run log
    records nothing else of an error; the model is named because the SDK's
    words name its client ("OpenAI stream failed" for Gemini through the
    gateway, 2026-12-07) — and a
    cancel is rethrown as it is (`status: "cancelled"`). The nudge and the
    forced final answer are salvage and still give up quietly on a
    connection fault; a refusal or a cancel there fails the step too, since
    the next fallback would send the refused conversation again. With a
    `session`, nothing is committed.
  - **A turn a restart cut off goes on from its last finished step**
    (`bankedTurn`, `restartNote`). A restart (an update, the nightly
    backup) kills the process, and boot's auto-resume runs the step it died
    in again. Before 2026-12-04 that ran the whole turn again, and with it
    every tool call the turn had made: model cost, and side effects such as
    a comment posted twice or a second push. So the turn banks itself as it
    goes in the step's own records (`ctx.records`: a file beside the run
    log, `<run>/steps/<encoded path>.jsonl`, `RunStore.appendStepRecord`,
    served by nothing), one line each:
    - `{ start }`, before the first model call:
      `{ id, thread, lead, prompt, messages, told }`. That is the thread's
      length, a compaction at open, the task's text as sent (the cwd
      preamble and the proposal lines change while the turn works; its
      files are the run's, read again), the checklist's first note, and the
      proposals it told.
    - `{ step: k, … }`, as model step k ends, in `onStepEnd`, which the SDK
      awaits before its next call. It holds the messages the record gained
      since: the step's assistant message and tool results, and any note the
      loop put before them. It also holds the totals: steps, usage, cost,
      context, the tool-call counter, compactions, and the tool that ended
      the turn, if one did.
    - `{ call: k, tool, input }`, as each call of step k starts, before it
      runs.

    The step drops its records when the turn ends, answered, failed or
    cancelled. Its `step.end.messages` is the record from then on, so no
    message is kept twice. The run log gets one marker, `<path>#turn/0`
    `{ id }`, the per-step journal job/start's launch record uses: a durable
    resume hands it back as `ctx.journal`, and "re-run from here" or a
    changed upstream step drops it, so records it doesn't name are not
    continued.
    A resume whose records match the marker, for a thread still the length
    it was, rebuilds the turn from them. It skips the compaction at open and
    the second checklist note, and the totals carry on. The call counter
    goes on from the last banked step, so a call made again gets the number
    the cut one had and job_start finds the job it started (`launchOnce`).
    The step then adds one `[restart-notification]` user turn, and the loop
    goes on. A turn a tool had ended (`withStop`) goes straight to its
    answer turn, so it does not ask again.
    **History stays append-only**: the request is the one the cut turn
    would have sent next, byte for byte (thinking blocks replayed as
    banked), with the note after it. The cut step's output was never sent
    back to the model.
    **A call cut halfway is never run again.** The step it was in is not
    banked: a call can't be sent without its assistant message and its
    result. So that step's calls (in flight, or finished in a step that
    never ended) are named in the note with their input, and the model
    checks whether each took effect, as the builder chat's restart notice
    asks.
    A turn whose thread another turn moved on starts over, as before. The
    session commits the turn once, note included. A sub-agent banks
    nothing: its parent's note names its call. A store without step records
    (a host's own `RunStore`) gives none, and the turn starts over. The
    builder's run view leaves the marker out. Tests:
    `steps/core/agent-resume.test.ts`, and the store's in
    `storage-conformance.test.ts`.

- **An ACP agent gets strut's tools over MCP** (`acp/prompt`,
  plans/agent-containers.md §8). The step takes `agentTools` and `approve`
  as the `agent` step does and builds the same tools with its run's
  context (`grantTools`), the run's MCP servers (`ctx.mcp`) among them;
  with `schema`, the reply's shape is the `final_answer` tool. It serves
  them for the TURN at a door of their own (`ctx.services.turnDoors`,
  `src/turn-doors.ts`): `POST /mcp/turns/<id>` (specs/API.md §11.4),
  opened by a token minted for that turn (`turnToken`, an HMAC like the
  file token, docs/security.md) and closed when the turn ends, after which
  the token opens nothing; no other route takes it. `session/new` and
  `session/load` hand the agent `mcpServers: [{ type: "http", name:
  "strut", url, headers }]`, but only an agent that says it takes HTTP MCP
  servers (`initialize` → `agentCapabilities.mcpCapabilities.http`): any
  other gets none, and the step warns. The agent's `mode` never refuses one
  of them: strut gates its own tools (the grants, `approve`), so a
  `session/request_permission` that names one (`strutToolOf`: Claude Code's
  adapter asks as `mcp__strut__<tool>`, kind "other", which `edit` mode
  would refuse) is allowed, and another server's tool is judged by the mode
  as before. The tools run in strut, as the run's
  person, exactly as strut's agent's: a gated call records a proposal, a
  call is a run event at `<path>/NNN-<tool>` (one counter with the agent's
  own tool calls and prose, so a call shows twice: the agent's tool call,
  and strut's step run inside it), a result is capped at 100,000 chars
  (about the 25,000 tokens Claude Code takes from one MCP tool). `object`
  is what the agent LAST called `final_answer` with; without a call, the
  step returns `text` as before. A turn with no grant, no MCP server and no
  `schema` serves nothing. The door's URL is on the address `listen()`
  bound (loopback for every interface: the agent runs on this machine),
  else `STRUT_PUBLIC_URL`; with neither, none opens. An agent in a run's
  sandbox (below) is handed the address a sandbox reaches strut at
  instead, since loopback there is the sandbox: `STRUT_SANDBOX_STRUT_URL`,
  else `http://host.docker.internal:<port>` (`sandboxListenBase`, Docker
  Desktop's name for the host, which reaches its loopback too), else
  `STRUT_PUBLIC_URL`. Not for an ACP agent:
  the checklist notes and the withStop marker, which act on strut's own
  loop. `mcp: false` leaves the run's MCP servers out, as the `agent`
  step's does. Tests: `src/steps/lib/acp/tools.test.ts` (a stand-in agent
  calls the tools over HTTP).

- **An ACP agent its person is not signed in to** (`acp/prompt`,
  src/steps/lib/acp/_sign-in.ts). The agent owns its login, as in Zed and
  T3 Code: strut never runs a sign-in and never handles a credential. ACP's
  `auth_required` (JSON-RPC -32000, `AcpError.code`, `AUTH_REQUIRED`) on
  session/new, session/load or session/prompt fails the turn with
  `SignInRequired`, whose message is `sign_in: <title> is not signed in.
  Run `<command>` in a terminal, then try again.` (with no command: `Sign
  in to it (<method names>), then try again.`), and which carries `agent`,
  `title`, `methods` ({ id, name, command? }) and `command`. A load refused
  that way fails the turn too, so the thread is not swapped for a new one;
  a failed turn commits no turn line, and the next turn after the person
  signs in starts the agent afresh, which reads its login again.
  `initialize` sends `clientCapabilities.auth.terminal: true`, so an agent
  lists the sign-ins a person runs in a terminal: a `type: "terminal"`
  method is the agent's own command line plus its `args` (and `env`),
  which is that method's `command`. The command shown: the preset's own
  CLI sign-in when that program is on the agent's PATH (the step's `env`
  PATH, else the boot PATH) — `claude auth login`, `codex login`,
  `agy login` — else the first terminal method's; in a sandbox none, since
  the person runs nothing there. When the `npx` that would run is one strut carries in its
  own folder (Jamie's `node/bin`, for a Mac without Node), the person's
  terminal has neither it nor `node`, so a terminal method's command puts
  that folder last on its PATH: `PATH="$PATH":<folder> npx …`. The title: the preset's (`AGENT_TITLES`, also acp/agents'),
  else the agent's `agentInfo.title`, else its program's name. Jamie shows
  it as a card with Try again (docs/apps.md, `strut/jamie`). What the
  pinned adapters do with no login (checked 2026-12-08, a scratch HOME):
  Claude Code's lists "Claude Subscription" (`--cli auth login --claudeai`)
  and "Anthropic Console" (`--cli auth login --console`), both terminal,
  only to a client that runs terminal sign-ins (none otherwise); its
  session/new succeeds and session/prompt answers -32000. Codex's lists
  "API Key" (the client hands it a key) and "ChatGPT" (on `authenticate`
  it opens the browser itself and waits), no terminal one; its session/new
  answers -32000, and its own `login` runs `codex`. Antigravity's
  (`agy acp` 1.6.2, checked 2026-12-28) lists "Continue with Google",
  "Gemini API key", "Gemini Enterprise Agent Platform" and a terminal one,
  "Log in from the terminal" (`agy acp --login`, which has the person paste
  a code; `agy login` opens the browser); its session/new answers -32000.
  It is the way to Gemini on a personal Google account: Google ended Gemini
  CLI's sign-in for those on 2026-06-18, which leaves that one to Code
  Assist licences, paid API keys and Vertex AI. Its installer puts `agy` in
  `~/.local/bin` and adds that to `.zshrc`. strut calls no
  `authenticate`: an in-app sign-in for an agent that runs its own (Codex's
  ChatGPT) would need a step that starts the agent just to sign in, on the
  person's own machine only, held open while they finish in the browser.
  Tests: `src/steps/lib/acp/prompt.test.ts` (the stand-in signed out on
  session/prompt, session/new and session/load; the command to show, run
  in a shell without Node) and
  `tools.test.ts` (an orchestrator turn fails `sign_in:` and commits
  nothing; signed in, the same message goes through).

- **An ACP agent's model** (`acp/prompt`'s `model`, `acp/models`,
  src/steps/lib/acp/_models.ts). The models are the agent's login's, so
  strut reads them from the agent. What a session/new or session/load
  answer says: a `configOptions` select whose `category` is "model"
  (ACP's session config options), set with session/set_config_option,
  whose answer is the options after; else the older `models`
  (`availableModels`, `currentModelId`), set with session/set_model.
  Checked 2026-12-08 on the pinned adapters: Claude Code's has only the
  option (it answers session/set_model "Method not found"), lists its own
  `default` first ("Default (recommended)", its description the model it
  stands for, "Opus 5.5"), and starts on what the person set in Claude
  Code (`sonnet` with `"model": "sonnet"` in its settings); Codex's sends
  both, and its option's values are model ids. `model` (by id) is set
  before the prompt when the agent offers it, and ignored when it doesn't,
  so a pick the agent dropped runs on its default. The turn follows a
  `config_option_update` the agent sends during the turn. The output's
  `model: { id, name }` is what the session was on at the end, as the
  agent said: `name` is the option's, and for an agent's own `default`
  the model its description names; absent when the agent names none.
  `acp/models { agent }` lists what a person picks from (`{ models: [{ id,
  name }] }`, the agent's own `default` left out: a turn that names no
  model runs on what the agent is set to): it starts a PRESET (never a
  command line: an app's page asks) where acp/agents says it runs on this
  machine, asks for a session in `<dataDir>/acp/models/` with no prompt,
  and stops it; kept per agent for an hour in the process, a read that
  failed (not signed in, no answer in 30 s) not kept. In container mode,
  and on a shared server in local mode, it is empty. Jamie's composer
  offers them under each agent (docs/apps.md); the conversation's details
  line names the model the turn ran on (docs/jobs.md, a conversation's
  coding agent). Tests: `src/steps/lib/acp/prompt.test.ts` (the stand-in
  in both shapes, a group of options, a model not offered, a change during
  the turn, the read and what is kept) and `tools.test.ts` (an
  orchestrator turn on a picked model and on the default, a later turn's
  pick, a wake on the anchor turn's).

- **An ACP agent in a run's sandbox** (container mode,
  plans/agent-containers.md §4, §6). When the run has a sandbox
  (`ctx.sandbox`), `acp/prompt` starts the agent there, through the run's
  `startProgram` as always:
  - **The command.** A pinned preset (claude, codex, gemini, opencode)
    starts from the agent programs volume,
    `/opt/agents/node_modules/.bin/<bin>` (`sandboxCommand`,
    src/agent-launcher/agents.ts), which the launcher fills on the first
    agent start (docs/agent-launcher.md "The agent programs"). goose and
    antigravity have no npm package, so a sandbox has neither: refused
    before anything starts. A command line runs as it is, in the sandbox.
  - **The login: a gateway grant.** `ctx.services.llm.grant({ name: <the
    step's path>, hours: 12 })`, billed to the run's person (the runner
    binds `llm` to the run's principal and job budget). Its variables
    (`ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*` on the gateway's routes) go on
    top of the step's `env`, in the agent's variables alone, and the grant
    is revoked when the turn ends, however it ends. No `llm` on the bag, or
    a grant that answers null (no person, none of theirs on file):
    `no_login:`, and the agent never starts. A person's own login (§7) is
    not built, so a box without the Mothership's grants runs no ACP agent in
    a sandbox.
  - **The door** is on the address a sandbox reaches strut at (above).

  In `local` mode nothing changes: no grant, the person's own install and
  login. Tests: `src/steps/lib/acp/tools.test.ts` (the command, the grant's
  variables, its revoke on a failed turn, `no_login:`, the door's address,
  goose refused), and `src/agent-launcher/runs.live.test.ts` (a stand-in
  agent's turn in a real sandbox, reaching its door from there).

- **Any agent turn on an ACP agent** (`agent` on the `agent` step,
  plans/agent-containers.md §9.1). Set, it names a coding agent as
  acp/prompt's `agent` does (a preset, or any ACP command line), and the
  step hands it the turn through acp/prompt's own `run`, before resolving
  a model: one turn's code for both. Carried over: `prompt`, `attachments`
  (the files on the prompt, picked as for strut's own agent and sent as
  acp/prompt sends them, below), `agentTools`, `approve`, `mcp`, `schema`
  (as `final_answer`; `object` is its last call's input), `session`, the
  working directory, `model` (one the agent offers, set as acp/prompt sets
  it, "An ACP agent's model" above; a workflow hands an agent its own pick,
  never strut's `params.model`) and
  `mode` (plan | edit | auto, as acp/prompt's, default edit; strut's own
  agent has no use for it). `system` is acp/prompt's `system`: an
  agent that takes a system prompt (Claude's adapter advertises
  `sessionCapabilities.systemPrompt`, an unstable field from an ACP RFD)
  gets it as its own, appended to its built-in one, on every turn, since
  the agent process starts afresh each turn and keeps none; it is the
  thread's FIRST `system`, kept in acp/prompt's session record, as strut's
  own agent replays its first. Any other agent has it head the thread's
  first message, and later turns don't send it. Ignored, as strut's own loop's:
  `maxSteps`, `cacheTtl`, `toolFilter`, `reasoning`, `retain`, `stream`,
  `bashTimeoutMs`, `provider`, `finalAnswer`, `returnMessages`. Not
  passed: `secretsEnv`, since strut can't mask a secret out of what the
  agent's own shell prints before its model reads it (the agent can still
  use a secret through a strut tool), and `sshKeys`. Each of those the
  step was given (anything but its default) is named in one `note` event,
  `<path>/000-note`, before the turn's own events. The output is
  acp/prompt's (`text`, `object?`, `stopReason`, `artifacts`, `denied`,
  `ask?`, `toolCalls`, `cost?`, `model?`) with `result` (the object's JSON, else the
  text) and `session: { id }` as the step's own, so a workflow reads one
  step either way; no `usage`. With `session`, the turn holds strut's
  thread of that name, as strut's own agent does (a second turn on it is
  `session_busy:`), and one that succeeds commits a turn line with no
  messages (`provider: "acp"`, `model` the agent, `wake`, `tags`, `exchange`, `job`,
  the launch's files): the agent keeps the conversation, and the line is
  what strut reads of a thread's turns: the wake's anchor and cap
  (docs/jobs.md "ONE WAKE"), the Recent Work hash, the job's threads,
  and the files of its earlier turns, which the agent's tools may hand on
  after this run's (job/start's `attachments`; acp/prompt adds them to
  its tools' context from strut's thread of its `session`, as strut's own
  agent does, src/session-store.ts `threadAttachments`) but which do not
  go on the prompt again: the agent's own thread has them. The thread is
  told what strut's own agent is told: the decisions on its proposals not
  yet told, as `[proposal-result]` lines before the prompt (a line the
  prompt already carries left out), stamped told once the turn commits
  (2026-12-16: a job on Claude never heard that the peer check it proposed
  was applied, and proposed it again). Without a `final_answer` call
  there is no `object`, so a workflow that reads one falls back to `text`
  (job.yaml, orchestrator.yaml, builder.yaml; tools.test.ts runs the
  orchestrator's and the builder's on a stand-in that answers in text).
  `openSession` skips such lines when a later turn on strut's own agent
  checks the thread (gateway or direct, a full window). A scripted turn
  (`reply`) calls no agent: it returns the reply and commits nothing. A sub-agent (the step
  called as a tool) cannot take `agent`: the model would be choosing a
  command line strut runs. The step never reads the launch's input itself:
  a workflow passes it, as job.yaml, orchestrator.yaml and builder.yaml do
  with `agent: "{{ input.agent }}"` (docs/jobs.md). The run's events are
  the record of such a turn (its tool calls and prose), not a model
  transcript. A job's next turn that strut launches (`job/continue`, a
  follow-up, a PR fix) keeps the agent (`CARRIED_INPUTS`, docs/jobs.md),
  a job the turn starts runs on its agent and the model picked for it too,
  through its `job_start` tool (acp/prompt sets `ctx.acpAgent` on its
  tools, and `ctx.acpModel` when the turn has a `model`; `grantTools`
  clears both, so a sub-agent's tools are strut's own) or its reply's
  `start` (orchestrator.yaml passes `agent: "{{ input.agent }}"` and
  `model: "{{ input.model }}"` to the job/start step), and a wake runs on
  the agent the person's latest turn ran on. Tests:
  `src/steps/lib/acp/tools.test.ts` (the step against the stand-in agents,
  the job and the orchestrator launched with and without `input.agent`, a
  job continued by a conversation, a file from an earlier turn handed on
  to a job on the agent's own default, and a job an ACP conversation
  starts, by tool and by its reply, on its agent and picked model, waking
  it); `src/job-launch.test.ts` (job/start with and without
  `ctx.acpAgent` and `ctx.acpModel`, on a peer, `agent` and `model` from a
  workflow's step, and either refused from a tool call).

## Files

What each file and folder in this area is, in the order of the tree.

### `src/session-store.ts`

agent sessions (plans/agent-sessions.md): SessionStore iface + FileSessionStore (sessions/<encoded id>/: system.md + messages.jsonl + turns.jsonl — a turn line is the commit; `turns(id)` reads the lines alone; `list({ limit })` reads the newest sessions' turn lines alone, by turns.jsonl's mtime — `newestWritten`, store.ts — and without `limit` all, for the conversation index's one-time build) + MemorySessionStore, idProblem (the id format, shared with git/checkout's `workdir`), and `sessionsCapability` — `ctx.services.sessions`, whose `open` takes the session's in-process lock (`session_busy:`) and whose `turns(id)` reads the turn lines without it (what `context/recent` reads before the agent runs; every per-run view — a peer's, a host's, an app's, a public run's, a branch's — maps the id for `turns` as it does for `open`). A turn line's `tags` are the agent step's `tags` input, kept as given (empty ones dropped) and read by nothing in the step. `threadAttachments(turns)`: the files a thread's turns carried, newest turn first, each with its `runId`: what strut's own agent and acp/prompt add to their tools' context after the run's own

### `src/agent-tools.ts`

strut's tools for an agent, one module for the `agent` step and `acp/prompt`: `grantTools(grants, ctx, { maxChars, onStop?, step? })` → `{ tools, toolCtx, connect }` (the registry steps of `agentTools` with `approve` as proposals and the app rule, capped and stop-tracked; `connect` adds the caller's and the registered MCP servers, masked and emitting); `buildRegistryTools`, `expandAgentTools`, `holdSubAgent`, `registryToolModelOutput`, `wrapToolsWithMask` / `maskDeep`, `wrapToolsWithEmit`, `writerOf`, `toolNameFor`; `schemaAnswerTool`, `SCHEMA_ANSWER_CONTRACT`, `missingRequired`. agent.ts re-exports what its callers import. `agent-tools.test.ts` pins the agent step's tool list

### `src/glimmer-context.ts`

opt-in Glimmer dynamic prompt and toolset assembly from verified, fresh Epistemic Graph context (`assembleGlimmerContext`, `evaluateSubjectCoverage`, `aggregateCoverageStatus`, `scoreTaskRelevance`, `renderGlimmerPromptSection`). Strictly gated behind `glimmerDynamicContext: true` on the `agent` step (and `params.glimmerDynamicContext: false` on `job.yaml`), so default runs do zero extra graph reads and leave existing workflows and Claim/Eval processes untouched. When opted in, walks the target Concept subtree (`PARENT_OF`) strictly outside `namespace = "sealed"`, evaluates verification status and freshness (`epistemic/coverage`-compatible, 7-day default + open `Error` exclusion) via `ClaimsReader`, narrows granted `agentTools` to verified tools (never widening grants), and falls back cleanly to static defaults whenever coverage is missing, stale, or refuted without dropping pinned core Concepts or tools. Tests: `src/glimmer-context.test.ts`

### `src/turn-doors.ts`

a turn's door (plans/agent-containers.md §8): `createTurnDoors(base, sandboxBase?)` → `capability` (`ctx.services.turnDoors.open({ tools, instructions, sandbox? })` → `{ url, headers, close }`, on `sandboxBase` for an agent in a run's sandbox, undefined with no base) and `doorOf(path, authorization)`, what the gate and the route `/mcp/turns/:id` ask: the open door whose path the request names and whose token (`turnToken`, auth.ts) it carries. `listenBase`: loopback for a server on every interface. `sandboxListenBase(port)`: `http://host.docker.internal:<port>`, what a sandbox reaches it at on Docker Desktop

### `src/ssh-agent.ts`

the SSH agent behind the agent step's `sshKeys` (draft-miller-ssh-agent): `serveSshAgent(keys, { dir? })` → `{ socket, close }` (with `dir`, the run's socket folder in container mode, a socket of its own there handed to the sandbox's user; `close` removes the socket and leaves the folder) — REQUEST_IDENTITIES and SIGN_REQUEST over the keys `keys()` gives at each request (Ed25519, `crypto.sign`), FAILURE for every other message, frames over 256 KiB drop the connection; `newSshKey` (Ed25519, PKCS#8 PEM), `loadSshKey` (`ssh_key:` for anything else), `sshPublicKey` (the `authorized_keys` line, comment `strut`, and the `SHA256:` fingerprint), `SSH_KEY_SECRET`. Tests talk to it over the raw protocol and, where OpenSSH is on PATH, through `ssh-add` and `ssh-keygen -Y sign` — async only, since the agent answers on the same event loop

### `src/steps/lib/acp/`

acp/prompt: one turn of a LOCAL coding agent over the Agent Client Protocol (JSON-RPC 2.0, one line per message, over the program's stdin and stdout; _client.ts, no SDK) — the step starts the agent through the run's `ctx.startProgram` (`shell.ts` `StartProgram`, `startLocal` when the run has none; docs/engine.md "Shell") with the step's `env` on top of the shell basics, and `AcpClient` speaks ACP over the `Program` it is handed: it starts nothing, and no step config says where the agent runs. `agent` is a preset (claude and codex through their pinned @agentclientprotocol adapters via npx, at the pins of src/agent-launcher/agents.ts; goose acp, gemini --acp, agy acp (Antigravity), opencode acp, as the person installed them) or any ACP command line; in a run's sandbox a pinned preset starts from the agent programs volume, on a gateway grant ("An ACP agent in a run's sandbox", above); the agent brings its own login, model and tools, and the client advertises no fs or terminal, and `auth.terminal` (it is told the sign-ins a person runs in a terminal; it runs none). An agent the person is not signed in to (ACP's auth_required on session/new, load or prompt) fails the turn `sign_in:` with the command that signs them in (_sign-in.ts `SignInRequired`; "An ACP agent its person is not signed in to", above); _client.ts keeps an answered error's JSON-RPC `code` and `data` (`AcpError`). `session` is strut's name for the thread, mapped to the agent's own session id in <dataDir>/acp/sessions/<id>.json and resumed with session/load (its replayed history is ignored); another agent on the same name starts fresh. `mode` plan | edit | auto: set as the agent's own session mode when it offers a matching id, AND enforced on every session/request_permission by tool kind (plan: read/search/think/fetch; edit: + edit/delete/move; auto: all) — refusals come back as `denied` plus an `ask`, so a host can rerun the turn with more room; a refused switch_mode (an agent leaving plan mode) keeps its `plan`, and the ask leads with it. Each tool call is a step.start/step.end (step.error when it failed) at <path>/NNN-<kind> with stepType tool:<kind> and the ACP toolCallId (step.end's output is { title, input, output } — the final title and input, which adapters fill in after the call starts); each stretch of prose a `message` pair. `agentTools`, `approve` and `schema`: strut's tools and the reply's shape over MCP for the turn ("An ACP agent gets strut's tools over MCP", above); with `session`, the tools' context also holds the files strut's thread of that name carried in earlier turns, after this run's (`threadAttachments`), so job/start can hand one on; and `acpAgent`, the turn's `agent`, and `acpModel`, its `model` when it has one, so a job job/start launches runs on them. `system`: the thread's system prompt — to an agent whose `initialize` says `agentCapabilities.sessionCapabilities.systemPrompt`, `systemPrompt: { mode: "append", content: [text] }` on session/new and on every session/load (the thread's first, kept in the session record as `system`; a record from before that takes the turn's), never on the message; to any other, the head of the thread's first message, before the opening. `opening`: text before the prompt on a thread's first turn (a session the agent starts afresh; every turn without `session`), and again when `openingKey` differs from the one the session record keeps. `model`: one of the models the agent offers, by id, set before the prompt through its model config option or session/set_model (_models.ts, "An ACP agent's model", above), ignored when it doesn't offer it. On a job's turn (and not as an agent's tool) each `plan` update, the agent's to-do list sent whole, is the run's line and checklist on its job (`planUpdate`, src/steps/lib/job/status.ts; docs/jobs.md), as strut's own agent's `job/status` is, one the same as the last not sent again; and the agent is asked to keep one: the message ends with `CHECKLIST_NOTE`, and a preset in `JOB_ENV` starts with its to-do tools on (`claude`: `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, under the step's own env). Output { text, object? (final_answer's last input), session?, stopReason, artifacts (files its edit calls changed, relative to cwd), denied, ask?, toolCalls, cost? (this turn's, from the cumulative usage_update total kept with the session), model? ({ id, name }: what the turn ran on, as the agent last said) }. Cancel sends session/cancel. `mcp` (default true): the run's MCP servers among the tools, as the agent step's. `attachments` (default true): the files after the prompt's text, picked as the agent step's are (the run's launch files, or the run's files it lists, at the same caps; none for the step called as a tool), each a `resource_link` with the `file://` URL of where strut saved it (every ACP agent takes one: Claude's adapter turns it into an `@name` mention its model opens with Claude Code's Read tool), and an image an `image` block (base64) before its link when the agent takes images (`initialize` → `agentCapabilities.promptCapabilities.image`; Claude's does), so its model sees it. A listed file that is not the run's fails the step before the agent starts. The `agent` step runs this step's `run` when it is handed an `agent` ("Any agent turn on an ACP agent", above): that is how a workflow's turn reaches one (docs/jobs.md)

acp/agents: the coding agents a turn can run on here, `{ agents: [{ name, title, available }] }`: each preset of acp/prompt (claude, codex, goose, gemini, antigravity, opencode) with the title a person reads, `available` when it can run for a person here: on one person's own machine (`STRUT_LOCAL_AGENTS=1`, `services.localAgents`, the desktop's default) its program (`npx` for the npx presets) on strut's PATH (`onPath` over the boot PATH), on their own login; in container mode the pinned ones (src/agent-launcher/agents.ts), when the server can grant a turn the gateway (`services.llm`); on a shared server in local mode none, since the agent would run in strut's own container. Whether the person is signed in is the agent's own to say on its first turn: acp/prompt fails it `sign_in:` with the command that signs them in. `onPath` is _path.ts's, shared with acp/prompt's choice of that command; the titles are acp/prompt's `AGENT_TITLES`. Jamie's composer offers the available ones, each with the models acp/models reads, beside Models (docs/jobs.md, a conversation's coding agent).

acp/models: the models one coding agent offers its person, `{ models: [{ id, name }] }`, read from the agent (a preset, where acp/agents says it runs on this machine) off a new session and kept an hour; `readAgentModels(line, { cwd, start?, timeoutMs? })` is the read. _models.ts: `readModels` (an answer's model config option, else its older `models`), `pickModel` (session/set_config_option or session/set_model), `currentModel` (the model a session is on, as a person reads it), `pickable` (what a picker lists). "An ACP agent's model", above.
