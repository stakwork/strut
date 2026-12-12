# Mini Workflow Engine — Spec

A minimal, LLM-friendly workflow engine. Workflows are YAML. Steps are TypeScript files. Runs are persisted to disk as JSONL. Ships with an HTTP API and a web UI.

---

## 1. Goals

- Workflows are YAML files — easy for LLMs and humans to read, edit, and compose.
- Trivially renderable in a visual UI (boxes + nested boxes). Ships with a built-in web UI using system-canvas.
- Steps are TypeScript code (`defineStep()`) — the leaf nodes that actually do things.
- Huge workflows scale via child workflows (`subflow`) — one workflow per file.
- Runs are observable: every step start/end/error is logged to JSONL on disk.
- HTTP API for all operations: publish, run, inspect, manage versions.

---

## 2. File Layout

The engine has two layers: the **engine** (immutable, baked into a Docker image) and the **workspace** (mutable, user content on a persistent volume).

### 2.1 Engine (immutable)

```
src/
  core.ts               # flow(), step(), defineStep(), types
  runner.ts             # execution engine
  expr.ts               # template expression evaluator
  store.ts              # RunStore interface + filesystem implementation
  workspace.ts          # workspace manager (discovery, versioning)
  server.ts             # Hono HTTP API + static file serving
  steps/
    core/               # built-ins, never modified (statically imported)
      http.ts
      if.ts
      loop.ts
      subflow.ts
      log.ts
      llm.ts
      wait.ts
      human.ts          # a person answers: the run waits for them
    lib/                # built-in domain integrations (dynamically imported)
      github/
        fetch-pr.ts
      neo4j/
        query.ts
      slack/
        send-message.ts
    registry.ts         # auto-discovers and registers all step types
web/                    # Preact + system-canvas UI (built to web/dist/)
  src/
    app.tsx             # main app: sidebar, canvas, event log
    api.ts              # typed API client
    flow-to-canvas.ts   # Flow → CanvasData converter for visualization
    styles/
      base.css          # palette, reset, custom properties
      components.css    # shell layout, sidebar, badges, dialog, events
```

### 2.2 Workspace (mutable, persistent volume)

Set via `STRUT_WORKSPACE` env var (default: `./workspace`). This is a mounted volume in Docker.

```
$STRUT_WORKSPACE/
  workflows/
    deploy/
      _metadata.json    # { "active": "v2", "versions": { ... } }
      v1.yaml           # workflow definition
      v2.yaml
      runs/             # runs scoped to this workflow
        1748374800123/  # timestamp-based run ID (ms)
          events.jsonl
          run.json
        1748374856789/
          events.jsonl
          run.json
    poll-and-notify/
      _metadata.json
      v1.yaml
      runs/
  steps/
    custom/             # user/LLM-created steps, generated at runtime
      _metadata.json
      my-scorer.ts
      parse-diff.ts
```

- **`steps/core/`** (engine): built-in control flow and primitives. Frozen — never edited by users or LLMs. Statically imported, so they're always loaded.
- **`steps/lib/`** (engine): built-in domain steps organized by integration/service (e.g. `github/`, `neo4j/`, `slack/`). Shipped with the engine but **dynamically imported** — heavy dependencies (e.g. `@octokit/rest`) are only pulled in when a workflow actually uses the step.
- **`steps/custom/`** (workspace): user-created or LLM-generated steps. An LLM can create a new step by writing a `.ts` file here; it's immediately usable in workflows. Dynamically imported.
- Each workflow lives in its own directory under `workflows/`, with versioned `.yaml` files and a `_metadata.json`.
- Child workflows are referenced by name via the `subflow` step type.

---

## 3. Authoring API

### 3.1 `flow(name, input, steps)`

```ts
import { z } from "zod";
import { flow, step } from "../core";

export default flow("deploy", {
  input: z.object({ service: z.string() }),
  steps: [
    step("kick", "http", { url: "/deploy", method: "POST" }),
    step("done", "log", { message: "deployed {{ input.service }}" }),
  ],
});
```

- `name`: unique workflow name (string).
- `input`: Zod schema for the workflow's input. Required (use `z.object({})` if none).
- `steps`: ordered array of steps. By default, steps run sequentially (each implicitly depends on the previous). Steps with explicit `depends` form a DAG — steps sharing the same dependency run concurrently. Workflow's return value is the **last step's output** (by array order).

### 3.2 `step(id, type, config, options?)`

```ts
step("check", "http", { url: "{{ input.url }}" });
step("fast", "http", { url: "/fast" }, { depends: [] });           // no deps = run immediately
step("merge", "log", { message: "done" }, { depends: ["a", "b"] }); // wait for a & b
```

- `id`: unique within the enclosing `flow` or branch. String, `[a-zA-Z_][a-zA-Z0-9_]*`.
- `type`: a key in the step registry. Type-checked.
- `config`: shape determined by the step's input schema. Type-checked.
- `depends`: optional. `string | string[]`. If omitted, the step implicitly depends on the previous step in the array (sequential). `depends: []` means no dependencies — runs immediately in parallel. `depends: "stepId"` or `depends: ["a", "b"]` waits for those steps.

### 3.3 `defineStep(...)` (authoring a step type)

```ts
// steps/http.ts
import { z } from "zod";
import { defineStep } from "../core";

export default defineStep({
  type: "http",
  input: z.object({
    url: z.string(),
    method: z.enum(["GET", "POST", "PUT", "DELETE"]).default("GET"),
    body: z.any().optional(),
    headers: z.record(z.string()).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const res = await fetch(cfg.url, {
      method: cfg.method,
      body: cfg.body ? JSON.stringify(cfg.body) : undefined,
      headers: cfg.headers,
    });
    return { status: res.status, body: await res.json() };
  },
});
```

Step registry (`steps/index.ts`) imports each step and exposes a typed union; `step()`'s type/config args are inferred from this registry.

---

## 4. Step Type Resolution

Step type names are derived from a file's path relative to its base directory:

