# The engine: workflows, steps and runs

How a workflow is loaded, run, journaled, resumed and stored; the step registry, the core steps, and the services bag steps build on.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Stack

| Concern | Choice |
| --- | --- |
| Engine      | TypeScript (Node 22+), Zod for schemas, custom expression evaluator        |
| Persistence | One interface per layer — `WorkspaceStore` (workflows/steps), `RunStore` (runs), `ChatStore`, `SecretStore`, `SessionStore` (agent sessions) — with File + Memory impls; local blobs (artifacts/cassettes/shell scratch) live under an explicit `dataDir` |

## Artifacts (per-run files)

`ctx.services.artifacts` (`ArtifactsCapability`, `capabilities.ts`) is per-run
file storage for the files a run produces that later steps — and humans —
reference. Backed by `fileArtifactsCapability` rooted at
`<workspace>/artifacts/<runId>/`, auto-injected by `createStrut` (a consumer
services bag can override it, same as `http`/`secrets`).

- **Convention:** a step writes a file (`write(ctx.runId, relPath, content)`)
  and puts the RELATIVE path in its output; downstream steps resolve it via
  `read`/`dir`. Enforced from 2026-10-30: a step output over
  `STRUT_STEP_OUTPUT_MAX_BYTES` (8 MB as JSON) fails the step with this
  convention in its error (`src/output-cap.ts`). An `agent` step with no `cwd` works in `dir(ctx.runId)`, as
  `exec` does, so the built-in file tools (`str_replace_based_edit_tool`,
  `bash`) see the same files — that's how agents in a workflow hand files
  to each other.
- **Isolation:** paths are guarded per run — a relPath cannot escape its
  run's directory (so one run can't reach another's files). Invalid runIds
  (path separators, `..`) are rejected. Nor can a link: `read` and `write`
  open the real path and refuse one out of the run's folder, and `list`
  never enters a link (docs/security.md "Links"). `exec` writes its script,
  and takes a relative `cwd`, under the same rule.
- **Retention:** artifacts survive the run (they're part of its record);
  `onRunEnd` does not touch them, and neither does run retention (below):
  eviction (`src/retention.ts`) removes a run's event log and run directory
  only, never `<workspace>/artifacts/<runId>/`, and skips a run whose
  artifacts another run's input or output names (`artifacts/<runId>` in its
  summary), so no link a run handed out can break. With no archive bucket
  every artifact stays on this disk for good.
- **With the archive bucket** (`STRUT_ARCHIVE_S3_BUCKET`, or
  `createStrut({ archive })`; `src/artifacts-archive.ts`), a run's files
  leave this disk one by one as they come, not with their run: a scan's run
  waits for days while its workers add pages. Each file a step writes
  (`write`) is uploaded to `<prefix>/artifacts/<runId>/<path>` by a sweep
  every 10 minutes (`FILES_SWEEP_MS`), and its copy here goes once it is an
  hour old (`FILES_LOCAL_MS`) and its run is not running (parked or
  finished: no controller). A box so keeps about an hour of what its runs
  write. Through the capability nothing changes: `read` takes a file that
  left from the bucket (into memory, never back onto the disk; a bucket that
  cannot give it back is a `RunArchiveError`, 503 on the file routes), and
  `list` names it. `dir` hands a PROGRAM the folder (`exec`, an agent's
  cwd, a human step's `files`, an attachment's path), so it first brings
  back every file of the run that left, with its time, and the sweep takes
  them off again once the run stops running, with no second upload.
  `remove` (optional on the interface) takes a file off the disk and out of
  the bucket: a kept task's page a worker took away (`removeAnswerFiles`).
  Only what `write` wrote leaves: what a program made in the folder (a
  checkout, a script's output) stays, as does a file written before this.
  A file `write` wrote that a program then deleted is forgotten, its copy in
  the bucket left. Each run's index is a log beside the folders,
  `<dataDir>/artifacts-index/<runId>.jsonl` (written, uploaded, gone, back,
  removed); the sweep reads them all once at boot, after boot's resume
  (whose runs have no controller yet), then only the runs written to. The
  sweep never deletes an object; the bucket's own rules keep them (on a
  fleet box, under the box's instance, gone with the box after its backup
  window). A bucket that fails moves nothing (one line:
  `[archive] the bucket failed, so this sweep moves no more run files: …`);
  a sweep that moved files says `[archive] run files: N uploaded (X MB), M
  taken off this disk`. The sweep runs with the scheduler, and only when the
  server's own capability is the one in use.
- **HTTP:** `GET /artifacts/:runId` lists (recursive relative paths) and
  mints the run's **file token** (`token`, when there is a secret to sign
  it: `STRUT_API_KEY`, else `STRUT_SECRET_KEY` — never its dev default);
  `GET /artifacts/:runId/<path>` serves the file (minimal content-type map),
  STREAMED from this disk (`fileResponse`, `src/file-response.ts`): a
  request holds a buffer of it, never the file, so a file of any size is
  served (read whole, one over 2 GiB could not be: a 4.8 GiB zip a job
  made, 2026-12-18). It says its `content-length` and an `etag`, and
  answers one byte range (206), so a download that broke resumes and a
  player seeks; a HEAD opens nothing. The capability's optional `path`
  names where a run's file is on this disk; one that left for the bucket
  is not there and is read whole through `read`, as before.
  Read-only — steps are the only writers. Behind the key like every route,
  or behind the token: a read of the listing or any file under it with
  `?t=<token>` opens (`carriesFileToken` in the gate), which is what the
  UI's links carry — a browser cannot set a header on an `<a>`, an `<img>`
  or a frame, and the key must never ride in a URL a served page can read.
  The token is an HMAC of the scope under the secret (`fileToken`,
  `auth.ts`): no store, rotates with it, worth exactly that run's files. The
  UI fetches it once per run (`web/src/use-artifact-url.ts`); when the
  listing minted none (a strut with no secret behind a host's gate that
  takes its credential as `?key=`) the link carries the key as it used to.
  `/jobs/:id/files` is the same for a job. **A `?t=` strut cannot vouch for
  is refused by every file route whatever the gate's mode**
  (`carriesBadFileToken`), so a host gate in front of an open strut (mcp's
  `/lab`, which derives `STRUT_SECRET_KEY` from its `API_TOKEN`) hands a
  token-bearing file read straight through and strut judges it.
- **An artifact is untrusted content on strut's own origin** — a step or an
  agent wrote it, and the UI keeps the API key in that origin's storage. So
  the file route answers with `Content-Security-Policy: sandbox` and
  `X-Content-Type-Options: nosniff` (`artifactHeaders` in `createStrut.ts`):
  opened as a document — the "Open in new tab" link, a pasted URL, a frame
  — it gets an opaque origin, so it cannot read the UI's storage, navigate
  the top window, open a popup, submit a form, or send its URL as a
  referrer. An `.html` file read by its file token also gets
  `allow-scripts` (the viewer's frame is `sandbox="allow-scripts"` too), so
  a page an agent built runs — a script can read its own URL, and all it
  finds there is that token. Read any other way — the key as `?key=`, a
  host's own credential in the URL — it runs no script: strut cannot know
  what else that URL holds. Never add `allow-same-origin`: that would hand
  the page the storage.
  Everything else runs no script (an `.svg` opened as a document could).
  Sandboxed unless exempt, so a type added to the map is covered; the one
  exemption is `video/*` and `audio/*`, which cannot script and whose
  player, in a tab of its own, cannot load the file from an opaque origin.
  `Access-Control-Allow-Origin: *` on the file route lets a page `fetch` a
  sibling file (its data) from its opaque origin — the token gates the read,
  not the origin. The header only applies to a document, not to an `<img>`
  / `<video>` / `fetch`.

## Shell (subprocesses)

`ctx.services.shell` (`ShellCapability`, `capabilities.ts`) runs a program and
returns a plain `{ code, signal, stdout, stderr, truncated, timedOut,
durationMs }`. It is the sanctioned way for a step to shell out — the `exec`
core step is a thin wrapper, and a custom step wrapping a CLI should call it
rather than `child_process` (same reasons as `http`: cassette-recordable,
and the child env is scrubbed by construction).

**The seam: one function starts every program.** `StartProgram` (`shell.ts`)
takes a program, its arguments, a working directory and variables, and hands
back the program's stdin, stdout and stderr as streams, its exit, a `kill`
that reaches everything it started, and whether something is still running
once it exits (`leftRunning`). Every runner in `shell.ts` (`runProcess`,
`runShellProcess`, `runCmd`, `runShell`) takes one, and so does the ACP
client (docs/agent-step.md, `acp/`). The one implementation is `startLocal`,
the default: a child of strut with `minimalEnv()` plus the request's
variables, in a process group of its own. It is the only spawn in the engine
(`env.test.ts`).

The function belongs to the RUN, never to a step's config
(plans/agent-containers.md §1), handed to every step as `ctx.startProgram`.
A run that has one gets `services.shell` built over it (the runner's
`bindProgram`, over whatever shell the bag holds), so `exec`, git and a
custom step's shell-out start their programs the run's way; the `agent`
step's `bash` and search tools and `acp/prompt` read `ctx.startProgram`
themselves. A subflow and an agent's tool calls share the run's. In `local`
mode (the default) no run has one, and every program is `startLocal`'s.

**Container mode: a sandbox for each run.** With `STRUT_AGENT_LAUNCHER=docker`
the services bag holds the deployment's rule, `sandboxFor` (`shell.ts`
`SandboxFor`; built in `agent-launcher/runs.ts`, docs/agent-launcher.md). The
runner asks it for each run (`{ run, job, person }`, the person being the
actor, none on a public run; `reads`, the jobs the run's conversation
started, which strut's launch passes as `RunOptions.readJobs` and the
sandbox mounts read-only) and gets a `RunSandbox`: `start`, the
`folders` a program may start in (the run's own first), the run's
`sockets` folder, `remove`. The run's `startProgram` is that `start`, and
`ctx.sandbox` says `{ folders, sockets }`. Nothing is made until the run
starts its first program, so a run that starts none has none. The sandbox
is removed last in the run's `finally`, after the step disposers (one may
still start a program in it): success, error, cancel, a park. A child run
(`meta/run-step`, `meta/run-workflow`) is a run, launched with the same bag:
it gets a sandbox of its own on the same job and person, so `meta/run-step
{ type: exec }` never runs in strut's own container (Decided 16 and 20).
`RunCaller` carries no start function. A sandbox that can't be made fails
every program of the run with `no_sandbox: …`, never a local spawn
(Decided 19): the runner cancels the run's controller, and the run ends
`error` with that message, also when a step read the failure as a result
(an agent's `bash`). A step strut runs outside any run (a proposal's apply,
a follow-up's look, a hold's release) gets a sandbox of its own the same way
(`inOwnSandbox`). Nothing records the sandbox on `run.start`. Tests:
`start-program.test.ts` (a stand-in that spawns nothing),
`agent-launcher/runs.test.ts` (a fake launcher), `runs.live.test.ts`.