- `"http"` → `src/steps/core/http.ts` (engine, static import)
- `"github/fetch-pr"` → `src/steps/lib/github/fetch-pr.ts` (engine, dynamic import)
- `"neo4j/query"` → `src/steps/lib/neo4j/query.ts` (engine, dynamic import)
- `"my-scorer"` → `<workspace>/steps/custom/my-scorer.ts` (workspace, dynamic import)
- `"utils/parse-diff"` → `<workspace>/steps/custom/utils/parse-diff.ts` (workspace, dynamic import)

Resolution order: `core/` → `lib/` → `custom/`. A name in a higher tier cannot shadow a lower one — the registry logs a warning and skips the collision. Names with a `/` are namespaced (typically lib steps); flat names without a `/` are typically core or custom.

The registry auto-discovers `lib/` and `custom/` at startup using dynamic `import()`, so each step's dependencies are only resolved when it is actually loaded. Core steps are statically imported and always present. Adding a file to any directory registers a new step type — no manual wiring needed.

### 4.1 Core Steps

All core steps live in `steps/core/`. These are built-in control flow primitives and basic utilities.

#### 4.1.1 `http`

Config: `{ url, method?, body?, headers? }` (templates allowed in all string fields).
Output: `{ status, body }`.

#### 4.1.2 `log`

Config: `{ message: string, level?: "info"|"warn"|"error" }`.
Output: the resolved message string.

#### 4.1.3 `if`

Config: `{ cond: string /* {{ expr }} */ }`.
Output: the boolean result of evaluating `cond`.

`if` is a **gate**, not a container. Downstream steps branch by declaring
`depends: <if-id>` and `when: true` or `when: false`. A step's `when` must
match the boolean output of the gate it depends on, or the step is skipped.
Skipped steps cascade: a step whose dependencies are **all** skipped is itself
skipped. A step with mixed real and skipped deps (a fan-in) still runs.

```yaml
- id: check
  type: if
  config:
    cond: "{{ input.fast }}"
- id: quick
  type: log
  config: { message: "fast path" }
  depends: check
  when: true
- id: slow
  type: log
  config: { message: "slow path" }
  depends: check
  when: false
- id: done                       # fan-in: runs after whichever branch ran
  type: log
  config: { message: "branch complete" }
  depends: [quick, slow]
```

#### 4.1.4 `loop`

Config:

```ts
{
  until: string,        // {{ expr }} evaluated against the body's last output
  maxIterations: number,
  delayMs?: number,
  body: Step,
}
```

- Iteration N runs `body`. Inside `body`'s config, `{{ $current }}` is the **previous iteration's** output (undefined on iteration 0).
- After each iteration, `until` is evaluated; if true, loop exits.
- If `maxIterations` is reached without `until` becoming true, the loop **fails** (errors the run).
- Output: the **last iteration's** output.

#### 4.1.5 `subflow`

Config: `{ workflow: string, version?: string, input: object }`.

- Looks up the workflow by `workflow` (name) in the workspace and runs it as a child.
- If `version` is omitted, the workflow's active version is used.
- Input must satisfy the child workflow's `input` schema (validated at run).
- Output: that workflow's output (its last step's output).
- Child runs share the parent `runId` and write events into the same `events.jsonl` with a `path` prefix (see §7).
- Subflows reference **published** workflows by name — they are not defined inline.

#### 4.1.6 `llm`

Config:

```ts
{
  prompt: string,       // template string
  schema?: z.ZodSchema, // optional structured output schema
  provider?: string,    // e.g. "anthropic", "openai" — defaults to env
  model?: string,       // override model
}
```

- Calls an LLM with the resolved prompt. If `schema` is provided, uses structured output (e.g. `generateObject`).
- Output: `{ text, usage, cost }` (no schema) or the parsed object plus `usage` and `cost` (with schema; the object's own fields win a name clash).

#### 4.1.6a `image`

Config:

```ts
{
  prompt: string,
  model: string,          // "<provider>/<id>": xai/grok-imagine-image, openai/gpt-image-1-mini,
                          // google/gemini-2.5-flash-image, openrouter/<org>/<model>
  size?: string,          // "1024x1024" — models that take a size
  aspectRatio?: string,   // "16:9" — models that take an aspect ratio
  seed?: number,
  providerOptions?: Record<string, Record<string, unknown>>, // passed through: { openai: { quality: low } }
  name?: string,          // the file's name; default the step's own place in the run
  images?: Array<string | { path: string, name?: string, mediaType?: string }>,
                          // source images to EDIT: files of the run, e.g. "{{ photo.attachments }}"
}
```

- Makes ONE image (the AI SDK's `generateImage`) and writes it where the run's files go: `images/<name>.<ext>` under the run's artifacts, or the job's directory on a job run (as browser screenshots do).
- Output: `{ path, url, mediaType, bytes, model, cost, usage, revisedPrompt? }`. `path` is relative, so a workflow declares the image as a deliverable: `artifacts: [{ id, kind: image, path: "{{ <step>.path }}" }]`.
- `cost` is the call's dollars: what the provider reported (OpenRouter's and a gateway's `usage.cost`, xAI's `cost_in_usd_ticks`), else the model's datasheet price (image tokens, else per image). A model with neither is refused before the call (`image_unpriced:`): a cost is never guessed. It is reported through `withUsage`, so a run's totals and a public run's charge count it.
- With `images` the model EDITS them (`generateImage`'s `prompt: { images, text }`): files of the run, read through `ctx.services.artifacts` like an `agent`'s `attachments` list (a `human` step's `attachments` hands them out), png, jpeg, gif or webp, at most 10, 5 MB each, 100 MB together. A file that is not the run's, or not an image, fails the step before anything is sent; no list draws from the prompt alone. Models that edit: openai `gpt-image-…`, google `gemini-…-image`, xai `grok-imagine-image`, and OpenRouter's image models (`input_references`) directly; through a gateway only openai and google (its `/openai/v1/images/edits`) — an xai or OpenRouter edit there is refused before anything is sent unless the grant allows a direct call. The source images are in the cost (OpenAI's input image tokens; Gemini's input tokens; xAI's and OpenRouter's reported cost).
- Through an `llmAuth` grant (a gateway), image models ride the gateway's OpenAI-compatible route: xai and google named by provider (`xai/…`, `gemini/…`), openai by its bare id, and OpenRouter's as `openrouter-images/<org>/<model>`, the gateway's custom provider on OpenRouter's images API (Bifrost's own openrouter provider has no image generation).
- As an agent's tool (`agentTools`), the model sees a 0.6× copy of the image (`withMedia`).
- `image` spends like `llm` and `agent`: never a page's call, a public tool or an AI-published app's grant.

#### 4.1.7 `pack`

Config: any object. Output: that object, template-resolved. The workflow's
output is its last step's output, so `pack` is how a workflow returns fields
from several steps — and how an `onError` fallback packs an explicit failure
shape instead of killing the run.

```yaml
- id: result
  type: pack
  depends: [fetch, score]
  config:
    repo: "{{ input.repo }}"
    stars: "{{ fetch.body.stargazers_count }}"
    verdict: "{{ score.all_pass ? 'pass' : 'fail' }}"
```

#### 4.1.8 `exec`

Config: `{ cmd, args?, script?, scriptFile?, cwd?, stdin?, env?, secretsEnv?,
timeoutMs?, maxOutputChars?, parseJson?, allowFailure? }`.
Output: `{ code, stdout, stderr, json?, cwd, durationMs, truncated }`.

Runs `cmd` with `args` as a subprocess — no shell, so templated values reach
the program verbatim. `script` writes inline source to a file in the working
dir and appends its path to `args`; with `cmd: uv, args: [run]` and a PEP 723
header the script's Python dependencies are installed on the fly. The
working dir defaults to the run's artifact dir. Non-zero exit throws unless
`allowFailure`. Goes through `ctx.services.shell` (§10 capabilities): the
child env is scrubbed, `secretsEnv` names are injected and masked.

```yaml
- id: clip
  type: exec
  config:
    cmd: ffmpeg
    args: ["-y", "-ss", "{{ input.start }}", "-t", "30", "-i", "video.mp4", "clip.mp4"]
```

#### 4.1.9 `human`

Config: `{ task, show?, files?, withinHours?, copies? }`. Output: `{ answer, by, task, pay?, answers? }`.

A person as a step of a workflow (plans/human-steps.md §3). The step makes a
TASK of the task type `task` in the task store (`ctx.services.tasks.ensure`,
the one call of the store a step finds on its bag; `src/tasks/`) and the run PARKS on it (`ctx.park("task:<id>")`,
RUN_CONTROL_SPEC §5.6): it leaves memory with `status: "waiting"`. A worker
signed in to the type's app takes the task, answers it in the shape the type
says, and the answer settles the task; the store, registered as the `task`
park source, wakes the run, whose journal replays and whose `human` step runs
again from the top and returns the answer. `by` is the worker's actor, `task`
the task's id.

A PACKAGE may answer in the task store's place (`provides.human` in its
`strut.yaml`; `src/human-provider.ts`, specs/API.md "A package answers the
human step"): its `ask` step is handed the ask first, the run parks on
`human:<package>:<id>`, and the package wakes it. A task type the package
does not hold is the task store's, as above. An app whose `worker:` names
the package declares its task types there (its `declare` step), never in
the task store.

```yaml
- id: review
  type: human
  config:
    task: pet-match          # the task type: an admin made it, with its app and answer shape
    show:                    # what the worker's app is handed
      lost: "{{ input.lost }}"
      guess: "{{ match.object }}"
    files: ["found.jpg", "lost/*.jpg"]
    withinHours: 48
  options:
    onError:                 # nobody answered in time: keep the model's guess
      id: guess
      type: pack
      config: { answer: "{{ match.object }}", by: model }
```

- `task`: the task type's name. It must exist and be enabled (`unknown_type:`,
  `type_disabled:` otherwise). The answer's shape, the app, the lease and the
  pay are the type's, an admin's: the workflow cannot set them.
- `show`: any JSON, at most 256 KB. Files are named, not inlined.
- `files`: paths under the run's files — the job's directory on a job run,
  else the run's artifacts, where `run/files` reads — kept with the task with
  where they are rooted. `*` and `?` match within one folder (a name starting
  with `.` only when the pattern's segment does), expanded when the task is
  MADE, so its list is fixed; a file written later does not join it. A path
  that is not a file, or a pattern that matches none, fails the step
  (`task_file_missing:`) and makes no task. At most 200 files.
- `withinHours`: how long the task may stay unanswered (fractions allowed);
  the type's default otherwise. Past it the store's sweep expires the task,
  which wakes the run, and the step fails `task_expired:`, so `onError`
  applies. A task the run's cancel closed fails it `task_cancelled:`.
- `copies` (plans/human-steps.md §7.6): how many workers answer, 1 by
  default, at most the type's `copies.max` — a type with no copies rule asks
  one (`bad_request: copies:` otherwise, and no task is made): each copy is
  paid work, and how much a step may ask is the admin's. Each worker answers
  on their own lease; a worker never answers one task twice. When every
  answer asked for is in (a worker already at it is never cut off), the
  type's rule decides: answers that match (`equal`, or a sealed step
  comparing two) group, and a group of `agree` settles the task — `answer`
  is the agreed one, `by` the first worker who gave it, and `answers` every
  answer as `[{ answer, by, agrees }]` in the order given. Otherwise the
  task asks one more worker (`onDisagree: more`, up to `max`), and then, or
  at once with `fail`, it is DISPUTED: the step fails `task_disputed: the 3
  answers to task <id> (<type>) did not agree`, so `onError` applies (asking
  an expert's task type is the usual one). With `copies: 1` the output is as
  it always was, with no `answers`. Each copy earns as any answer does, and
  `pay` is every copy's; a disputed task's step fails, so its copies' pay is
  not in the run's cost (an expired one's answered copies neither).
- One task per workflow, run id and step path, whatever wakes the run: the
  step finds the task it made. So `retry` reads the same closed task and fails
  again; `onError` is how a workflow goes on without the answer.
- Refused before any task is made where nothing could wake the run (a
  single-step run, a public run, an agent's tool call: `park_refused:`) and
  in a run that may not ask a person — a stranger's public run, a run another
  strut launched with no person's credential, and the runs either started
  (`refused:`).
- A run cancelled — while it waits or while it runs — cancels the tasks it
  left open. A run that fails keeps them, so a resume finds them.
- `pay` (plans/human-steps.md §8.1): when the type pays, `{ msat, usd? }` —
  what the answer earned, the type's pay when the worker took the task, and
  its dollars at the rate (`GET /rate`) when the step returns. The step's
  `step.end` then carries those dollars as `cost` with `modelCalls: 0`, so
  the run's `totals.cost` counts its human work beside its model calls (a
  journal replay counts nothing again). Never against a workflow's
  `maxRunCostUsd` or the Mothership: they cap model calls at the gateway,
  and a run stopped after a worker answered still owes the worker. With no
  rate the output has `msat` alone and no cost is marked. What is OWED is
  the ledger's record, written when the answer was accepted, held for the
  type's `holdHours` (specs/API.md §22, "Pay"), never this output.
- `attachments` (plans/human-steps.md §5.6): when the type takes files
  with an answer (its `attachments` rule: a photo of a court paper), the
  worker sends them with it, and they are saved in this run's artifacts as
  `tasks/<task id>/<name>` before the run wakes. The output names them,
  `[{ name, mediaType, size, path }]` (absent with none; with copies, each
  of `answers` carries its own and these are the agreed answer's). An
  `agent` step later in the run sees them on its prompt with `attachments:
  "{{ <this step's id>.attachments }}"`: the agent's `attachments` takes a
  LIST of the run's files beside `true` (the files the run was launched
  with, the default) and `false`.
- A worker answers in the task type's app, through the `task/*` steps
  (`task/next`, `task/submit`, `task/skip`, `task/file`, `task/me`) on the
  app door, as the page's signed-in viewer; an admin makes the task types
  and grants them through the `/tasks` routes, or accepts the builder's
  `task/set-type` proposal for a type, which grants it to nobody
  (specs/API.md §22).
- Tests (plans/human-steps.md §7) change nothing here. A task type with
  `tests` mixes TESTS — tasks whose answer staff know, kept apart from every
  run — among its tasks, to qualify and score its workers; a worker under
  the type's threshold loses the type. A test is served as an instance with
  no run, so answering one wakes none, and the step's task is only ever
  answered by a worker who holds the type (specs/API.md §22, "Tests,
  grading and standing").

### 4.2 Lib Steps

Lib steps live in `src/steps/lib/<namespace>/` inside the engine itself. They are reusable domain-specific integrations (GitHub, Neo4j, Slack, …) that ship with strut but are kept out of the static dependency graph. Each file is a `defineStep(...)` export, same as core steps.

Lib steps are loaded with **dynamic `import()`** at registry build time. The practical consequence: a workflow that doesn't use the `github/*` steps never resolves `@octokit/rest`. This keeps the cold-start surface small even as the lib catalog grows to many integrations.

Step type name = `"<namespace>/<filename>"` (e.g. `"github/fetch-pr"`).

Example:

```ts
// src/steps/lib/github/fetch-pr.ts
import { z } from "zod";
import { Octokit } from "@octokit/rest";
import { defineStep } from "../../../core.js";

export default defineStep({
  type: "github/fetch-pr",
  input: z.object({
    owner: z.string(),
    repo: z.string(),
    pull_number: z.number().int().positive(),
    token: z.string().optional(),
  }),
  output: z.object({ markdown: z.string(), pr: z.any() }),
  async run(cfg) {
    const octokit = new Octokit({ auth: cfg.token ?? process.env["GITHUB_TOKEN"] });
    // …fetch + format
  },
});
```

Usage in a workflow:

```yaml
- id: pr
  type: github/fetch-pr
  config:
    owner: "{{ input.owner }}"
    repo: "{{ input.repo }}"
    pull_number: "{{ input.prNumber }}"
```

Because lib steps are part of the engine source tree, adding a new one is a code change — there is no `POST /steps` route for lib. Users contribute lib steps via PRs.

### 4.3 Custom Steps

Custom steps live in `<workspace>/steps/custom/`. They are created by users or LLMs at runtime — the `POST /steps` endpoint writes a `.ts` file there and the registry picks it up on the next rebuild. Same dynamic-import loading as lib.

Same `defineStep(...)` format as core and lib steps. Step type name = the filename without extension (e.g. `"my-scorer"` for `steps/custom/my-scorer.ts`). Subdirectories within `custom/` are allowed and follow the same `"dir/name"` naming convention.

---

## 5. Expression Language (`{{ ... }}`)

A small, deterministic evaluator. **Not** `eval`. Implemented from scratch (~100 LOC) or via `expr-eval`.

### 5.1 Scope

Available bindings inside a step config:

- `input` — the workflow's input object (the per-run *subject* — e.g. PR number, repo).
- `params` — the workflow's tunable *knobs* (prompts, thresholds, sample sizes). Defaults live in the workflow's `params:` block and are shallow-merged with per-run overrides. Always present (`{}` if the workflow declares none).
- `<stepId>` — output of any previously completed step at the same level.
- `$current` — only inside a `loop` body; previous iteration's output (undefined on iteration 0).
- `$runId` — the id of the current run. Lets a workflow return where its files are: a run's artifact dir is served at `/artifacts/<runId>/<path>` (§4.1.8, docs/engine.md "Artifacts").

`input` vs `params` is a deliberate split: `input` is *what* a run is about (no defaults, validated), `params` is *how* it's processed (all defaults, sparsely overridden per run). The experiment surface is `params` — an agent or human sweeps it without touching `input` or step code. See §11.1.

### 5.2 Syntax

- A config field's value is either a **literal** (non-string, or a string with no `{{`) or a **template string** containing one or more `{{ expr }}` segments.
- If the entire string is a single `{{ expr }}`, the result keeps the expression's type (object, number, etc.).
- Otherwise, segments are stringified and concatenated.

### 5.3 Supported expression grammar

- Property access: `foo.bar.baz`, `foo["bar"]`, `arr[0]`.
- Optional chaining: `foo?.bar` — `undefined`, no throw, when `foo` is
  null/undefined; guards one hop (`a?.b?.c` for deeper chains). A plain `.`
  on nothing is an error that names `?.`, `??` and the guard below.
- Literals: numbers, strings (single or double quotes), `true`, `false`, `null`.
- Operators: `=== !== == != < <= > >= && || ?? !  + - * / %`.
- Ternary: `a ? b : c`.
- Short-circuit, as in JS: the branch a ternary's condition rules out, and
  the right side an `&&` / `||` / `??` settles without, is parsed but not
  evaluated — nothing in it is looked up, read, indexed or called — so
  `xs.length > 0 ? xs[0].n : 0` holds on an empty list. A syntax error in a
  skipped part still throws, and the static validator still checks its roots.
- Array methods (whitelist): `map`, `filter`, `find`, `join`, `includes`,
  `slice` — with **single-param arrow lambdas** whose body is one expression
  (`items.map(x => x.ref_id)`). No statements, no user-defined functions, no
  other methods — every expression still terminates by construction. The
  whitelist matches the JS idiom because workflow authors are usually LLM
  agents; errors for anything outside it name the supported surface. Grow it
  only when a real agent misses.

Examples:

```
{{ input.url }}
{{ poll.body.status === "complete" }}
{{ fan.left.count + fan.right.count }}
{{ items[0].name }}
{{ search.map(n => n.ref_id) }}
{{ prs.filter(p => p.merged).map(p => p.title).join(", ") }}
```

### 5.4 Resolution

Before running a step, the runner walks its `config` recursively and resolves every string. Unresolved references (`foo.bar` where `foo` is undefined) throw a `TemplateError` and fail the step.

---

## 6. Error Handling

Every step accepts two optional fields at the **step level** (not inside `config`):

```ts
step(
  "check",
  "http",
  { url: "/health" },
  {
    retry: { max: 3, delayMs: 1000 },
    onError: step("notify-fail", "http", { url: "/alert", method: "POST" }),
  },
);
```

- `retry`: if `run` throws, retry up to `max` times with `delayMs` between attempts. Default: no retry.
- `onError`: if all retries fail (or no retry), run this single fallback step. Its output becomes this step's output. The original error is available as `{{ $error }}` inside the fallback's config only.
- If neither is set and the step throws, the run **fails** (the `Promise.all` in the DAG executor rejects and the error propagates).

---

## 7. Persistence & Logging

### 7.1 Run identity

A run is created with a millisecond-timestamp `runId` (e.g. `1748374800123`). Timestamp IDs give natural sort order and easy pagination (runs after X). Runs are stored under the workflow directory:

```
workflows/<name>/runs/<runId>/events.jsonl
workflows/<name>/runs/<runId>/run.json     (written at end)
```

This scoping means listing runs for a workflow is a single `readdir` — no scanning across all workflows.

### 7.2 Events, summary, store

The log's event shape (`RunEvent`: the terminal, control and replay event
types, what rides on `run.start`) and the final summary (`RunSummary`,
written to `run.json`) are documented from the client's side in `API.md`
§5 and defined in `src/core.ts`. The runner writes through `RunStore`
(`src/store.ts`: `append` / `finalize`, plus `listRuns` / `getRunSummary` /
`getRunEvents` / `tailEvents`); `FileRunStore` keeps the layout in §7.1,
`MemoryRunStore` the same records in memory.

---

## 8. Type Safety

The registry is the single source of truth. It is built at server startup by `buildRegistry(customDir?)` in `src/steps/registry.ts`, where `customDir` is whatever `WorkspaceStore.materializeCustomSteps()` returns (the file store's `<workspace>/steps/custom/`):

- **Core** steps are statically imported (always present, always in the bundle).
- **Lib** steps are discovered by walking `src/steps/lib/` and `await import()`-ing each `.ts` file. Their step name is derived from the path (e.g. `lib/github/fetch-pr.ts` → `"github/fetch-pr"`).
- **Custom** steps are discovered the same way under `customDir` — the directory the workspace store materializes its active custom steps into.

Sketch:

```ts
// src/steps/registry.ts
import http from "./core/http.js";
// …other core imports

const CORE_STEPS = { http, if: ifStep, loop, subflow, log, llm, wait, human };
const LIB_DIR = join(dirname(fileURLToPath(import.meta.url)), "lib");

export async function buildRegistry(customDir?: string): Promise<StepRegistry> {
  const registry: StepRegistry = { ...CORE_STEPS };
  await loadStepsFrom(LIB_DIR, registry, "lib");
  if (customDir) {
    await loadStepsFrom(customDir, registry, "custom");
  }
  return registry;
}
```

`loadStepsFrom` recursively walks the directory, derives the step name from the relative path, and dynamically imports the file. A collision with an already-registered name is skipped with a warning, so higher tiers (custom) cannot shadow lower ones (lib, core).

`step()` is generic over `keyof Registry`, so:

```ts
step("a", "http", { url: "x" }); // OK
step("a", "http", { uri: "x" }); // TS error
step("a", "htttp", { url: "x" }); // TS error
step("a", "github/fetch-prs", { owner: "x" }); // OK — namespaced type
step("a", "github/fetch-prs", { user: "x" }); // TS error
```

Cross-step template references are **not** statically checked (they are strings). They are validated at **load time** by parsing each template and resolving against the known step ids — this happens in `flow()` before any execution, and throws on unknown references.

---

## 9. Runner Contract

```ts
async function runWorkflow(
  flow: Flow,
  input: unknown,
  opts?: { runId?: string; store?: RunStore },
): Promise<{
  runId: string;
  status: "success" | "error";
  output?: any;
  error?: any;
}>;
```

Behavior:

1. Generate `runId` if not provided.
2. Validate `input` against `flow.input`. Validation failure → `run.error`, no steps run.
3. Emit `run.start`.
4. Build dependency graph from `depends` fields (implicit sequential if omitted).
5. Launch all steps via `Promise.all`. Each step waits for its own dependencies internally before executing:
   - Resolve templates in `config`.
   - Emit `step.start`.
   - Run the step (with retry/onError as configured).
   - Emit `step.end` or `step.error`.
   - Store output keyed by step id for later templates at this scope.
6. Workflow output = last step's output (by array order).
7. Emit `run.end` (or `run.error`).
8. Call `store.finalize(...)`.

Scope rules:

- Each `flow` (top-level or subflow) has its own step-output scope.
- A step inside a subflow **cannot** reference steps in the parent.
- Inputs to subflows must pass through their `input` config explicitly (omitted → `{}`).

---

## 10. Workspace & Deployment

### 10.1 Workspace directory

The engine discovers user content from a single workspace root, configured via:

```
STRUT_WORKSPACE=/data/strut
```

Default: `./workspace` relative to the engine's working directory. In Docker, this is a mounted persistent volume.

The engine's built-in `steps/core/` and `steps/lib/` both live inside the engine image. At startup, the registry merges them with custom steps loaded from `<workspace>/steps/custom/`. Lib steps are bundled with the engine but only dynamically imported on demand, so their dependencies don't bloat cold start.

### 10.2 Docker model

```dockerfile
# Engine image — immutable
COPY src/ /app/src/
# Workspace — mounted at runtime
VOLUME /data/strut
ENV STRUT_WORKSPACE=/data/strut
```

Users never modify the engine image. They publish workflows and steps by writing files to the workspace volume.

---

## 11. Versioning & `_metadata.json`

### 11.1 Workflow versioning

Each workflow lives in its own directory. Versions are separate `.yaml` files. A `_metadata.json` tracks which version is active.

```
workflows/
  deploy/
    _metadata.json
    v1.yaml
    v2.yaml
  poll-and-notify/
    _metadata.json
    v1.yaml
```

**`_metadata.json`** for workflows:

```json
{
  "active": "v2",
  "versions": {
    "v1": { "createdAt": "2026-05-20T10:00:00Z", "description": "initial deploy flow" },
    "v2": { "createdAt": "2026-05-27T14:30:00Z", "description": "added retry on kick" },
    "v3": { "createdAt": "2026-05-27T16:00:00Z", "description": "draft — not yet active" }
  }
}
```

- **`active`**: the version key the runner uses when you say "run deploy." Must match a key in `versions`.
- **`versions`**: metadata about each version. The engine doesn't strictly need this to run — it can resolve `active` to `<active>.ts` — but it enables UI listing, audit, and rollback.
- **Publishing a new version**: write the `.yaml` file, add an entry to `versions`, set `active` to the new key. The API handles this automatically.
- **Rollback**: change `active` back to a previous version key (`PUT /workflows/:name/active`).

When the runner resolves a workflow name:
1. Look up `workflows/<name>/_metadata.json`.
2. Read `active` field → load `workflows/<name>/<active>.yaml`.

#### YAML workflow format

```yaml
name: deploy
steps:
  - id: kick
    type: http
    config:
      url: "/deploy/{{ input.service }}"
      method: POST
  - id: done
    type: log
    config:
      message: "deployed {{ input.service }}"
```

Steps can include an optional `depends` field for DAG execution:

```yaml
name: enrich
steps:
  - id: profile
    type: http
    config:
      url: "/profile/{{ input.id }}"
  - id: orders
    type: http
    config:
      url: "/orders/{{ input.id }}"
    depends: []                          # no deps = runs in parallel with profile
  - id: save
    type: log
    config:
      message: "done"
    depends: [profile, orders]           # waits for both
```

The engine parses the YAML at load time and constructs a `Flow` object. A workflow may declare a top-level `input:` block naming the fields a run's payload carries:

```yaml
name: fetch-page
input:
  url: { type: string, description: "the page to fetch" }
  limit: { type: number, default: 10 }
  dryRun: { type: boolean, required: false }
steps:
  - id: get
    type: http
    config:
      url: "{{ input.url }}"
```

Each field has a `type` (`string`, `number`, `boolean`, or `json` — any JSON value) and optionally `required`, `default` and `description`. A field is required unless it has a `default` or says `required: false`. The block becomes the flow's `input` schema (§3.1): a missing required field or a wrong type fails the run before any step (`Input validation failed`), a default fills an omitted field, and keys the block does not name are dropped. `GET /workflows/:name/flow` returns it as `input`; the UI's Run form is built from it. Without the block a YAML workflow accepts any input (equivalent to `z.any()`) and the UI infers its Run form from the `{{ input.* }}` references in the steps.

#### `params` — tunable defaults (the experiment surface)

A workflow may declare a top-level `retain:` — `retain: 1h` (a duration: s, m, h, d, w) or `retain: { runs: 20 }` — how long a finished run's event log is kept; past it the log and run directory are deleted and the summary stays, with `parts.log.evictedAt` (docs/engine.md "Retention"). With a run archive configured (`STRUT_ARCHIVE_S3_BUCKET`, plans/run-archive.md) the log is uploaded to the bucket first, the summary records it (`parts.log.archive`), and a read of the log restores it. `STRUT_RETENTION` is the default for a workflow with none. plans/retention.md extends the same rule, with a bucket, to everything strut keeps; with no bucket only a run's log is ever deleted.

A workflow may declare a top-level `params:` block of default knobs — prompts, thresholds, sample sizes, model names. Step configs reference them via `{{ params.* }}`, exactly like `input`. Position in the file is cosmetic; conventionally it sits at the bottom (like Docker Compose's `volumes:`).

```yaml
name: review-pr
steps:
  - id: review
    type: llm
    config:
      model: "{{ params.model }}"
      prompt: |
        {{ params.systemPrompt }}
        Review: {{ pr.markdown }}

# tunable knobs — the experiment surface
params:
  model: claude-sonnet-4
  systemPrompt: |
    You are a senior engineer reviewing a PR. Be concise.
```

A single run overrides individual knobs without editing the file — the override is **shallow-merged over the defaults**, so a trial typically sets just one key:

```bash
curl -X POST .../workflows/review-pr/run -d '{
  "input":  { "owner": "x", "repo": "y", "prNumber": 42 },
  "params": { "systemPrompt": "You are a paranoid security auditor..." }
}'
```

This is how overnight experiments work: a hundred prompt variants are a hundred **runs** (each fully logged in `run.json`), *not* a hundred workflow versions. When a winner emerges, paste it into the `params` default and publish one new version — a clean, single-block diff. (Override precedence: step Zod `.default()` < workflow `params` default < per-run override.)

Subflows use their own `params` defaults; the parent's per-run override does not propagate into a child flow. A `subflow` step's `params` config overrides the child's defaults for that one call (templated against the parent's scope); a run's keyed `paramOverrides[<child>]` still wins over it.

### 11.2 Step versioning & metadata

Custom steps are versioned, the same way workflows are. `publishStep` is keyed by a content **hash** (internal dedup) but labeled with friendly, sequential `vN` ids:

- Identical content that's already active → no-op.
- Identical content of an older version → re-activates it (no new version). Pass `{ reactivateKnown: false }` to make this a no-op instead, for a caller that wants a workspace edit made through the UI/API to stay active. Strut's boot-time seeders never pass it: a seed always matches git, so every boot makes the committed template active again.
- Changed content → publishes the next `vN` and activates it; prior versions are retained for rollback.

The **active** version's source is materialized at `steps/custom/<name>.ts` (what the registry loads). Every version (including the active one) is archived under `steps/_history/<name>/<vid>.ts`. A version a workflow PINS (`type: <name>@<vid>`) is imported from beside the active one, `steps/custom/<ns>/_<leaf>@<vid>.<hash>.ts`, so its relative imports resolve as the active version's do: a helper it imports is the helper's active version.

**`_metadata.json`** for the `steps/custom/` directory, keyed by full slash-name:

```json
{
  "steps": {
    "fetch-prs": {
      "active": "v2",
      "versions": {
        "v1": { "createdAt": "2026-05-20T10:00:00Z", "description": "List PRs from GitHub", "hash": "1a2b3c4d5e6f" },
        "v2": { "createdAt": "2026-05-25T12:00:00Z", "description": "added pagination", "hash": "6f5e4d3c2b1a" }
      },
      "publisher": "mcp-gitree"
    }
  }
}
```

The engine can function without this file — it discovers steps by scanning `.ts` files — but the UI needs it for version listing and rollback. Versioning is disabled when the registry is injected at construction time (`createRegistry`/`registry` option).

### 11.3 WorkspaceStore API

Workflows and steps persist behind the `WorkspaceStore` interface (`src/workspace.ts`); `FileWorkspaceStore` (alias `WorkspaceManager`) is the default implementation and any backend implementing the same surface can be passed as `StrutOptions.workspace`. The HTTP server, the authoring capability, and the chat builder only ever see the interface — nothing outside `workspace.ts` reads a workspace directory. Sketch (see the source for the full signatures):

```ts
interface WorkspaceStore {
  // Workflows
  listWorkflows(): Promise<WorkflowListEntry[]>;
  getWorkflow(name: string): Promise<Flow>;
  getWorkflowVersion(name: string, version: string): Promise<Flow>;
  getWorkflowSource(name: string, version: string): Promise<string>; // raw YAML
  getWorkflowHash(name: string, version?: string): Promise<string | null>;
  getWorkflowMetadata(name: string): Promise<WorkflowMetadata | null>;
  createWorkflow(...): Promise<{ name: string; version: string }>;
  publishWorkflow(...): Promise<void>;
  publishWorkflowByContent(...): Promise<{ version: string; changed: boolean }>;
  setWorkflowCategory / setActiveVersion / setParam / deleteWorkflow

  // Steps (custom tier)
  listSteps(filter?): Promise<StepListEntry[]>;
  publishStep(name, code, description?, publisher?): Promise<{ version: string; changed: boolean }>;
  listStepVersions / getStepVersionSource / setActiveStepVersion / deleteStep / deleteStepsByPublisher

  // Step source + code loading
  getStepSource(type): Promise<{ code: string; origin: "core" | "lib" | "custom" } | null>;
  materializeCustomSteps(): Promise<string>; // importable dir for buildRegistry()
}
```

Runs are the `RunStore`'s records (full read/write/tail contract, `src/store.ts`), and the inherently-local things — run artifacts, step cassettes, the chat builder's shell cwd — live under the server's `dataDir` (`StrutOptions.dataDir`, default: the file workspace's root). `src/storage-conformance.test.ts` is the behavioral spec every implementation of each layer must pass.

---

## 12. HTTP API

The engine ships with an HTTP server (Hono) on `STRUT_PORT` (default
`3000`). Every endpoint — with request and response shapes and a worked
run — is in `API.md`: publishing (§1–2), running (§3), following a run over
SSE (§4), reading runs, events and transcripts (§5), cancel / pause / resume
(§6), single-step runs (§7), steps, automations and health (§8).

### 12.1 Automation triggers

An automation is `{ id, name, enabled, trigger, input }`, stored as
**workflow-level metadata** (in `_metadata.json`, beside `active`) — never in
the versioned YAML, so creating, editing or pausing one publishes no version
(`plans/automations.md`). The trigger is a closed grammar, not cron:

| `every`    | Fields                                                              |
| ---------- | ------------------------------------------------------------------- |
| `interval` | `minutes`, `anchor` (fires are `anchor + k·minutes`), `on?`, `between?` |
| `day`      | `at` (one or more `"HH:MM"`)                                        |
| `week`     | `on` (`mon`…`sun`), `at`                                            |
| `month`    | `day`: `1–28` \| `"last"` \| `{ nth: 1–4 \| "last", weekday }`, `at`   |
| `once`     | `at` (`"YYYY-MM-DDTHH:MM"`)                                         |

Every shape carries an IANA `tz`. `input` is the run's input; its values may be templates over three roots resolved at each fire — `now` (ISO instant), `today` (`YYYY-MM-DD` in the trigger's zone) and `last` (`{ runId, startedAt, finishedAt, output }` of this automation's latest **successful** run; `output` is `{}` before the first). A scheduled run is an ordinary detached run whose `run.start` and `run.json` carry `origin: "schedule"` / `automation: { id }`.

---

## 13. Web UI

The engine serves a built-in web UI at the root path (`/`). Stack: Preact + system-canvas-react. Vanilla CSS, no Tailwind. ~75 KB gzipped total.

### 13.1 Features

- **Workflow list** — sidebar showing all workflows with active version badges.
- **Create workflow** — dialog with YAML editor and pre-filled example.
- **Flow graph** — system-canvas viewport rendering the workflow's steps as a DAG. Step types are color-coded (green=http, blue=log, yellow=if, purple=loop, cyan=subflow). Edges from `depends`. Topological layer layout (same-depth steps side by side).
- **Visual editing** — canvas is editable when not viewing a run. Drag-to-connect creates `depends` edges. "+" FAB opens searchable Add Step dialog (core/lib/custom). Delete key removes nodes/edges. Click node to edit in flyout.
- **Run workflow** — button to execute the active version. Accepts input JSON.
- **Run history** — sidebar list of runs with status badges (green/red/yellow).
- **Event log** — bottom panel showing the JSONL event stream for the selected run, color-coded by event type.
- **Run status overlay** — canvas nodes show green (success), red (error), or yellow (running) when viewing a run.

### 13.2 Development

```bash
# Dev mode (vite + API proxy)
cd strut && npm run dev        # API on :3000
cd strut/web && npm run dev    # UI on :5173 (proxies API to :3000)

# Production (single server)
cd strut/web && npm run build  # build to web/dist/
cd strut && npm run dev        # serves API + UI on :3000
```

### 13.3 Flow visualization & editing

The `flow-to-canvas.ts` module converts a `Flow` object into a `CanvasData` for system-canvas. Layout uses topological layers — steps at the same dependency depth are placed side by side.

- **Edges** come from `depends` (or implicit sequential)
- **`if`** → a normal node like any other. Edges from an `if` gate to steps with a `when` field are labeled `true` or `false`.
- **`loop`** → enlarged node showing body step name

The canvas is `editable={true}` when not viewing a run:

- **Drag-to-connect** between nodes creates `depends` edges
- **"+" FAB** opens a searchable Add Step dialog (core/lib/custom types)
- **Delete key** removes selected nodes/edges
- **Click node** opens the step edit flyout (YAML editor with id, type, config, depends)

---

## 14. Out of Scope (v1)

- Function values in configs.
- Function calls inside template expressions.
- Cancellation / pause / resume.
- Distributed execution.

---

## 15. Minimal Examples

### 15.1 Poll until ready, then webhook

```ts
import { z } from "zod";
import { flow, step } from "../core";

export default flow("poll-and-notify", {
  input: z.object({ pollUrl: z.string(), webhookUrl: z.string() }),
  steps: [
    step("poll", "loop", {
      until: "{{ $current.body.status === 'complete' }}",
      maxIterations: 30,
      delayMs: 2000,
      body: step("check", "http", { url: "{{ input.pollUrl }}" }),
    }),
    step("notify", "http", {
      url: "{{ input.webhookUrl }}",
      method: "POST",
      body: "{{ poll.body.result }}",
    }),
  ],
});
```

### 15.2 Parallel branches with merge (DAG)

```ts
export default flow("enrich", {
  input: z.object({ id: z.string() }),
  steps: [
    step("profile", "http", { url: "/profile/{{ input.id }}" }),
    step("orders", "http", { url: "/orders/{{ input.id }}" }, { depends: [] }),
    step("save", "http", {
      url: "/save",
      method: "POST",
      body: { profile: "{{ profile }}", orders: "{{ orders }}" },
    }, { depends: ["profile", "orders"] }),
  ],
});
```

### 15.3 Child workflow (subflow)

Subflows reference a published workflow by name. The child must already exist in the workspace.

```ts
export default flow("deploy", {
  input: z.object({ service: z.string() }),
  steps: [
    step("kick", "http", {
      url: "/deploy/{{ input.service }}",
      method: "POST",
    }),
    step("tell", "subflow", {
      workflow: "notify",          // name of a published workflow
      // version: "v2",            // optional; defaults to active version
      input: { message: "deployed {{ input.service }}" },
    }),
  ],
});
```

### 15.4 Publishing via API

```bash
# Create a workflow (steps array — server serializes to YAML)
curl -X POST http://localhost:3000/workflows/hello \
  -H 'Content-Type: application/json' \
  -d '{
    "version": "v1",
    "steps": [
      { "id": "greet", "type": "log", "config": { "message": "Hello {{ input.name }}!" } },
      { "id": "fetch", "type": "http", "config": { "url": "https://httpbin.org/json" } }
    ],
    "description": "A hello world workflow"
  }'

# Or publish raw YAML
curl -X POST http://localhost:3000/workflows/hello \
  -H 'Content-Type: application/json' \
  -d '{
    "version": "v1",
    "yaml": "name: hello\nsteps:\n  - id: greet\n    type: log\n    config:\n      message: \"Hello {{ input.name }}!\"\n"
  }'

# Run it
curl -X POST http://localhost:3000/workflows/hello/run \
  -H 'Content-Type: application/json' \
  -d '{ "input": { "name": "World" } }'

# View the run events
curl http://localhost:3000/workflows/hello/runs/<runId>/events
```