What still runs in strut's own container in container mode, because none of
it runs in a folder a sandbox can write (§4): the history's git
(`history.ts`), a package's and the index's git (`packages/`), Concept
sources' `git ls-files` (dev mode, strut's own folders), the job sweep and
`DELETE /jobs/:id` (strut's own shell, and no git on a cache in a job's
folder), the owner hand-off's `chown`, and a package's own steps (an admin
installed them, behind their fence). A custom step's code runs in the run's
sandbox ("Custom steps in the sandbox", below).

- **`exec` step:** `cmd` + `args`, no shell (templated values are never
  re-parsed; `cmd: bash, args: ["-c", …]` for a pipeline). `script` writes
  inline source into the working dir and appends its path — `cmd: uv,
  args: [run]` + a PEP 723 header is how a workflow runs Python with
  dependencies installed on the fly (uv caches the env; no Dockerfile edit).
  `cwd` defaults to the run's artifact dir so files flow between exec/agent
  steps by relative path. `stdin` pipes a string or JSON in; `parseJson`
  parses stdout. Non-zero exit throws (retry/onError apply) unless
  `allowFailure`.
- **Secrets:** `secretsEnv` (same contract as the agent step's) resolves
  names via `ctx.services.secrets` into the child env only, and masks the
  values out of stdout/stderr. Missing names throw — a deterministic step
  can't degrade gracefully the way an agent can.
- **Cancel:** the step polls `ctx.control.state` while the child runs and
  SIGTERMs the process group (SIGKILL 2s later) when the run starts
  cancelling, then `checkpoint()` raises the canonical `CancelledError`.
  Timeout (default 10 min) is SIGKILL. A process the command left running
  in its group (a server it put in the background) is killed when the run
  ends (`runProcess`'s `onLeftover` hands over the program, whose `kill`
  ends it → `ctx.onRunEnd` → `killGroups`).
- **Output:** each stream is capped (default 500k chars) keeping head + tail,
  so a JSON result and the error that ended a build both survive; the child
  is NOT killed for being chatty. Big results belong in artifact files.
- **Environment ≠ step:** what's on PATH (python, ffmpeg, yt-dlp) is the
  deployment's business — the Dockerfile / `env.manifest` (EVOLVE_SPEC §4)
  on servers, the host's PATH on desktop. The step just spawns.

## Custom steps in the sandbox

In container mode (plans/agent-containers.md §5) a custom step's code never
runs in strut's process: the registry holds a STAND-IN for it, and its code
runs in the run's sandbox (`src/step-runner.ts`). Writing one is unchanged:
`meta/create-step`, `meta/run-step`, `meta/edit-step`, the same source,
no ask (Decided 18). `local` mode imports the file in process, as before.

- **Its definition.** When the registry is built (boot, and after every
  publish), each custom step file it hasn't met is imported in a throwaway
  sandbox (no job, no person; one for every such file) and its definition
  sent back as data (`StepDefinition`): its type, description, secrets,
  effect and the rest, its input and output schemas as JSON Schema
  (`z.toJSONSchema`, `io: "input"` for the config), and which of
  `describe`, `answerGated`, `onReplay` it has. It is kept by the file's
  hash (that of the file and every file it imports by a relative path,
  `hashedUrl`) in `<dataDir>/steps/_definitions/<hash>.json`: derived,
  read again when missing, so not in the workspace. An import error the
  runner reports is kept the same way, and is what `create_step` /
  `edit_step` hand back (`loadErrorOf`); a sandbox that can't start keeps
  nothing.
- **The stand-in** (`standInStep`) is an ordinary step: the definition's
  data, its schemas back as zod (`z.fromJSONSchema`; defaults and
  descriptions survive, a refinement or a transform doesn't, and needn't:
  the runner parses the config again with the real schema), and a `run`
  (and the functions it has) that asks the run's runner. `after.when` is
  synchronous and doesn't cross, so a stand-in's `after` waits for every
  pending proposal of its `after.step`. The engine, `GET /steps`, an
  agent's tools and the canvas read it as any step. A pinned version
  (`type@vN`) is one too.
- **The runner.** One `node` per run's sandbox, started on the run's first
  custom step, kept while the run lasts (one runner for every custom step
  of the run, a `foreach` of a thousand included) and ended with the
  sandbox. strut hands it its code (`RUNNER`, `node -e`), so it speaks this
  strut's protocol whatever image the sandbox runs; from strut's image
  (`/usr/src/strut`) it takes tsx, zod and `src/yaml.ts`. In it, `"strut"`
  is a module of `z`, `defineStep`, `dumpYaml` and `loadYaml` alone, and a
  step's own output on stdout goes to stderr. A child run (`meta/run-step`)
  has a sandbox, and a runner, of its own.
- **The wire:** JSON lines over its stdin and stdout, bytes as
  `{ $bytes }`. The context it is sent is data: the run, the path, the
  workflow, the input, the job, the person, the attachments, the settings.
  `ctx.emit` sends the event back. `ctx.registry`, `ctx.control`,
  `ctx.park` and `ctx.onRunEnd` don't cross. A cancel stops strut's wait
  (the run's checkpoint raises its error); the step itself ends with the
  sandbox.
- **`ctx.services` goes home.** In the runner it is a proxy: each call is a
  message to strut, made on the run's own services, as the run's person, so
  a cassette records it and masking applies. Only the calls in `CROSSING`:
  `http`, `secrets.get`, `shell` (in the run's sandbox), `artifacts.*` (the
  run's own files alone), and `graph.reader`'s reads. Any other, such as
  `secrets.forPrincipal`, answers with an error that names it. Adding one
  is adding its name.
- **A package's steps** (a custom step whose active version came from a
  package) stay in strut's process, behind their fence: installing was an
  admin's yes (open question 10, as proposed).
- **The cassette** never wraps the bag's `sandboxFor`: it is the engine's,
  not a service a step calls (`NOT_A_SERVICE`, src/cassette.ts).
- **Measured** (2026-12-04, a busy Mac): in strut's image, Node with tsx,
  the small `strut` and one step imported and its schema read: 0.19 s. A
  `meta/run-step` of a custom step, its sandbox, runner and removal
  included: 0.56 to 0.67 s; a create, its definition read in a throwaway
  sandbox: 0.69 to 0.85 s. With strut in a container, its data in a volume
  (load 15 to 22): 2.2 s each.

Tests: `src/step-runner.test.ts` (the runner as a local child: a
definition, a run whose services go home and the refusals, a throw, a
step that doesn't load kept by hash, a helper's change read again, a
sandbox that can't start, no sandbox, a package's step in process), and
`src/agent-launcher/runs.live.test.ts` (written, run with a cassette,
edited and run again in real sandboxes, as uid 1000).

## Key concepts

- **`services` bag** is a consumer-defined capabilities object exposed to
  every step via `ctx.services` (typed by `defineStep`, untyped at
  runtime). Inject env-specific implementations (Neo4j vs in-memory,
  real vs fake LLM) without touching workflows or the registry. Threaded
  through `createStrut({ services })` / `strut.run(wf, input, { services })`
  / `runWorkflow(flow, input, registry, { services })`.
  - **A run's error is kept** (`src/graph/errors.ts`, docs/graph.md): when a
    top-level run ends in an error, the projector writes its deepest failing
    step's message as an `Error` of its workflow, one per distinct message
    with a count, and the job whose new version caused it, when it came
    within a day of that version's first use, no run from before the version
    failed the same way, and nobody else's change could have done it. A run that ends well is a use of its version: it
    keeps the version's first use and the days it was used on, and names the
    job whose version ended an error, once a later version was used on seven
    days, over seven full days and longer than the error ever stayed away,
    without it. The version that failed running well again says the error
    stopped by itself, and names nobody. A trial, a check's run, a run another run started and a
    cancelled run do neither, and a run projected again counts nothing twice.
  - **`services.onRunEnd(runId)`** — an OPTIONAL generic per-run teardown
    hook the runner calls in a `finally` around `executeFlow` in
    `runWorkflow` (so it fires on success AND error, for every run path,
    once per top-level run; a throw in it can't mask the run result). Lets a
    services bag dispose per-run resources keyed by `runId` (e.g. mcp `/lab`'s
    gitsee browser + booted docker stack). A hard `SIGKILL` still skips it
    (in-process `finally`), so that case stays out-of-band.
  - **`services.onRunEvent(workflow, event)`** — the per-EVENT twin: an
    OPTIONAL bag hook the runner awaits at every emit, after the event is
    in the log, for a listener set once for the deployment — createStrut's
    events sink (`src/events-sink.ts`, `STRUT_EVENTS_SINK`) chains onto a
    host's own. Guarded: a listener that throws is logged, never the run's
    failure. A host's own listener gets the FULL event (transcripts
    included — it is in-process); what leaves the process is the sink's
    envelope.
  - **`ctx.onRunEnd(fn)`** — the same hook for a STEP (plans/code-change.md
    §3.1): a run-scoped disposer list (`Exec.disposers`, one per run, shared
    by subflow frames and an agent's tool-call steps), drained newest-first
    in that same `finally`, each guarded, BEFORE the bag's `onRunEnd`. For a
    lib/custom step that allocates something that must not outlive the run
    and cannot reach the consumer's bag — `git/checkout` removes its worktree
    with it. Absent outside the runner, like `registry`.
  - **`services.dataDir`** — the deployment's data dir on the standard bag
    (set by `createStrut`), for steps that keep local blobs of their own
    beside artifacts and cassettes (`git/*`'s cache + worktrees). A bare
    in-code bag may lack it; steps fall back to the OS temp dir.

- **`ctx.registry`** — the step registry, populated by the runner in
  `dispatchStep`. Lets a step that orchestrates OTHER steps look them up by
  type without being promoted to a runner-handled container step — the seam
  the `agent` step uses for `agentTools` ("tools are steps"). Optional (absent
  outside the runner, e.g. unit tests); read-only by convention.

- **`createRegistry(steps)`** builds a registry from in-code step defs
  layered on core + lib (no filesystem custom/ discovery) — the
  library-usage counterpart to `buildRegistry(customDir)`. User
  steps may shadow core/lib steps (with a warning); duplicates throw.
  Like `buildRegistry`, it imports every lib step *file* at build time
  (cheap: schema + metadata only) — heavy SDK deps load lazily in `run()`
  per the "Lib step dependency convention".

- **Workflows are YAML**. One format everywhere — no `.ts` workflows,
  no JSON workflows. The API accepts either a `steps` array (server
  serializes to YAML) or a raw `yaml` string. Files are stored as
  `<version>.yaml` in the workflow directory. `js-yaml` for parsing.

- **`retain:` = how long finished runs keep their log** (`src/retention.ts`;
  the first part of plans/retention.md, where every record strut keeps has an
  index that stays and parts that leave the disk). An optional top-level field: a duration (`30m`, `1h`, `7d`; units s m h d
  w) or `{ runs: N }` (N a positive integer). Parsed by `parseRetention` (the
  one parser, shared with the env var and the sweep); `flowFromYaml` puts it
  on `Flow.retain`, `WorkflowContent.retain` / `renderWorkflowYaml` write it
  back, and `assertValidWorkflowYaml` (so publish and the validator) refuses a
  bad value. Meaning: a FINISHED run past the window (by `finishedAt`), or
  beyond the newest N finished runs of that workflow, is EVICTED: its
  `events.jsonl` and everything else in its run directory go
  (`RunStore.evictRun`, File + Memory), and `run.json` stays, rewritten with
  `parts.log.evictedAt` (`RunSummary.parts`: where each part of the run is;
  `logEvicted(s)` and `withPart` in `core.ts`), so the run still lists (the
  UI badges it "log evicted"; its view says the log is gone). A summary an
  older strut wrote, with `logEvicted: true` + `evictedAt` (#693), reads as
  `parts.log.evictedAt` (`upgradeSummary`, in `FileRunStore.getRunSummary`).
  `STRUT_RETENTION` is the fleet default for workflows with no `retain:`
  (`1h`, `20` or `runs:20`; `STRUT_RUN_RETENTION`, its first name, is read
  when it is unset: `fleetRetentionFromEnv`; invalid: warned at boot,
  ignored; unset: nothing is evicted). The sweep
  (`createRetention`, started beside the automations scheduler, at boot then
  hourly, unref'd, stopped on `close()`) walks workflow keys only and NEVER
  touches: a run with no summary (in flight), a `waiting` (parked) run, a run
  marked `kept`, or a run whose artifacts another run references.
  `step:<type>` / `check:<id>` buckets (kept `run_step` / paid check runs) are
  not workflows and are never walked. With the archive bucket, the same sweep
  then sends idle jobs' files there (its `jobs` dep, src/jobs.ts
  `archiveIdleJobs`; docs/jobs.md "A job's files in the archive"), and the
  runner brings a job's files back before any run under it runs a step
  (`JobsCapability.open`; `job_files:` when the bucket cannot). Claim evidence does NOT hold a run
  (2026-11-15: swarm38's checked workflows write evidence on every run, so the
  skip kept every log): the Evidence nodes keep their verdict and content,
  and a re-verify of an evicted run skips it (`runPass`: no `run.start` →
  `unknown-run`; the Concept work pass and `addEvidence` find no events
  too), so no check can write a verdict from a missing log (with an archive
  the pass's read restores the log and the run is verified: next bullet). A sweep that
  evicts logs one line: `[retention] evicted N run log(s): <workflow> <n>, …`
  (failures: `[retention] sweep failed:`).
  CRASHED runs: a run that died with its process (heap crash, OOM — the
  gigabyte logs) has a log and no `run.json`, and boot's auto-resume leaves
  it so (a log over `resumeMaxLogBytes`, past the age cap, resumed too often,
  paused by a human, an earlier death's). The sweep evicts such a run only
  when ALL hold: it is not in the active set (`controllers`, via `isLive`);
  boot's auto-resume scan has settled (the sweep awaits `resumeSettled`,
  resolved after `bootResumeRuns`, at once when nothing resumes — before it,
  a run about to be relaunched has no controller and no summary and would
  look dead); its log was last WRITTEN longer ago than the window
  (`RunStore.runWrittenAt`: the log's mtime, else the run directory's — never
  the first event, so a long-running run is not stale; the count form has no
  window, so it needs `CRASHED_STALE_MS` = 1 h of silence); and the last
  control marker in the log's final 64 KB (`RunStore.readLogTail`, never the
  whole log) is not `run.paused` (a human's: "resume it by hand"). The
  kept and artifact-reference skips apply as for any run, and a
  qualifying crashed run joins the count form's newest-first ordering (one
  that does not qualify is neither counted nor touched). Eviction deletes
  the log and directory and WRITES a minimal summary (`status: "error"`,
  `crashed: true`, `parts.log.evictedAt`, `startedAt` from `run.start`, `finishedAt` =
  the last write, `parentRunId` when known). Child runs: a resumed parent
  re-executes an unjournaled `meta/run-workflow` with NO runId, so the child
  is a fresh run; a dead child is never relaunched, and a live one is
  protected by `isLive`.
  `GET /workflows/:name/flow` returns `retain` and the fleet default
  (`fleetRetention`) as text for the flyout.

- **The archive tier for run logs** (plans/run-archive.md; `src/run-archive.ts`,
  `src/object-store.ts`). With `STRUT_ARCHIVE_S3_BUCKET` set (or
  `createStrut({ archive })`), "evict" means upload first, drop the local
  copy second, restore on read. With no bucket nothing here applies and
  retention deletes as above.
  - **Upload.** The sweep uploads the gzipped `events.jsonl` of every
    finished run not uploaded yet to
    `<prefix>/runs/<workflow>/<runId>/events.jsonl.gz`
    (`RunStore.archiveRun` → `uploadLog`), streamed from the file with
    nothing written to disk first, then checks the object's size against
    what it sent and records it on the summary:
    `parts.log.archive: { key, bytes, size, at }` (`bytes` the log's size, `size` the
    object's). Only the event log: never `callback.json`, `mcp.json` or
    `job-callback.json`. One sweep uploads at most `ARCHIVE_BYTES_PER_SWEEP`
    (4 GiB of log; one bigger log still goes), the logs due for eviction
    first, so a backlog drains over sweeps with no migration; it says
    `[archive] archived N run log(s), 12.3 MB (… bytes); M more wait for the next sweep`.
    A kept or artifact-referenced run is uploaded and stays local.
  - **Evict.** The policy is `retain:`, else `STRUT_RETENTION`, else
    `ARCHIVE_LOCAL_WINDOW` (7 days). A log goes only when the bucket holds
    it: `FileRunStore.evictRun` itself refuses unless `parts.log.archive.bytes` is at
    least the local log's size (a log only grows, so the bucket's copy
    holds a local log no longer than it; a SHORTER local log, a file a
    crash left short, is never uploaded over the bucket's).
    For a log uploaded on an earlier sweep the sweep asks the bucket again
    first (a HEAD of the recorded key and size, in `archiveRun`): an object
    a lifecycle rule expired or someone deleted is uploaded again, never
    trusted, and a HEAD that fails counts as gone (without `s3:ListBucket`
    a missing key answers 403). A crashed run is uploaded, then evicted with its `crashed`
    summary carrying `parts.log.archive`.
  - **A run that goes on.** The record lives on the summary, and a durable
    resume drops the summary before it appends (`clearRunSummary`), so a
    resumed run has no record and is uploaded again, over the same key, once
    it finishes. An upload a resume overtook is not recorded (the log's size
    and the summary's `finishedAt` are checked again under the run's lock).
    An object is read only through a summary's record, and a restore
    refuses an object that does not gunzip to exactly `bytes`.
    `clearRunSummary` itself brings an archived log back before it drops
    the summary (the one pointer to it), and rejects when it cannot: the
    sweep can evict a run between a resume's read of the log and its clear,
    and the run would otherwise go on from an empty log and its next upload
    replace the whole one.
  - **Restore on read.** `getRunEvents`, `tailEvents`, `readLogTail` and
    `repairLog` (a resume's first call) first bring back a log that is in
    the bucket and not on this disk
    (`FileRunStore.ensureLog` → `downloadLog`: written beside the log,
    renamed into place), one restore at a time per run, so every reader
    works unchanged: the run view, the SSE tail, a resume, the verify pass.
    `parts.log` loses `evictedAt` and gains `restoredAt`; the sweep leaves a
    restored log a day (`RESTORED_KEEP_MS`), then evicts it again without
    another upload. `logSize` answers from the record and `logWrittenAt` is
    null: neither restores (boot's resume scan asks `logWrittenAt` of every
    run, and a resume's size cap asks `logSize` before the log is read).
    `getRunStart` reads the log's first line in the bucket (`firstLineOf`)
    and the log stays there: the usage pass asks it of a day's runs every
    hour, and once brought each of their logs back for a day (2026-12-30). A
    restore the bucket fails throws `RunArchiveError` and leaves the summary
    as it was; `GET …/events` answers it 503 `{ error }`, as it does for an
    archived run on a strut with no archive configured (a bucket unset
    later, data moved to another box), which would otherwise read as a
    run with no events.
  - **What restores, and what never does.** A read of a run SOMEONE ASKED
    FOR restores it: the run view (`…/events`, `…/stream`), a transcript,
    provenance, the builder's read of a run, a search of named `runIds`, a
    resume, an explicit verify (`POST …/verify`, `verify_run`,
    `addEvidence`), a conversation page (its turns), a job view (its newest
    runs; one the bucket cannot give back reads as evicted, the job still
    opens). Everything strut does by itself, and every walk over many runs,
    reads this disk only through `localRuns(store)` (`RunStore.local`),
    where an archived run reads as an evicted one, or skips an evicted
    summary: the sweep, boot's resume scan, the version counts
    (`GET /workflows/:name/versions`), `stepStats`, a package build's
    suggestions, the builder's default search (the newest N runs), the
    verify pass strut makes when a run ends (so a work with old members is
    not restored at every turn's end), a conversation's jobs backfill, and
    the PUBLIC doors (`publicRoutes`, the public view's node index): an
    anonymous caller walking a public workflow's run ids must not be able
    to restore its archive. `graph/project` builds its own store with no
    archive. A new walk over many runs must use `localRuns` too, or it
    pages the whole archive back in.
  - **A bucket that fails.** Each sweep first asks `checkArchive` (a HEAD of
    `<prefix>/archive.json`, written the first time): when it fails the
    sweep uploads and evicts nothing and says so in one line
    (`[archive] the bucket does not answer, so this sweep archives and
    evicts nothing: …`); an upload or a check that fails mid-sweep stops it
    the same way (`[archive] the bucket failed, so this sweep archives and
    evicts nothing more: …`).
    Boot says once `[archive] on: finished runs' logs go to s3://… before
    they are evicted`, or that the bucket does not work.
  - **One store.** `createStrut` gives the archive to the run store it has
    (`RunStore.useArchive`), the host's own `FileRunStore` included (mcp's
    lab passes one). A store that cannot take one (memory) runs with the
    archive off, with a warning. Deleting a workflow deletes its runs'
    objects (`deleteRuns`, not waited for).

- **`params` = the experiment surface.** A workflow may declare a
  top-level `params:` block of tunable default knobs (prompts,
  thresholds, sample sizes). Step configs reference them via
  `{{ params.* }}`, parsed in `workspace.ts:loadFlowYaml` and seeded
  into runner scope as `{ ...flow.params, ...runOverride }` (see
  `executeFlow` in `runner.ts`). A `{{ params.x }}` inside another
  param's value is resolved once at load, from the defaults
  (`resolveParamSelfReferences`); one naming a param the workflow does
  not declare is left as written, so a prompt param can teach the
  syntax. Deliberately distinct from `input`:
  `input` is the run *subject* (validated, no defaults), `params` is
  *how* it's processed (all defaults, sparsely overridden per run via
  `POST /run { params }` / `runWorkflow({ params })`). Override
  precedence: step Zod `.default()` < `params` default < per-run
  override. Subflows use their own `params`; the parent override does
  not propagate — a `subflow` step's own `params` config overrides the
  child's defaults for that call (a run's keyed `paramOverrides[child]`
  still wins). **`paramOverrides`** (`POST /run { paramOverrides }`,
  `RunOptions.paramOverrides`) are a run's overrides keyed by workflow
  name, applied at every level of the run's tree, so a run reaches a
  knob in a subflow two levels down where flat `params` reach only the
  entry flow. For each flow its `params` defaults lose to
  `paramOverrides[flow.name]`, which also beat a `subflow` step's own
  `params`; only the entry run's own `params` beat them (runner.ts
  `executeFlow`). A branch's `params` would be applied this way
  (specs/EVAL_SPEC.md §4, not built). This is what lets overnight
  experiments sweep 100 prompt variants as 100 **runs** (logged in
  `run.json`) rather than
  100 workflow versions — promote a winner by editing the `params`
  default and publishing one new version.

- **`input:` = the declared run payload (optional).** A YAML workflow may
  declare a top-level `input:` block — `name: { type: string|number|boolean|json,
  required?, default?, description? }`, required unless it has a `default` or
  says `required: false` (`src/input-block.ts`). `flowFromYaml` turns it into
  the flow's Zod `input` schema (the runner already validates against it
  before any step runs; unknown keys are dropped) and keeps it on
  `Flow.inputBlock`, which `GET /workflows/:name/flow` returns as `input` and
  the Run popover builds its form from. Absent: `z.any()` as before, and the
  popover infers the form from `{{ input.* }}` references (`web/src/run-inputs.ts`).
  Either way the steps' schemas are consulted for one more thing: an input
  that `graph/graph-get` resolves BY NAME (`name: "{{ input.x }}"` with a
  `node_type` that is a literal or a `{{ params.X }}` the params answer) is a
  node name, and ConfigField offers a typeahead over `GET /graph/names?type=&q=`
  for that type (`GraphReader.namesLike`: a case-insensitive name-contains
  read, prefix matches first — not the fulltext search, whose whole-word +
  fuzzy matching answers "Med" with "Medical", never "Medicine";
  `nodeLookups` / `applyLookups`; `FieldDesc.nodeType`). The step
  declares which field is a name and which sibling holds the type —
  `.meta({ lookup: { typeField: "node_type" } })`, passed through
  `zodToFields` as `FieldDesc.lookup` — the YAML declares nothing, and the
  UI picks the read it calls, never the workflow. Free text stays.
  A bad block fails the publish (`assertValidWorkflowYaml`, every backend), so
  it never hides a workflow behind a load error.

- **DAG execution via `depends`**. Steps have an optional `depends`
  field (`string | string[]`). If set, the step waits for those
  dependencies before running. If omitted, the step implicitly
  depends on the previous step in the array (sequential by default).
  `depends: []` means no dependencies — the step runs immediately
  in parallel with others. The runner launches all steps via
  `Promise.all`, each waiting on its own deps internally.

- **No `parallel` step type**. Parallelism is expressed purely via
  `depends`. Two steps with the same `depends` run concurrently.
  A downstream step with `depends: ["a", "b"]` waits for both.

- **Control flow steps** (`if`, `loop`, `subflow`) are intercepted
  by the runner before registry lookup. Their config is NOT
  pre-resolved by `executeStep` — they manage their own template
  resolution (see `SELF_RESOLVING_STEPS` set in `runner.ts`). This
  is because `loop`'s `until` references `$current` which doesn't
  exist until iteration time.

- **Expression evaluator** (`expr.ts`) is a one-pass recursive
  descent parser that evaluates as it parses. `? :`, `&&`, `||` and `??`
  SHORT-CIRCUIT as in JS: the part the operator rules out is parsed under a
  `skip` depth — syntax still checked, nothing looked up, read, indexed or
  called — so `xs.length > 0 ? xs[0].n : 0` holds on an empty list (before
  2026-11-09 both branches ran, and a builder's workflow failed its last
  step on exactly that). The static validator checks a skipped part's roots
  like any other. No function calls in v1.

- **The global regex issue**: `TEMPLATE_RE` is a module-level
  `/g` regex. `resolveTemplate` uses a non-regex check
  (`indexOf("{{")`) for the single-expression fast path to avoid
  the greedy backtracking bug with multi-segment templates.

- **Templates must be quoted in YAML.** A value starting with `{{`
  is parsed by YAML as a flow-mapping, so `pull_number: {{ input.x }}`
  silently becomes an object (`{ "[object Object]": null }`) → the step
  fails with a baffling "expected number, received object". Always write
  `pull_number: "{{ input.x }}"`. A sole `"{{ expr }}"` still preserves
  the value's real type (number stays number). `publishWorkflow`
  **lints for this** (`workspace.ts:assertValidWorkflowYaml`, detects the
  parsed `[object Object]` corruption signature — so it doesn't
  false-positive on `{{ }}` inside block-scalar message bodies) and throws
  an actionable error instead of writing a broken workflow. The AI builder's
  system prompt also carries the quoting rule.

- **`_metadata.json`** in each workflow dir tracks versions and the
  active version. In `steps/custom/_metadata.json` it tracks
  per-step `{ active, versions, publisher? }` keyed by full
  slash-name (e.g. `"gitree/save-feature"`), where `versions` maps
  each version id (`v1`, `v2`, …) to `{ createdAt, description?, hash }`.
  The engine can run without these files but the UI needs them.

- **Custom steps are versioned** (like workflows). `publishStep`
  is keyed by content hash (`src/version.ts`) but labeled with
  sequential `vN` ids: identical content re-activates the existing
  version (no-op if already active; `{ reactivateKnown: false }` skips
  the re-activation, for a caller that wants a UI/API edit kept — strut's
  boot seeders never pass it: a seed always matches git), changed content
  publishes the next `vN`. The active version's source is materialized at
  `steps/custom/<name>.ts` (what the registry loads); every version
  is archived under `steps/_history/<name>/<vid>.ts` for rollback.
  Endpoints: `GET /steps/:type/versions`, `GET /steps/:type/version/:version`,
  `PUT /steps/:type/active`. Versioning is disabled when the registry
  is injected at construction time.

- **A workflow runs a step's ACTIVE version unless it pins one**
  (`src/step-ref.ts`). `type: clip/shout` follows the active pointer, so
  `edit_step` / `PUT /steps/:type/active` changes every workflow that
  names it on their next run — and rolling a WORKFLOW version back never
  rolls a step back. `type: clip/shout@v1` holds that workflow at v1 (custom
  steps only; the `vN` label, never a hash; `@` is reserved in step names).
  The registry stays a flat record of active defs: `resolveStep(registry,
  ref)` loads a pin through the loader `buildRegistry(customDir, {
  loadVersion })` hangs on the registry (`WorkspaceStore.materializeStepVersion`
  — the version written BESIDE the active steps, `<ns>/_<leaf>@<vN>.<hash>.ts`
  in `steps/custom/` or the graph's scratch dir, `materializePinnedStep`, so
  its relative imports resolve as the active version's: a pin holds the
  step's own file, and a helper it imports is the helper's ACTIVE version),
  cached per registry (a version is immutable), and a pin the registry
  cannot honor THROWS before the step starts — never a silent fallback to
  active. Every lookup site goes through it (runner, `agentTools` grants,
  `run_step`, `get_step`, `/steps/:type/schema` + `/source` — so the step
  editor's form is the pinned shape). Events carry the bare `stepType`
  (stats, claims, colors are pin-blind); the executed version is
  `step.start.stepVersion: { version, hash }`, the twin of
  `step.start.subflow`, which verify prefers over `run.start.stepHashes`
  (still "what was active at launch"). `closure.types` strips pins. A run on
  a Concept branch that names a version of the step (`src/branch-versions.ts`,
  docs/knowledge.md) has that one as its ACTIVE version, recorded the same
  way; a pin still wins. **UI:**
  a pinned node shows a pin in its bottom-right corner (`renderPinIndicator`,
  header = the bare type); the step editor (`StepEditFlyout`) has a
  **Version** select for custom steps — *Active (vN)* writes a bare type,
  *vN — pinned* writes `type@vN` for THIS workflow's step only (a workflow
  edit → Publish), with a note when the pin differs from the active version.

- **Custom steps are loaded as `.ts` via dynamic `import()`**
  (`registry.ts:loadStepFile`), so the **host process must run with a
  TypeScript-capable loader** — fine in dev (`tsx`), but a plain
  `node build/index.js` can't import `.ts`. Hosts that serve
  filesystem custom steps in production must register a loader (mcp runs
  `node --import tsx build/index.js`). Consumers using only core/lib or an
  in-code `createRegistry([...])` don't need this. A step file is imported
  under `?hash=` — of its source and of every file it reaches by relative
  imports (`hashedUrl`, src/strut-resolve-hook.ts), the hash the resolve hook
  also puts on each of those imports — so a republished step or helper
  reaches every step that imports it at the next registry build, with no
  restart, and an unchanged file keeps its module. The hook is a
  synchronous one (`registerHooks`, on the importing thread): on Node's hooks
  thread each import waited for an answer from there, and a boot imports
  every step.

- **A registry is built again only when a step has changed.** Building one
  reads and hashes every step's file, and a boot, an install and each
  builder tool ask for a fresh one many times. So `rebuildRegistry`
  (createStrut) first asks the store for its `stepsStamp()`, one small
  query over the custom steps' versions, and keeps the registry in
  force while the answer is the same. Rebuilds run one at a time. Built
  every time: a file workspace, whose files a person may edit in place (it
  has no `stepsStamp`), and a build where a step's sandbox gave no answer
  (`unanswered`).

- **Step registration is filesystem-based.** External services
  register steps by `POST /steps { name, code, description?, publisher? }`.
  Names may be nested (`"gitree/save-feature"` writes
  `steps/custom/gitree/save-feature.ts`) and helper files use a
  leading `_` (`"gitree/_shared"`) — these are saved and importable
  by sibling steps but skipped by registry discovery. A service
  cleans up on shutdown via `DELETE /steps?publisher=X`, which
  removes every step it owns and prunes empty namespace dirs.
  Namespaces are pure naming convention (just slashes in the name) —
  no ownership enforcement, last writer wins.

- **`buildRegistry()` returns `{ registry, sources, unanswered? }`.** The
  `sources` map records where each step was loaded from
  (`"core" | "lib" | "custom"`). Always use this map instead of
  guessing from the name — a custom step like `gitree/save-feature`
  has a slash but is `custom`, not `lib`. The `/steps` endpoint
  uses this map.

- **Runs are stored per-workflow** under
  `workflows/<name>/runs/<runId>/`. Run IDs are millisecond
  timestamps (not UUIDs) for natural sort order and easy
  pagination. Listing runs for a workflow is a single `readdir`;
  `GET /workflows/:name/runs` serves them a PAGE at a time (`?limit=`, 50
  by default, after `?before=<runId>`; `runsPage` in `src/runs.ts`) and
  reads only that page's summaries — a swarm's workflow has thousands. The
  sidebar loads one page and a **Load more** row; a refresh re-reads the
  newest page and keeps the older ones below it. A trial's runs are no work
  done here: the page passes over them, reading on until it is full
  (`runsPageWhere`), so a short page still means no older run; `?trials=1`
  lists them. So does every other list of runs (`leftOutTrial`,
  `workRuns`), docs/knowledge.md "TELLING TESTS FROM WORK". A hidden task's
  run is not there for a step that reads runs, listed or by its id
  (`hiddenFrom`), docs/knowledge.md "A HIDDEN TASK".

- **Runs launch detached; viewing is reattach-by-tail** (the
  background-job model: a run that takes hours, such as a trial batch or
  a chat turn, must outlive the request that started it, a closed
  browser and a proxy timeout; chat turns use the same model,
  src/chat-store.ts). `POST /workflows/:name/run`
  (and `/:version/run`) does **not** stream — it kicks off
  `runWorkflow` **without awaiting it in the request** (`launchDetached`
  in `createStrut.ts`) and returns `{ runId }` (202) immediately. The
  run executes server-side and persists every event to the
  append-only `events.jsonl`; its liveness is decoupled from any
  connection (closing the client, proxy timeouts, etc. can't kill it).
  To watch a run — live **or** after it finished — open
  `GET /workflows/:name/runs/:runId/stream` (SSE). That endpoint calls
  `RunStore.tailEvents`; the file store **tails the events file**: replay
  from byte offset 0 → EOF (history), then follow appends (polling
  `intervalMs`, default 250ms) until the terminal event
  (`run.end`/`run.error`) — or, for a STALE run (no terminal event, no
  controller in this process: cut off by a crash, not resumed), closes
  at EOF (`TailOpts.live`) instead of following forever — then sends a final `done` carrying the
  RunResult. Because the append-only log is the ordered source of
  truth, the history→live join is **race-free** (read to EOF, follow
  from EOF — no sequence numbers, no dedupe), and **one code path
  serves completed and in-flight runs**. It survives a restart and needs
  no process of its own; an in-memory pub/sub would be quicker to tell a
  watcher, but is one process's and loses the live tail on a restart.
  Pass an `AbortSignal` (wired
  to `stream.onAbort` on client disconnect) to stop the tail early.
  `?skip=N` (`TailOpts.skip`) leaves out the first N events — what the
  client already read from `GET …/events`, one gzipped response. SSE is
  never compressed and each event is its own frame, so the web UI's run
  select fetches the log first (one render) and tails from its length; a
  big finished run used to replay through the tail, one re-render and
  layout per network chunk (swarm38, 2026-10-03).
  `RunStore` is the FULL contract (append/finalize + listRuns/
  getRunSummary/getRunEvents/tailEvents/lastRunAt): no endpoint
  capability-gates on the concrete class. A backend without a native
  tail delegates `tailEvents` to `tailFromPolling` (re-read + index
  cursor) — `MemoryRunStore` does, so memory-mode strut has run history,
  SSE reattach, durable resume, and promotions. **Crash caveat:** in-flight *execution* is in-memory, so a
  crash mid-run loses the remaining work (the log up to the crash
  survives); true resume is a later add. The web UI's
  `api.runWorkflow` hides the two steps — it POSTs to launch, then
  `streamRun(name, runId)` reattaches to the tail — so callers see the
  same `(onEvent, → RunResult)` interface as before.

- **Run control** (`RUN_CONTROL_SPEC.md`, `src/run-control.ts` +
  `src/journal.ts`). Every launch site registers a `RunController`
  (createStrut's `trackRun` — superseding the old `activeRuns` set); nested
  launches attach to the parent's controller via `parentRunId` (set by
  meta/run-workflow + the lab's optimizer from `ctx.runId`), so
  cancel/pause apply to WHOLE SUBTREES. All control is cooperative: the
  runner awaits `checkpoint()` between DAG steps / loop+foreach iterations /
  retry attempts; the agent step checkpoints between tool calls
  (`prepareStep`); code steps with long loops opt in via
  `ctx.control?.checkpoint()`. Endpoints:
  `POST /workflows/:name/runs/:runId/{cancel,pause,resume}`. Cancel
  finalizes honestly as `status: "cancelled"` (never the error path).
  Durable resume replays the journal (`step.end` outputs keyed by path →
  `step.replayed` events, zero cost) and re-executes from the first
  incomplete path — valid for stale (crashed), error, and cancelled runs;
  a successful run needs `from: <stepPath>` ("re-run from here", which
  drops the target + transitive dependents + later loop iterations).
  `run.start` records the workflow content hash (resume refuses a changed
  DAG unless forced) and per-run params. `{ version: "active" | "vN" }`
  resumes onto that version instead (§5.4): the top-level steps that
  changed re-run with everything downstream, the rest replays, and
  `run.resumed` records the new `workflowHash` + `changed` — the run's
  version from then on (`executedWorkflowHash`). The UI's Resume and
  Re-run from here, the builder's `resume_run` and `meta/resume-run` (a
  run of an unsealed workflow billed to the calling run's principal) send
  `"active"`; boot's auto-resume never moves a run. One function behind
  all of them (`resumeRun` in createStrut). Nothing leaves a run stale
  short of the process dying (§5.5): an error a step lets escape fails
  that step (`src/escaped-errors.ts`), and a throw past the runner's own
  handling or a failed launch settles the run as an error
  (`settleUnfinishedRun`, runner.ts). Iterative code steps consume
  `ctx.journal` to resume completed iterations (harvey/evolve-loop does).
  A step can keep records of its own beside the log while it runs
  (`ctx.records`, `RunStore.appendStepRecord`), dropped when it ends: an
  `agent` step the process died in goes on from the turn it banked there
  instead of starting it over (docs/agent-step.md "A turn a restart cut
  off").
  A step whose run held something in this process's memory puts it back
  when it is replayed: `StepDef.onReplay(cfg, ctx, output)`, called with
  the step's resolved config before its `step.replayed`, as one unit of the
  run (a throw fails the step). `job/dir` and a kept `git/checkout` take
  the job's hold again there (`reholdJob`, src/jobs.ts): a park or the dead
  process let it go. When another run took the job meanwhile the resumed
  run WAITS for it to let go — live, cancel and pause looked at every
  250 ms, told at once when the hold goes — never `job_busy:`, which stays
  a fresh launch's answer.
  A durable resume drops the attempt's `run.json` first
  (`RunStore.clearRunSummary`), so a summary always means the latest
  attempt finished and a resumed run reads as live everywhere. A log over
  `STRUT_RESUME_MAX_LOG_BYTES` (64 MB) is never read: the boot scan skips
  it by its size, `POST …/resume` answers 413. The boot scan's crash-loop
  guard (5 durable resumes) does not count a resume after a CLEAN STOP:
  `strut.markCleanStop()`, called by the default server's SIGTERM handler,
  writes `<dataDir>/stopped.json`; the next process takes it as it is
  constructed and marks its resumes `run.resumed { planned: true }`
  (RUN_CONTROL_SPEC §5.3). A run that lives through many updates and
  backups is not taken for a crash loop.

- **Parked runs — a run that waits outside memory** (`src/park.ts`,
  RUN_CONTROL_SPEC §5.6, plans/human-steps.md §2). `ctx.park("<prefix>:<id>")`
  never returns: the step, and its dependents, wait; other branches run to
  their end; a `foreach` goes on past a parked iteration and parks at the
  end on all of them. Not an error (no retry, no `onError`, no
  `step.error`): `step.parked { on }`, then `run.waiting { on }` (not
  terminal) and a summary with `status: "waiting"` + `waitingOn`, and the
  run leaves memory — no controller, no `run.end` callback, no verify pass
  or projection (`RunEndInfo.parked`), not in the scheduler's overlap. A
  SOURCE registered under the prefix (`strut.parking.register`) wakes it:
  the durable resume, `run.resumed { woken: true }` (not counted by the
  crash-loop guard), on the run's own version; parked steps run again from
  the top and must find what they started by `runId` + `path`. Wakes are
  coalesced (`createStrut({ wakeDelayMs })`, 1 s), held while the run is
  live or the server drains, and checked against each source right after a
  park; the waiting runs are kept on file so a registration at the next
  boot wakes what settled meanwhile. A source kept by STEPS wakes with
  `ctx.services.parking.wake(workflow, runId)`: "look again", for a run
  whose own steps then decide (one that comes early costs a replay, one
  for a run that does not wait is dropped). The package that answers the
  `human` step is such a source (`human:<package>:<id>`,
  src/human-provider.ts, docs/tasks.md). `POST …/cancel` on a waiting run
  finalizes it as cancelled at once and tells the sources; `POST …/resume`
  wakes it by hand. A LIVE run whose controller is cancelling ends
  `cancelled`, never `waiting`, even when every branch left open parked
  (the cancel came after their last checkpoint — a woken run cancelled
  while its parked steps run again): `run.cancelled`, and its end hook
  (`RunEndInfo { status: "cancelled", waitingOn }`) tells each target's
  source, as a cancel of a waiting run does. So does a run cancelled while
  a branch is still running beside one that parked (a `human` step beside
  a watch loop, an iteration of a `foreach` after one that parked): the
  cancel wins and carries their targets (`cancelWithParked`), so no task
  is left open for a worker to pick. And a cancel that comes while the run
  is being written down as waiting, past the runner's last look at its
  controller, is done as it leaves memory (`trackRun`'s untrack, as a cancel
  of a waiting run). A park lets go of the run's
  job; on any durable resume `job/dir`'s replay takes it again
  (`StepDef.onReplay`, above). A park fails the step (`park_refused:`) where nothing
  could wake the run: no source for the prefix, a single-step run, a
  public run, an agent's tool call; `ctx.parkRefusal(prefix)` asks first,
  for a step that must not start what it would wait on. The UI shows
  `waiting` on the run, an hourglass on a parked step's node, and what it
  waits on in the run overview and the step's flyout. The `human` core
  step (specs/SPEC.md §4.1.9) parks on the package that answers it, above.
  Strut's own source is the proposals, `proposal`: a
  host-gated step of a workflow asks and parks on its proposal
  (`requireApproval`, [jobs](jobs.md) "PROPOSALS"); once it is applied,
  rejected or failed, only a run parked on it wakes (an agent's proposal
  from a run waiting on something else does not), and a cancel of the
  waiting run rejects a proposal still pending.

- **`RunStore.append/finalize`** take `(workflow, runId, ...)`
  — the workflow name is the first param. `MemoryRunStore` keys
  by `"workflow/runId"` internally; use `store.getEvents(wf, id)`
  and `store.getSummary(wf, id)` in tests.

- **Deleting a workflow** (`DELETE /workflows/:name`, gated; the Workflow
  flyout's footer). Three layers, in order: `automations.forget` drops its
  schedules from the tick loop, `RunStore.deleteRuns` removes its run
  records, `WorkspaceStore.deleteWorkflow` removes every version + metadata
  (`rm -rf` of the workflow directory on files; soft-delete on the graph —
  nodes stamped `deleted_at`, their edges hard-deleted — with schedules /
  owner / cap / category cleared FIRST — the node writer restores a
  soft-deleted node on a key match, so a later publish under the same name
  must come back clean; it comes back with only the edges the publish writes). 409 while one of its runs is in flight;
  the run artifacts under `artifacts/<runId>/` are not touched.

## Files

What each file and folder in this area is, in the order of the tree.

### `src/core.ts`

flow(), step(), defineStep(), services bag, all types; the five output markers — withAccessedNodes / withMessages / withMedia / withStop / withUsage (readers accessedNodesOf / messagesOf / mediaOf / stopOf / usageOf): non-enumerable, so invisible to {{ }}, JSON, the event log and run.json. withUsage (what a step's model calls spent) is TAKEN off the output by whoever lifts it onto `step.end` as `modelCalls` / `usage` / `cost` (`takeUsage`), so a pack or subflow handing the same object on never reports it twice; `RunSummary.totals` is their sum (`tallyUsage`, store.ts)

### `src/expr.ts`

{{ }} template evaluator (recursive descent, one pass; `? :`, `&&`, `||`, `??` short-circuit — the part ruled out is parsed under a `skip` depth and never evaluated; `?.`; whitelisted array methods + arrow lambdas; every read-off-nothing error names the fix)

### `src/search.ts`

searchSteps / searchWorkflows: the one matcher behind the sidebar filters, the Add Step picker and `GET /workflows?q=` — every word must hit the name (or the category / description), name hits rank first. The web UI imports it from here

### `src/input-block.ts`

the optional YAML `input:` block → the flow's Zod input schema; kept as Flow.inputBlock for GET …/flow + the Run form

### `src/step-ref.ts`

`type: name@vN` — a PINNED custom-step version (parseStepRef / baseType); a bare type runs the active version. Events keep the bare `stepType`; the pin rides on `step.start.stepVersion`

### `src/runner.ts`

execution engine: DAG (topological), retry, onError, control flow, journal replay; each run's view of the services bag (`bindPrincipal` — `secrets` and `llm`, the grants it bills, bound to the run's principal —, `bindPublic` — a stranger's run opens its sessions under `public/` and gets no `llm` —, `bindPeer`, `bindHost` — a host's run's sessions under `host/<name>/`, plans/jamie-in-tribes.md §5.1 —, `bindApp`, `bindAuthoring` — a run this one starts through `services.authoring` (meta/run-step's one-off run, meta/run-workflow's child) is handed this run's `RunCaller`: its origin when that bounds (peer, host, public, app; never a check's or a schedule's) with `peerPerson`, `host`, `credit` and `continues`, its app and its cost cap, so the nested run gets these same views and the app's reader of the graph, what this run's own tool call gets and never more; set over whatever a step sends, recorded on its `run.start` like any launch's and read back by a resume; its steps get `ctx.nested` (`RunOptions.nested`, not recorded), so it is never a page's own call (run-step.ts `pageCall`); `ctx.test` and `ctx.unknownActor` (a name only a peer or a stranger gave) carry over the same way, and a job such a run starts keeps the second —, `bindBranch` from branches.ts, `bindTrial`, `bindNodeFiles` from node-files.ts — the run's id on each version of a node's files it writes —, and `bindGraph` from graph-writes.ts, flushed at the run's end). A run a package's `on:` started (src/packages/on.ts, docs/packages.md) carries `RunOptions.onWrite` (`OnWriteMark`, core.ts): on `run.start`, kept by a resume (journal.ts `readRunStart`), handed to `bindGraph` so its writes start nothing of its own package and nothing past the chain's end; a trial's writes start nothing (`bindGraph { trial }`). A TRIAL (`RunOptions.trial`, `RunTrial` in core.ts; src/trials.ts, docs/knowledge.md "Trials and tests") is a launch-level field shaped like the branch below: on `run.start` and the summary, `ctx.trial`, kept by a resume, inherited by every run the run starts, never in `input`; `bindTrial` makes its automations refuse, and the steps that would start a job, record a proposal or reach another strut hold from `ctx.trial`. With a `cut` (a test on a past job) it hands the bag's doors over as they were then and with their reads alone: `withCut` for the graph, `doorsAsOf` (src/job-case.ts) for authoring, the apps, the branches, the page changes, the tests and a node's claims, `bindNodeFiles`'s `refuse` for the files on a node. A run's Concept BRANCH (`RunOptions.branch`, src/branches.ts): the launch's, else the branch of the bag it was launched with (a step's `ctx.services`, already on one — naming another is `branch_fixed:`); a branch that does not exist (`services.branches`) fails the run at its start (`no_branch:`, like an input that does not parse); recorded on `run.start` and every summary, handed to every step as `ctx.branch`

### `src/output-cap.ts`

the step OUTPUT cap (`STRUT_STEP_OUTPUT_MAX_BYTES`, 8 MB as JSON): `outputTooBig` — the error the runner throws for a step, loop or foreach iteration output over it and `wrapToolsWithEmit` for a tool result, naming the size, the cap and the artifacts convention; `fmtBytes` / `positiveBytes`, shared with the resume log cap (`STRUT_RESUME_MAX_LOG_BYTES`, createStrut.ts)

### `src/run-control.ts`

RunController: cooperative cancel/pause/resume for run TREES (RUN_CONTROL_SPEC.md); isAncestorRun reads the tree through a step's `ctx.control` (what lets a child run share its parent's job directory)

### `src/escaped-errors.ts`

an error a step lets ESCAPE (a callback's throw, a promise it never awaits) fails that step instead of ending the process: `guardEscapes` runs a step's `run()` (and each tool-step an agent calls) in an AsyncLocalStorage scope, `installEscapeGuard` (createStrut, `escapeGuard: false` to opt out) adds the process's uncaughtException / unhandledRejection handlers that find the scope and fail it; an escape no step owns is logged, the server keeps serving (RUN_CONTROL_SPEC §5.5)

### `src/park.ts`

PARKED RUNS (plans/human-steps.md §2, RUN_CONTROL_SPEC §5.6): a run that waits for something outside it leaves memory and comes back by durable resume. `ParkedError` / `isParkedError` / `mergeParked` (what `ctx.park("<prefix>:<id>")` throws; the runner's `step.parked`, `run.waiting`, the `waiting` summary with `waitingOn`), `cancelWithParked` / `parkTargets` (a cancel beside branches that parked carries their targets to the run's end), `parkPrefix`, the WAITING INDEX (`FileWaitingIndex`: one file a run under `<dataDir>/parking/` until it really ends; `MemoryWaitingIndex`) and `createParking` — the wake's bookkeeping over seams createStrut fills: `register(prefix, { settled, cancelled? })` → `{ wake(workflow, runId) }` (registering asks the source about every run already waiting on its prefix: a settle across a restart wakes at the next boot), `parked` (indexed, each target asked whether it settled: no lost wake), `released` (a wake held while the run was live goes when its controller lets go), `ended`, `cancelled` (each source told), `flush` (the drain lifted); wakes for one run within `wakeDelayMs` are one resume. `strut.parking.register` is the door; the bag's `parking` is what `ctx.park` asks (`accepts(on)`) and how a source kept by steps wakes a run (`wake(workflow, runId)`, the same wake a registered source's waker makes)

### `src/journal.ts`

resume journal: step.end outputs → {path→output}; `from` invalidation; `changedSteps` / `invalidateSteps` — a resume onto another version re-runs what changed (§5.4); `executedWorkflowHash` — the version a run executes now (the newest durable `run.resumed`'s, else `run.start`'s)

### `src/store.ts`

RunStore interface (writes + reads + tail) + FileRunStore + MemoryRunStore + tailJsonl / tailFromPolling. `moveRuns(from, to)` (optional) lists a workflow's past runs under its new name (an app's, published to a linked server): the logs stay where they are and `run-moves.json` says so. Keys are workflow names, plus two non-workflow buckets no workflow listing can see: `step:<type>` → steps/<type>/runs/ (kept run_step runs), `check:<id>` → checks/<id>/runs/ (paid check runs; the verifier keeps their spend tally beside it, checks/<id>/spend.json — src/check-spend.ts). The archive tier's store half (`useArchive`, `archiveRun`, restore before a read, `local()` / `localRuns` for scans): "The archive tier for run logs" above. A step's own records (`appendStepRecord` / `stepRecords` / `dropStepRecords`, optional): `<run>/steps/<encoded path>.jsonl` beside the log, served by nothing, gone with the run's eviction; the runner hands them to the step at that path as `ctx.records`, and the step drops them when it ends — the agent step banks its turn there (docs/agent-step.md "A turn a restart cut off"). A run's recorded model calls (`putModelCalls` / `modelCalls`, optional): `<run>/calls/<encoded name>.json`, one per agent loop, written whole (beside and renamed in place), kept with the run and gone with its eviction or delete; the runner hands them to every step as `ctx.calls` only when the run's trial asked (`RunTrial.record`; docs/models.md "Recorded calls")

### `src/run-archive.ts`

the archive tier's transport (plans/run-archive.md): `archiveFromEnv` (STRUT_ARCHIVE_S3_* → a `RunArchive`: an object store, a prefix, a label), `uploadLog` / `downloadLog` (a log file gzipped to an object and back, each checked by size), `checkArchive` (the probe), `forgetLogs`, `RunArchiveError`

### `src/file-response.ts`

a file on this disk as an HTTP response (`fileResponse`: streamed, its length, an etag, one byte range; `byteRange` reads the `Range` header): what the two file routes answer with, "Artifacts" above (HTTP)

### `src/artifacts-archive.ts`

a run's files and the archive bucket (`archivedArtifacts`: the artifacts capability over the run folders, the per-run index, and the sweep that uploads and takes files off this disk; `FILES_LOCAL_MS`, `FILES_SWEEP_MS`): "Artifacts" above

### `src/object-store.ts`

the `ObjectStore` boundary: put (streamed), get (streamed), head, delete, no listing. `S3ObjectStore` on the AWS SDK (`@aws-sdk/client-s3` + `lib-storage`, loaded by the first call; credentials from a key pair, else a named profile of `~/.aws/config` (`STRUT_ARCHIVE_S3_PROFILE`), else the default chain; path-style on a custom endpoint; request and response checksums `WHEN_REQUIRED`, since the SDK's default breaks S3-compatible stores; 10 s connect and 60 s idle timeouts) and `MemoryObjectStore` for tests. The contract is `src/test-util/object-store-conformance.ts`, run on memory by `npm test` and on a real store by `npm run test:archive`

### `src/closure.ts`

what a flow can EXECUTE: walkSteps (loop/foreach bodies, onError), flowClosure (nested subflows via the workspace, agentTools grants — one read from params alone, `"{{ params.tools }}"`, is read off every params the frame may run under: its own defaults and what a subflow step hands it; any other templated grant is UNREAD, and the sealed check refuses it; templated/missing child → unresolvable), stepHashesFor → run.start.stepHashes; grantParams / grantWidenedBy — the params keys a flow's `agentTools` read are GRANTS, and a launch's `params` override (meta/run-workflow) may narrow them, never widen them, and the keys an `approve` list reads only GROW (every step the flow's own approve keys gate stays gated — a builder may not relaunch `builder` with `approve: []`): both sides expanded through the registry, every other key a knob

### `src/step-stats.ts`

GET /steps/:type/stats — the Step Info flyout's Usage: workflows whose active version can run the type (direct, or via subflow) + execution counts summed from their runs' `RunSummary.stepCounts` (written at finalize; older summaries backfilled from the log on first read) and the `step:<type>` bucket — over the newest `RUN_LIST_SCAN_MAX` (1,000) of those runs across every key, no further (`scanned`, and `more` when older ones were not read)

### `src/run-step.ts`

runSingleStep (one step, in memory, optional cassette; under a job, never a line on the job's run list — `RunOptions.offJobList` — since its log is not kept) + runStep — the run_step surfaces: settles whether the run is kept (the step has claims, or `keep: true`), records stepHashes, then persists a kept run under `step:<type>` (plans/claims.md §3); `events: false` (the app door, which reads the output alone) hands no events back and skips the step-hash read for a run that is not kept. `RunStepOptions.app` (the app door's stamp, plans/apps.md §5) → `ctx.app` for the step and `app` + `actor` on a kept run's summary. `RunStepOptions.literalConfig` (`RunOptions.literalConfig`, the root frame's alone, cleared for a subflow's): the config is data, never resolved as a template — the app door's call with no `input`, so a person's text holding `{{` reaches the step as typed. Not the public tool door's trick (`inputTemplates`: the config as the run's input), which would put a `redact` field such as secret/add's value on `run.start`, which `onRunEvent` hands every listener. `RunStepOptions.caller` (`RunCaller`, runner.ts `bindAuthoring`): the run meta/run-step is called from — its origin, app and cost cap on the step's run, which is `nested`, never the app's package lookup (`app` alone sets that). `pageCall(ctx)`: is this a PAGE's own call — a single-step run with `ctx.app` that is not `ctx.nested`; every check that lets only a page's own call through (`requireAdminPage`, `adminPageCall`, `requireAccounts`, `requirePersonOnJob`, `workerCall`, secret/add, proposal/decide|list|get, github/merge-pr, knowledge/cycles) asks it, and the graph's `ui` reader is that call's alone (graph/scope.ts `readerKindOf`, which keeps the rule as text). `workflowStep(ctx)`: is this a step of a workflow's run — never an agent's tool call (`ctx.agentTool`), a single-step run (`RUN_STEP_FLOW`: `step_run`, `meta/run-step`, `POST /steps/:type/run`) or a proposal's apply (`ctx.proposal`); `place/post` asks it (plans/place-posts.md ruling 2)

### `src/runs.ts`

RUNS as a capability (plans/apps.md §5): the contract (`RunsCapability`: list / get { wait } / events { skip } / launch { key } / cancel / workflow / files / transcript { full }) the `run/*` lib steps are thin over, built by createStrut into `ctx.services.runs` over the same layers the run routes call (the store, the controllers, `launchDetached`, `controlLiveRun`, `artifactRefs`, `readTranscript` — the transcript route's own read), and `provenance` (optional on the interface: an embedder's own may lack it) over the RAW log; here the pure parts — the list filter (`matchesRunFilter`: status, since, automation, job), the event cap (`capEvents`: 5 000, the head + the terminal event, `slimEvent`), the file result (`fileResult`: text or base64, 2 MB), the transcript cap (`capTranscript`: 2 MB of JSON — long strings cut to head + tail at 64k, then 16k, then 4k chars, then the middle left out after the system prompt and the task, never a tool result without its call; `truncated` says what went). Every method refuses a sealed workflow by name: a model's door, like the meta/* twins. The secrets a step makes for a run's launcher are read off the log by src/run-secrets.ts, below. A TEST ON A PAST JOB (`RunTrial.cut`, docs/knowledge.md) reads the runs of then: `runSeen` (one launched before the cut, as it was `then`, or one of the same sample's, `all` of it: `ofSample`, the same case under the same job) and `runsAsOf` (a view of the run store, which leaves out of the former the events from the cut on, and its summary when it ended since: run/get and run/list say it is running, and run/files has none of its files, which carry no time), asked through the caller's `trial` and `trialJob` (`RunCaller`; `TrialCaller`, the last argument of the authoring reads behind meta/list-runs, meta/get-run and meta/search-runs), which `bindTrial` in the runner sets on every call; one it may not see answers as one that is not there

### `src/run-secrets.ts`

A RUN'S SECRETS (`StepDef.secretOutput`, core.ts): output fields a step's type declares a secret it made for whoever started the run (`channel/device-token`'s `token`; a package's camera token, stakwork/teleop's `livekit-token`). The log keeps them, since the launcher reads them there. The runner names them, never their values, on the step's `step.end` (`RunEvent.secretOutput`, runner.ts `secretOutputOf`), so any reader of a log can blank them with no registry; a log from before that falls back to the registry's declaration. `secretsReader` / `runSecrets` read the values off each `step.end` (a value under 16 chars is never one), `blankSecrets` puts `"[secret]"` wherever one appears, inside a longer string too (a link, a copied config, a task's payload), and `launchedBy` says whether a reader started the run (its `run.start` actor, from the same app). Who blanks them for anyone but the launcher: createStrut's `asReadBy` (the runs capability's get / events / transcript / provenance) and `httpReader` (the HTTP run reads — summary, events, live stream, transcript, list — where the deployment key's equal reads them whole); the public view's run reads (src/public-routes.ts) for a visitor who did not start the run; and the graph's projection of a run (src/graph/projector.ts `projectRun`), which every graph reader reads. Not covered: a subflow that returns one (the parent's log does not know it is one), an agent's tool call of such a step (its `step.end` is the tool's), the events sink, a run's callback and a job's record, which go to the box's own integrations. `src/run-secrets.test.ts`.

### `src/provenance.ts`

the SPOT CHECK's engine (plans/spot-check.md): `buildProvenance(events, subject)` — where one thing a run made came from, read off its RAW log (tool inputs whole on `step.start`, tool outputs whole in the agents' transcripts on their `step.end`, by `toolCallId`). A subject is a `value` as shown plus, when known, an address: `cell` (a sheet range; `spreadsheet`), `node` (a ref_id), `file`. The answer is its MOMENTS, oldest first, each a tool call or step: `wrote` (into a cell — a sheet write's ranges laid out cell by cell from the top-left, so a block anchored at one cell counts — a file the editor wrote, a node a graph write named, a writing step), `used` (in a command, a query, a prompt, a step's config), `read` (out of a call, a step, the run's input); `exact` by address, else by content (`needleOf`: a number in any spelling — `$54,853` finds `54853.4413`, a percentage its ratio — a passage by up to three windows of it, quotes / dashes / a source file's escapes normalized; a value under three significant digits or six characters is followed by address only). A `wrote` or `used` call carries the agent's words before it (`why`), a write the three calls before it (`before`); a cell's formula gives `refs` + `literals`, a passage the cells it cites (`refs`) and the numbers it states (`figures`), a snippet the cells it cites (`cites`) — each a subject of its own. At most 60 moments, every exact one kept. Pure; `RunsCapability.provenance` and `run/provenance` serve it

### `src/run-view.ts`

the run VIEW the builder reads (get_run + meta/get-run, via readRun in authoring.ts): foldRun (the event log → the step tree, by path: `wf/sub/child`, `wf/each#3`, `wf/agent/042-bash`, `wf/step/onError`; an agent's `#turn/0` marker and `reply.delta` are left out) + buildRunView — ONE level open (`path` picks which; that node is `focus` with its payloads), everything below rolled up (count / status histogram / by step type / last ids), the deepest errors first with the siblings before each, long lists kept head + tail + errors with `{ omitted }` gaps, previews, and a char budget (20k) that tightens in fixed levels and says so in `hint`. Size follows the DAG, never the execution; a transcript is never in it

### `src/workspace.ts`

WorkspaceStore interface + FileWorkspaceStore (alias WorkspaceManager): versioning, _metadata.json, YAML loading; `listWorkflowSources` / `listStepSources` are every ACTIVE source in one read (what a boot's claims pass and first history snapshot take, never one query each); `listWorkflowMetadata` / `listStepMetadata` are every record in one read (two queries on a graph, no source), for a fold over every item; `snapshot()` / `moveAside()` — the file store's half of the one-shot fs → graph import (graph/fs-import.ts). A workflow name may carry `/` (`acme/linear/sync`, `validateWorkflowName`): nested folders on disk, one URL segment encoded (`%2F`) on the wire, and the whole root of every event path (`acme/linear/sync/fetch`) — a step reads it as `ctx.workflow` (`workflowOf`, core.ts), a fold from the run's `run.*` event, never `path.split("/")[0]`. `Upstream` (plans/marketplace.md §3) on workflow, step and app versions, carried forward by every publish over the name; `job` and `runId` beside a version's `source` and `actor`: the run that published it and the job that run belongs to, on all three kinds, passed by every step that publishes from a run (`publishedFrom(ctx)`; for an accepted proposal, the run that proposed it) and by no route, seed or package sync. WHO MADE A VERSION (`actor`, `job`, `runId`) IS ONE PUBLISH, NEVER A MIX: the first of its content. Known content published again changes none of the three, whoever sends it: under its own label, under another one (which reads as the first publish's, its door too), or as a `stamp`, which sets only its door (`source`) and `upstream`; a seed's publish may still fill in `source: seed` where no door and no person is recorded. An item deleted and published again is new: it names this publish alone, on every store. A version a TEST publishes (`ctx.test`: a trial, a check's run, and any run one of them starts) names its run and no job, and so does one a person accepts of what a check's run proposed (`Proposal.by.test`). First is first: content a test published stays without a job when a job publishes exactly the same later. A version published under a name NOBODY HERE KNOWS (`ctx.unknownActor`: another strut's key gave it, or a stranger did) keeps the name and links no `Person`; a job such a run starts, a run a package's `on:` starts for it and strut's own next turn of that job (its checks, its follow-up) record it on `run.start` (`unknownActor`, left out where the run's `origin` says it), so a resume still knows when the run that said so is long gone. Not `run/launch` nor `conversation/start`, which carry the name alone. A version made before the fields existed has none; `activate: false` records a version without moving the active pointer; a publish of a NEW workflow or step name under an INSTALLED package's prefix is refused unless it carries that package's `upstream` (`refuseUnderInstalledPackage`: only the install adds a name there; an edit is a fork) — or the package is OPENED here as a git repo (`setOpenPackages`, createStrut over src/packages/repos.ts: its author adds items there, and a Commit writes them). `deleteWorkflow` on files removes the workflow's own files, never its `runs/` (the run store's) `runsAs(ws, workflow, work)`: WHOM A RUN NOBODY LAUNCHED ACTS AS (stadeum plans/software.md §5, item 15) — the workflow's OWNER, with their secrets and on their bill, and nobody else; with none, `{ error: "nobody to run as: …" }` saying what to do (`PUT /workflows/:name/owner`, `POST /actor/claim`). The one place such a person is named: the scheduler's fires call it (docs/automations.md), and so will any other work a package sets up that no person launches.

### `src/storage-conformance.test.ts`

the storage boundary's spec: one suite per layer, run over every impl

### `src/capabilities.ts`

the standard services bag steps build on: http (fetch-like, plain result), secrets, artifacts (per-run files), shell (subprocesses), jobs (a job's holds, jobs.ts) — every one recordable by cassette.ts + secret-safe; the `StrutCapabilities` type also names what the server or a host adds, `llm` among them (grants of model calls for a machine outside strut, src/mothership.ts; docs/models.md "Grants")

### `src/extensions.ts`

the GENERIC extension points a feature registers into (no feature words in it; privacy/boundary.test.ts enforces that): `registerModelWrapper` (`resolveModel` hands every model it builds to `applyModelWrappers(model, { provider, modelId, baseUrl?, routed, ctx?, session? })` — `stepAuth(ctx, session)` carries the step's context and agent session through), `registerToolWrapper` (the agent step's `wrapToolsWithEmit` calls `applyToolWrappers(tools, ctx)` first, so every tool set — built-ins, web tools, MCP, agentTools — passes through it), `registerSetting({ key, schema, normalize? })` and `resolveSettings` / `validateSettings`: a setting is set at four levels, highest wins per key and whole — step `options.settings` > run (`POST …/run { settings }`, `RunOptions.settings`) > workflow YAML top-level `settings:` (`Flow.settings`) > deployment (the `STRUT_HOST_CONFIG` file's `settings`, `createStrut({ settings })`, on the services bag) — and arrives as `ctx.settings`; a subflow inherits its caller's workflow level and the subflow step's options (they win per key over the child's own), a foreach's or loop's `options.settings` reach its body; validate.ts checks a workflow's block. Nothing registered: every function returns what it was given. The one feature on it today is privacy (src/privacy/register.ts, imported once by createStrut): the `privacy` setting, `off | hosted | strict | { mode, mask?, detect?: { llm } }`, off by default — see "Private AI" below and specs/PRIVACY_SPEC.md §10

### `src/model-worker.ts`

a local model in a WORKER THREAD: `ModelWorker` builds an object in the worker from a named factory (`{ module, factory, options }`; entry model-worker-entry.ts) and answers `call(method, args, transfer?)` — calls start in order, buffers in `transfer` move instead of copying, the worker starts on the first call and again after it dies, and holds the process open only while a call is in flight. onnxruntime and sherpa decode synchronously, so a model on the main thread stalls every request; the embedder (`WorkerEmbedder`), the dictation recognizers (audio/decoder.ts), the speech synthesizer (audio/synthesizer.ts) and the privacy NER and LLM detector (privacy/ner.ts, llm.ts) run on it. A worker sees the environment as the env scrub left it, so a model's settings (its cache dir) are read on the main thread and passed in `options`

### `src/shell.ts`

every child process strut spawns: the seam (`StartProgram`, `Program`, `startLocal` — the one spawn; see "Shell" above), container mode's types (`RunSandbox`, `SandboxFor`) and `inOwnSandbox` (a step run outside any run), env scrubbing (allowlist, never process.env), runCmd/runShell (agent search tools + builder bash), runProcess / runShellProcess (the shell capability / exec step / the agent's bash: exit code, stdin, abort → process-group kill, head+tail output cap, `onLeftover` + `killGroups`). Each runner takes a `StartProgram`, `startLocal` by default

### `src/index.ts`

barrel export — createStrut (primary entry), createRegistry, coreRegistry, all types

### `src/yaml.ts`

dumpYaml / loadYaml: js-yaml with strut's own dump options (lineWidth 120, no anchors), on the barrel beside `z` — for a seeded custom step, which resolves `strut` and no other package

### `src/steps/core/`

15 built-in steps: http, exec, log, if, loop, foreach, subflow, llm, agent, image, decide, wait, human, pack, deliver (static import). `deliver`: a message to a PERSON's inbox (`to`, the run's actor by default), over `ctx.services.inbox` (src/inbox.ts, docs/server.md); a `dedupeKey` updates that person's message in place. `human` (specs/SPEC.md §4.1.9): a PERSON as a step — the package that answers `human` on the box is handed the ask and the run parks on `human:<package>:<id>` (src/human-provider.ts, docs/tasks.md); open → park, settled → `{ answer, by, task }` (+ `pay: { msat, usd? }` for a paid answer, the dollars marked as the step's cost with `withUsage`, no model call: the run's totals count human work, never `maxRunCostUsd` or the Mothership), `none` → `unknown_type:`, the package's throw → its message (so `onError` applies). Refused before anything is asked on a server where no package answers (`no_provider:`), where nothing could wake the run (`ctx.parkRefusal`: a single-step run, a public run, an agent's tool call) and in a run that may not ask a person (the trees createStrut marks `noRemoteSpend`, `humanAsks.refusal`)

### `src/steps/lib/run/`

run/list, get, events, transcript, launch, cancel, workflow, files, provenance, verify (plans/apps.md §5; provenance: plans/spot-check.md): runs as STEPS, unsealed — the kit's hooks name them, an APP reaches them through `step_run` on its `grants.workflows`, an agent through `agentTools: ["run/*"]` — thin over `ctx.services.runs` (src/runs.ts). run/launch is `launchDetached` (`{ runId }` at once; `attachments` as `POST …/run` takes them, saved under the run's artifacts; `params` may narrow a grant, never widen it — `grantWidenedBy`; `key` dedupes in flight: the run still live under the same key comes back `{ runId, existing: true }`; under `ctx.app` the run records `origin: "app"` + `app` and hands `ctx.app` to its steps; `conversation` — the conversation a JOB turn belongs to, so strut wakes it — from strut's own app only, one its viewer may continue (`mayContinue`), else `conversation_not_yours:`; `about` — a new chat's first turn from a page's own call, the graph node the chat is about: handed to the launcher as `opens.about`, so the chat is linked as its viewer when its record is written, which is after the launch returns, when `about/link` would find no chat; a later turn's is ignored, a workflow's run refused — plans/work-about-a-node.md), run/get holds up to `wait` (55 s) while the run is in flight, run/files reads one file (the job's directory for a job run, else the artifacts), text or base64, run/transcript one agent's session by step path (what `run/events`' `transcript` link names; `full` a session turn's thread), capped; run/provenance a SPOT CHECK — where a value, a cell, a node or a file's text came from in the run (src/provenance.ts) — the later Cause agent's door as much as a page's run/verify (2026-12-30) is the WORKFLOW INSTRUMENT, as http/verify is the endpoint's: it launches `{ workflow, input, params? }` through the same capability, waits for its end (`timeoutMs`, default 120 s, then cancels it), and answers the check contract, `{ supports, content, failed?, runId?, status?, output? }`, holding the run to `expect: { status? (success | error, or a list of either, default success), output? (dot path → value, journeys' `atPath` and `sameValue`), contains?, not_contains? (text of the output's JSON, or of the error's message when it ends in error) }`. A missing workflow, a launch it refuses, another end, another answer or no end in time is `supports: false`, the work's failure, never the instrument's. Its check runs where the pass runs it: in a fresh case, the throwaway's runs, so it plays a workflow the case's work published there, on the case's web (docs/knowledge.md "A CASE THAT STARTS FRESH"). Tests: verify.test.ts; src/graph/trials.test.ts (a fresh case's web and secrets).

### `src/steps/registry.ts`

auto-discovery: buildRegistry() core (static) + lib (dynamic) + workspace custom/ (dynamic; in container mode, `sandboxed`, a stand-in for each, built from its definition, a package's step imported as before, and `loadErrorOf` the reason one didn't load); createRegistry() for in-code steps

### `src/step-runner.ts`

custom steps in the sandbox ("Custom steps in the sandbox", above): `RUNNER` (the runner's code, handed to `node -e`), `startRunner(start, cwd, root?)` → `{ inspect, call, exited }`, `standInStep`, `sandboxedSteps({ sandboxFor, cacheDir, root? })` → `{ define, standIn }` (what `buildRegistry`'s `sandboxed` takes), `CROSSING`, `StepDefinition`, `IMAGE_STRUT_ROOT`

### `src/*.test.ts`

~1700 unit tests across 97 files — the workspace-store conformance, node-writer, edge-writer, schema-resolver, claims, claims-authoring, verify, projector, search (the reader) and names suites among them, on a Ladybug file (+ the live graph tests under src/graph/ and steps/lib/graph/ against Neo4j, opt-in)
