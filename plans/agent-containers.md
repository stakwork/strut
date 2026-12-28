# Agent containers: a sandbox for each run, and Claude Code and other ACP agents in it

> **Status (2026-12-23): proposed. Built: work items 1, the seam
> (stakwork/strut#947), 2, the launcher module, the link rule and container
> mode in process (stakwork/strut#952, stakwork/strut#955,
> stakwork/strut#958), 3, the ACP agent in the sandbox (stakwork/strut#1064),
> 4, custom steps in the sandbox (stakwork/strut#1071), 5, the launcher
> container (branch `feature/launcher-container`; no box runs it yet), 6,
> strut's tools over MCP (stakwork/strut#949), and 8, any agent turn on an
> ACP agent (stakwork/strut#951). Not built: 7, own logins.** Written from a
> design conversation with the owner on 2026-11-27, and revised with him on
> 2026-11-28: he found two holes in the first version (Problem, below), and
> ruled on apps, custom steps and a sign-in UI (Decided 17, 18, 21). In
> "Decided", **owner** rows are his words; every other row is *proposed*.
> Read against strut `main` @40ff08b3 and stakwork/pods @3aab5a4.
> Companions: `pods.md` §1 (the `Host` seam, "The seam in code") and §6
> (other agents in a pod, not built here: Decided 14),
> `mothership-cost-control.md` (the gateway and its grants).

## Goal

On a shared strut box, code a model wrote runs in a sandbox: a container
that sees the run's own files, its job's folder and that person's home
folder, and nothing else. That covers a job done by Claude Code, Codex,
Gemini CLI or opencode, and equally strut's own agent's `bash`, `exec` and
a custom step.

The coding agent signs in with its own login or uses the gateway. Nobody
else's runs see that login, and strut never holds it.

A job loses no tool. Every strut tool, apps, pods, secrets and custom
steps work as they do today.

## Problem

`acp/prompt` (src/steps/lib/acp/prompt.ts) already runs a local coding
agent over ACP, and the `job` workflow uses it instead of strut's `agent`
when a launch names `input.agent` (src/workflows/job.yaml, the `local`
step). It starts the agent as a child process of strut
(src/steps/lib/acp/_client.ts) with `minimalEnv()`, so `HOME` is strut's.
That's right on a person's own machine and wrong on a shared box:

- **One login for everyone.** Every person's turns run on whichever
  account signed in to the agent on that box. Anthropic's terms forbid
  that (below).
- **No wall between people.** The agent's bash runs in strut's container,
  beside the data folder, the secret stores and every job.
- **No strut tools.** `session/new` gets `mcpServers: []`
  (prompt.ts:297): the agent can edit files and run commands, nothing
  else.
- **No instructions.** The `local` step sends the prompt alone, without
  the Job and kind pages the `work` step reads into its system prompt.

### Two holes in the first version

The first version of this plan (2026-11-27) put only the ACP agent in a
container. Both holes come from one fact: strut's container would still
run code a model wrote.

- **The launcher's socket.** It is mounted into strut's container (§3),
  and the launcher checks a request's shape, not who sent it. The request
  names the person. So any process in strut's container can ask for a
  container on anyone's home folder and drive the agent there with their
  login. It needs no ACP agent: strut's own `agent` step runs `bash` as
  root in that container.
- **`meta/run-step`.** It refuses only the steps in the agent's `approve`
  list (src/steps/lib/meta/run-step.ts:44). `exec` isn't one, and job.yaml
  grants `meta/*`. So one tool call from the container agent is `bash -c`
  as root in strut's container.

A list of refused steps wouldn't hold. The same reach exists through:

- `meta/publish-workflow` then `meta/run-workflow`, with an `exec`,
  `agent` or `acp/prompt` step.
- `meta/create-step` then `meta/run-step`: the step's code is imported
  into strut's own process. The import check is a lint, and
  docs/security.md says "Not isolation".
- A `git/*` step: strut runs git as root in a folder the agent wrote, so
  a hook or a `.git/config` line runs in strut's container.
- The builder chat's `bash` (src/ai/tools.ts).

So this version moves all of it, not one program (§1).

## Anthropic's terms

Checked on 2026-11-27 against code.claude.com/docs/en/legal-and-compliance
("Can customers offer Claude Code in their products?", "Authentication and
credential use"), code.claude.com/docs/en/authentication and
code.claude.com/docs/en/devcontainer. Re-read them before building §6 and
§7: they change.

- **Allowed:** a product may run Claude Code, "e.g. in hosted sandboxes or
  other agent infrastructure". Conditions: the operator accepts
  Anthropic's Commercial Terms. The binary runs unmodified, with none of
  its sign-in methods removed. Each person uses their own API key,
  subscription or cloud-provider credential. An end user signing in to the
  unmodified binary with their own subscription is explicitly allowed,
  also where a platform hosts it.
- **Forbidden:**
  - an app offering its own Claude.ai login (sign-in has to finish in
    Anthropic's own flow)
  - running requests on Free, Pro, Max or Ultra plans on behalf of the
    app's users
  - collecting, storing or passing on Claude.ai credentials or session
    tokens
  - paying for, reselling or passing on Claude usage for end users
- **Gray areas:**
  - Products built on the Agent SDK are told to use API keys, and the
    claude ACP adapter is built on the Agent SDK. Is a strut job that
    drives Claude Code a product built on Claude, or a platform hosting
    Claude Code? The adapter doesn't decide it: driving `claude -p` would
    raise the same question.
  - Plan limits assume ordinary, individual use.
- **What follows:**
  - API keys first. A person's own login is a deployment setting, off by
    default (§6).
  - Before offering it as a feature, describe this design to Anthropic and
    get a yes. Both sections allow exceptions by agreement.
  - A hosted box's gateway key for Claude Code should be the client's own,
    not a key Stakwork pays for and re-bills.
  - The UI may say in plain text that a job runs Claude Code. It may not
    use the name in a strut feature's name (§7).

## Decided

| # | Question | Answer | Status |
| --- | --- | --- | --- |
| 1 | Where does a coding agent run for a person on a shared box? | **In a container for each turn:** the job's folder, that person's home folder, nothing else. | **owner** (2026-11-27: "yes, this is the right way") |
| 2 | Do local containers need podd or the pods service? | **No.** A container is one more way for `acp/prompt` to start the agent, with ACP over its stdin and stdout as today. podd exists to reach a dev environment over a network. | **owner** ("why would we need all that podd stuff for direct connection with agent on local machine") |
| 3 | What's open source? | **All of this, in strut.** The pods service, podd, the AWS template and Lambda pods stay proprietary. They meet strut only through the pods package's tools (§12). | **owner** ("Cant the aws+podd stay our proprietary thing while the rest is open source?") |
| 4 | strut core or the strut-pods package? | **Core.** It isn't pods. A package step can't start a process or open a socket (step-lint's `RISKY_MODULES`). And it's how a shared box runs agents safely, which shouldn't depend on a package. | **owner** (2026-11-27: "got it") |
| 5 | A new image? | **None.** The launcher is a second container of strut's own image. Sandboxes run strut's image too, which already has git, rg, Python, pandoc and uv. | **owner** (the reason he asked: "YET ANOTHER container and image to pull into Stadeum") |
| 6 | The launcher's language? | **TypeScript, in strut.** On a laptop strut runs the same module in process, so the shape check exists once (§3). | **owner** ("got it", after the image answer) |
| 7 | Which agents? | **Any ACP agent with a pinned npm package:** claude, codex, gemini, opencode. goose isn't on npm: later. | **owner** ("of course it needs to work for other ones later on (grok, gemini, etc)") |
| 8 | Does strut store a person's agent token? | **No.** The person signs in through the agent's own login in a terminal (§7). The login lives in their home folder volume. | **owner** (he wasn't sure about storing tokens; this design needs none) |
| 9 | Which login does a turn use? | **The person's own, when they started the turn and have signed in; otherwise a gateway grant. Never both,** because Claude Code prefers an API key (§6). | **owner** ("ok this sounds good") |
| 10 | Own logins on or off? | **Off by default**, a deployment setting, until Anthropic confirms (above). | proposed |
| 11 | strut's tools for the agent? | **All of them, over MCP:** every tool strut's own agent gets in the same place, a token per turn, gated as they are for strut's agent (§8). `pods.md` §6 refused strut's tools to an agent inside a pod, which this plan doesn't run (Decided 14). | **owner** (2026-11-28: "the agent needs all of struts tools! Thats the whole point!") |
| 12 | How does a container job use a pod? | **Through the pods package's tools, from the sandbox:** it claims the pod and codes in it with `bash` and `edit`, as strut's agent does today, and keeps the person's login (§12). | proposed |
| 13 | A wake turn of a person's own job (CI came back, a run ended)? | **The person's own login,** like a turn they sent: it's their job going on. | **owner** (2026-11-27: "wake turn should be a person's login") |
| 14 | Does an agent run inside a pod (`host: pod`, `pods.md` §6)? | **No.** A container with the pod tools covers a job with a pod and keeps the person's login and strut's tools. An agent inside the pod would add only its own tools on the pod's disk, for a remote host over podd's stream and the gateway alone. | **owner** (2026-11-28: "Drop host: pod") |
| 15 | Can code in strut's container use the launcher's socket? | **No such code is left there.** In container mode nothing a model wrote runs in strut's container (§1), so the socket's one caller is strut's own code. | proposed (the owner found the hole, 2026-11-28: "Code in strut's container can use the launcher's socket?") |
| 16 | `meta/run-step` runs `exec` in strut's container? | **`exec` runs in a sandbox, never in strut's container.** Where a program starts belongs to the run, and a child run gets a sandbox of its own on the same job's folder (§1). No list of refused steps, and nothing taken from the agent. | proposed (the owner found the hole, 2026-11-28: "exec runs a command in strut's container, next to every job's folder and the secret stores") |
| 17 | Apps? | **First-class, built as today.** The source is in the job's folder already, and the app tools stay in strut. One step of the loop moves: where the agent edits (§10). | **owner** (2026-11-28: "the requirement is that its a first-class experience for strut apps") |
| 18 | Custom steps on a shared box? | **Written and run with no ask, as today.** The step's code runs in the sandbox behind a stand-in (§5). Never an approval, and never "use `exec` instead". | **owner** (2026-11-28: "writing custom steps is a core capability of strut agent that we need to make intuitive and easy") |
| 19 | Does `local` stay? | **Yes.** The deployment picks one mode, and no job or step does. A box in container mode refuses `local` for every run (§1). | proposed (the owner asked, 2026-11-28) |
| 20 | Which sandbox does a run get? | **Its own.** Every run that starts a program gets a sandbox, removed when the run ends. A child run gets its own too, and none is kept between runs (§2.2). | **owner** (2026-11-28, after a start was measured at about 0.15 s: yes to "a sandbox for each run, with none kept warm for now") |
| 21 | A UI for signing in? | **A card for each agent, over the agent's own login,** the same for every agent: a link to open, a code to show, or a code to paste. The terminal stays as the fallback (§7). | **owner** (2026-11-28: "so the user gets a nice UI, in a generalized way that could work for other agents too") |
| 22 | Can a turn other than a job's run on Claude Code: the orchestrator's, the builder's, any `agent` step? | **Yes, any agent turn.** One switch on the `agent` step hands the turn to the agent a launch names, so no workflow copies a branch (§9.1). | **owner** for the goal (2026-11-28, on the orchestrator: "normal usage" of Claude Code, "in fact we're doing it right now"); the switch is proposed |

## Design in one paragraph

A deployment runs in one of two modes. `local` is today, unchanged. In
`container` mode, each run that starts a program gets a sandbox: a
container of strut's own image, as a non-root user, that mounts the run's
files, its job's folder, the person's home folder volume and the agent
programs. Every program a run starts goes there: the ACP agent, the
`agent` step's `bash`, `exec`, git, and a custom step's code. strut starts
each one through a launcher and talks to it over its stdin and stdout, as
it does with a local child today. Code in the sandbox reaches strut two
ways: a tool call that carries the turn's token (the ACP agent, over MCP),
or the stream strut opened to a custom step's runner. strut's container
runs only code that shipped with strut. On a shared box the launcher is a
second container that alone holds the Docker socket.

## 1. Where code runs: `local` or `container`

The mode is the deployment's (`STRUT_AGENT_LAUNCHER`, §3). Unset: `local`,
which is today, and stays the mode for a person's own strut.

In `container` mode:

| What | Today | In container mode |
| --- | --- | --- |
| The ACP agent (`acp/prompt`) | a child of strut | the sandbox |
| The `agent` step's `bash`, and the `rg` and `stakgraph` its other tools run | strut's container | the sandbox |
| `exec` | strut's container | the sandbox |
| `git/*`, and any other step's `ctx.services.shell` | strut's container | the sandbox |
| A custom step's code | strut's own process | the sandbox (§5) |
| The builder chat's `bash` | strut's container | the sandbox |
| strut's tools, the code of core and lib steps, the app build, the graph, the secret stores | strut | strut, unchanged |

- **No step chooses.** The first version had `acp/prompt { host }`. A
  step's config must not decide this, or a workflow an agent writes
  decides it. `acp/prompt` takes no `host`. (`ctx.host` already means
  something else, a host's call of an app's tool, src/core.ts:620. This
  plan says *mode* and *sandbox*.)
- **A child run gets a sandbox of its own,** on the same job's folder and
  the same person's home (§2.2). The rule is handed down as `job` and
  `principal` already are (run-step.ts:55). So `meta/run-step { type:
  exec }` from an agent runs `exec` in a sandbox with the agent's own
  reach, never in strut's container (Decided 16).
- **No falling back.** In container mode a run whose sandbox can't start
  fails with `no_sandbox:`. It never runs locally (Decided 19).
- **One agent per turn, nothing nested:** an agent never starts another
  agent and never calls `acp/prompt`.

**The seam.** Two places start a program for a run today: src/shell.ts
(`runProcess` and `runShellProcess`, behind `ctx.services.shell` and the
`agent` step's `bash`) and the spawn in src/steps/lib/acp/_client.ts. Both
take one "start a program" function from the run. `local` spawns a child,
as now. `container` asks the launcher. This is the process half of the
`Host` interface `pods.md` §1 names: start a program and hand back its
stdin and stdout as a stream. `AcpClient` takes that stream instead of
spawning.

Files are on strut's own disk either way, at the same path (§2.1), so
strut reads and writes them with `node:fs`, under the link rule (§2.3).

**Continuing a job.** A sandbox lives for one turn, as the agent's process
already does: every `acp/prompt` turn starts a new process and continues
the thread with `session/load`. What carries a job from turn to turn is
kept outside the sandbox:

- the job's folder, on strut's disk
- the person's home folder volume: the agent's login and its own thread
- strut's map of the thread (`<dataDir>/acp/sessions/`)
- the job's pod, held by the job

So the next turn, minutes or days later, wake turns included, starts a
new sandbox on the same folder and home folder and continues the same
thread. When another person continues the job (§11), the thread doesn't
follow. The agent starts a new thread, as `acp/prompt` already does when
`session/load` fails, on the folder as the earlier turns left it.

## 2. The sandbox

### 2.1 The command

What the launcher creates through Docker's API, written as command lines.
The sandbox:

```text
docker run -d --rm --init --name strut-sandbox-<run> \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit … --memory … --cpus … --network strut-agents \
  --mount <the run's folder>                               (same path)
  --mount <the run's socket folder>                        (same path)
  --mount <the job's folder, when the run has a job>       (same path)
  --mount <each job its conversation started>,readonly     (same path)
  --mount <the custom steps folder>,readonly               (same path)
  --mount type=volume,src=strut-home-<person>,dst=/home/agent \
  --mount type=volume,src=strut-agents,dst=/opt/agents,readonly \
  -e HOME=/home/agent \
  <strut's image> sleep infinity
```

Each program a run starts in it:

```text
docker exec -i [-e NAME=value …] -w <cwd> strut-sandbox-<run> <program and arguments>
```

- No `--privileged`, no Docker socket, no other mount, no strut variable.
- **The same path.** A folder of strut's is mounted at the path it has in
  strut's container. So a working directory, a path in a tool call and a
  path in an artifact are the same string on both sides, and nothing is
  mapped. (The first version mounted the job's folder at `/work` and
  mapped paths back.)
- **The network:** `strut-agents` reaches the internet and strut (for the
  MCP door, §8). It does not reach Neo4j, the browser, the cloud's
  metadata address (169.254.169.254) or another sandbox. strut joins both
  networks. Neo4j stays on the default one. *Built (2026-12-23):* a Docker
  network can't say that, so each sandbox gets `nftables` rules in its own
  network namespace before any program starts in it, and one that doesn't
  get them isn't used (docs/agent-launcher.md "The network"). They leave
  the internet and strut's port. In process, on a laptop, there are none.
- **strut's key:** a sandbox can reach strut's port, so container mode
  refuses to start without `STRUT_API_KEY`.
- **Limits:** the launcher's settings, the same for every sandbox.
- **How strong the wall is** is a launcher setting: Docker's own runtime
  by default, gVisor (`runsc`) for a box with strangers on it. *Not tried
  with the network rules above*: gVisor has a network stack of its own, so
  expect a sandbox there to be refused until it is (open question 14).

### 2.2 Which sandbox, and how long it lives

- **A sandbox for each run** (Decided 20). It starts when the run first
  starts a program, and is removed when the run ends. A run that starts no
  program starts no sandbox.
- **A child run gets its own,** on the same job's folder and the same
  person's home. So nothing is shared between a run and its child but
  those folders: not a process, and not `localhost` (§11).
- **None is kept between runs.** A start is cheap enough (below). Keeping
  a person's sandbox for an app's calls is open question 9.
- **A run with no person** (a visitor, a public run) has a home of its
  own, removed with its sandbox (§2.4).
- **What a run leaves running** ends with its sandbox.
- **Measured on 2026-11-28,** on a Mac with Docker Desktop and strut's own
  image, ten runs each. A Linux box is not measured and should be faster:

  | What | Median |
  | --- | --- |
  | Start a sandbox shaped like §2.1 | about 0.15 s |
  | Start a program in a running sandbox | about 0.05 s |
  | Remove a sandbox | about 0.12 s |

  Measured again on 2026-11-29 through strut's own launcher and real runs
  (stakwork/strut#958), on the same Mac, which other test suites kept busy
  (load 15 to 38; plain `docker run -d` with no mounts took 0.2 to 0.3 s at
  the same moment). Ten each, medians:

  | What | strut in its image, data in a volume | strut on the Mac, bind mounts |
  | --- | --- | --- |
  | Make and start a sandbox (a person's home already made) | 0.32 s | 0.54 s (up to 2.2 s) |
  | … with no person (its own home made and handed over) | 0.56 s | 1.06 s |
  | A run's first `exec`, sandbox made | 0.28 s | 0.68 s (up to 4 s) |
  | An agent's first `bash`, sandbox made | 0.29 s | 0.53 s |
  | A program in a running sandbox | 0.05 s | 0.02 to 0.04 s |
  | Remove a sandbox | 0.19 s | 0.22 s |

  Bind mounts through Docker Desktop's file sharing are most of the Mac
  column. The removal is in the run's end, so whatever waits on the run (a
  parent on its child) waits for it too. A Linux box is still not measured.

  The first version of this section had one sandbox for a whole tree of
  runs, with each child run's folder linked in and moved back afterwards,
  because a start was assumed to be slow.

### 2.3 Folders

- **The run's folder,** `<workspace>/artifacts/<runId>`, where it always
  is. Nothing is linked or moved.
- **The run's socket folder,** `<dataDir>/sandboxes/<runId>/`, for the
  SSH agent's socket (§4). Removed with the sandbox.
- **The job's folder,** `<dataDir>/jobs/<job>`. Docker resolves mount
  sources on the host, not inside strut's container. On a Stadeum box
  strut's data is the named volume `strut-workspace`
  (docker-compose.yml:119), so each folder is a `volume-subpath` mount
  (Docker Engine 26 or newer). On a laptop, where strut isn't in Docker,
  it's a bind mount of the real folder.
- **A conversation's jobs,** read-only. A turn of a conversation (the
  orchestrator's, any conversation workflow) mounts the folders of the jobs
  that conversation started, the newest 20, from the conversation's record:
  so an agent on that turn reads a job's files with its own tools, as
  `job/read` does. Mounts are fixed when a sandbox is made, so a job
  started during a turn is there from the next turn (owner, 2026-11-29;
  stakwork/strut#958).
- **`input.cwd`:** a host's own checkout outside the job's folder isn't
  allowed in container mode. The launcher mounts nothing else.
- **Owners.** strut runs as root, and the sandbox's user is 1000. strut
  hands a file to that user when it writes it into a mounted folder:
  `git/checkout`, `app/checkout`, `app/init`, `app/build`'s `dist/`, an
  attachment. One helper, used by each writer. A `chown -R` before a
  run's first program covers what earlier runs left. (The first version
  handed the folder over once per turn, so the agent couldn't edit what
  `app/checkout` wrote during the turn.)
- **Links.** Code in a sandbox can make a link that points outside its
  folders, and strut reads those folders as root. So every read or write
  strut makes under a mounted folder resolves the real path and refuses
  one that leaves the folder. One helper, and a test for each caller: the
  artifact route, the `agent` step's edit tool, `app/build` and
  `app/publish` (every file under `public/` goes into the document),
  `job/read`. **Built** (stakwork/strut#955): `pathInside` in
  src/links.ts, in both modes; docs/security.md "Links" lists every
  caller.

### 2.4 The person's home folder

- **One volume per person:** `strut-home-<sha256(actor), 16 hex>`.
- **What it keeps:** the agent's login (§7) and its own history: Claude
  Code's `~/.claude`, Codex's `~/.codex`, Gemini's `~/.gemini`. So
  `session/load` continues a thread from turn to turn.
- **Threads per person:** `<dataDir>/acp/sessions/` maps strut's session
  name and the person to the agent's session id, because a thread lives
  in one person's home folder.
- **Mounted only where its login may be used.** A sandbox mounts the
  person's home folder unless it holds a login the run may not use (§6):
  code in the sandbox can read whatever is in the home folder, so a grant
  beside a mounted login protects nothing. Such a run gets a home of its
  own (below), and its agent starts a new thread. With own logins off, the
  default, a home folder holds no login and is always mounted.
- **A run with no person:** a volume of its own,
  `strut-sandbox-<run>-home`, handed to the sandbox's user and removed with
  the sandbox. It never has a login. Not Docker's anonymous volume: strut's
  image has no `/home/agent`, so an anonymous volume there is root's and
  the sandbox's user can't write to it (found 2026-11-28, #952).
- **A new volume is root's,** so the sandbox's user can't write to it, and
  Codex won't start. The launcher hands the volume to that user when it
  makes it, and mounts it with `volume-nocopy`: without that, Docker gives
  an empty volume back to root at a start (found 2026-11-28).
- **Removing a person** deletes their volume.

### 2.5 The agent programs

- **A volume for each set of pins,** `strut-agents-<set>`, `<set>` a hash
  of the pins. Sandboxes mount it read-only, so no agent can change what
  the next person runs. (This section first had one volume, `strut-agents`,
  with a folder per set and a `current` link. Built with a volume per set,
  a bump never changes what a running sandbox sees, and Docker refuses to
  remove a volume a container uses, so the old set goes at a boot sweep
  once nothing uses it.)
- **Who fills it:** the launcher, on the first agent start in a process,
  in a container of strut's image as the sandbox's user that can write the
  volume: `npm install` of the pinned packages. A `.ready` file says it is
  filled. npm in strut's image (11.19) skips a package's install script
  unless the project's `allowScripts` approves it. Built (2026-12-04): only
  opencode's is approved, pinned to its version; Claude's adapter at its
  pin has none, and Gemini runs without its `node-pty` and `keytar`.
- **One list of pins** (src/agent-launcher/agents.ts), which `ACP_PRESETS`'
  `npx -y` commands read too. Gemini's ACP flag, `--experimental-acp`, is
  deprecated: both use `--acp`.
- **Unpacked sizes on npm, 2026-11-27:**
  - Claude Code's linux-x64 binary package
    (`@anthropic-ai/claude-agent-sdk-linux-x64`): about 400 MB
  - opencode's: about 216 MB
  - `@google/gemini-cli`: about 122 MB
  - the claude and codex ACP adapters: about 2 MB each, plus
    `@openai/codex`, which the codex adapter depends on (not measured)

  They're on disk once, and only on boxes that use agents. Nothing is
  added to an image.
- **Unmodified:** npm installs Anthropic's own package, so Claude Code
  stays the binary as published.

## 3. The launcher

- **One module** (`src/agent-launcher/`), over Docker's HTTP API
  (`node:http` with `socketPath`, no Docker CLI). Its requests:
  - `sandbox`: create one, for a run, a job's folder and a person
  - `start`: start a program in a sandbox (the arguments, the working
    directory, its variables). The program's stdin, stdout, stderr and
    exit code travel on the connection, and the program is stopped when
    the caller goes away
  - `remove`: stop and remove a sandbox
  - `signin`: an agent's own login on a person's home folder (§7)
- **The shape check,** one pure function with offline tests. A sandbox
  is:
  - strut's own image, the sandbox's user, the `strut-agents` network
  - exactly the mounts of §2.1
  - a job's folder named as strut encodes it (`encodeId`,
    src/jobs.ts:320), with no `/` or `..`, naming a folder that exists
    under `jobs/`
  - nothing else

  A program's working directory is inside a mounted folder. Its variables
  may have any name: the sandbox is the wall.
- **What the check can't know is whose.** The request names the person,
  and the launcher has no way to tell who is asking. That is strut's to
  say, which is why nothing a model wrote may run in strut's container
  (Decided 15, §1).
- **On a laptop:** strut calls the module in process. It talks to the
  Docker the person already runs.
- **On a shared box:** the same module runs as a second container of
  strut's image (`node --import tsx build/agent-launcher.js`, as the
  server's `CMD` runs `build/server.js`). It alone mounts
  `/var/run/docker.sock`, and it listens on a Unix socket in a volume only
  it and strut mount. Each connection carries one request: a first line
  of JSON, then, for `start`, the program's raw stdin and stdout. strut
  never gets the Docker socket. *Built (2026-12-23)* with these
  differences (docs/agent-launcher.md "The launcher container"):
  - After its first line `start` goes on in frames both ways, since one
    connection carries stdin and a stop one way, and stdout, stderr and the
    exit code the other.
  - The launcher takes its image and the data volume's name from what Docker
    says of its own container, so neither is a setting and an update moves
    the sandboxes too.
  - Two requests more: `agents` (fill the agent programs) and `sweep` (what
    a dead process left). `signin` comes with item 7.
  - It has no network at all.
- **Setting:** `STRUT_AGENT_LAUNCHER`: `docker` (in process) or the
  socket's path. Unset: `local` mode.

## 4. What runs in the sandbox

- **strut's own agent** (the `agent` step, and the job's `work` step):
  - `bash` starts in the sandbox, in the same working directory. So do
    the `rg` and `stakgraph` its search tools run.
  - Its edit tool stays strut's code, on the job's folder, under the link
    rule (§2.3).
  - `secretsEnv` puts the named secrets into that command's variables, as
    today.
  - `sshKeys`: the SSH agent stays in strut's process (src/ssh-agent.ts).
    Its socket is made in the run's socket folder (§2.3), handed to the
    sandbox's user, and `bash` gets its path. So `ssh` and git over ssh
    sign with the person's key as today, and the key never enters the
    sandbox.
- **`exec`:** the command starts in the sandbox, in the run's folder.
  `secretsEnv`, the timeout and the cancel work as today.
- **The ACP agent:** `acp/prompt` starts the agent's ACP command from
  `/opt/agents` and speaks ACP over the stream. The sandbox gets a gateway
  grant's variables only when the turn isn't using the person's own login
  (§6).
- **`git/*`:** git starts in the sandbox, so a hook or a `.git/config`
  line the agent wrote runs there. The token git gets is in that
  command's variables while it runs, where other code in the same sandbox
  can read it. Today any code in strut's container can. Keeping it in
  strut is open question 11. `git/checkout`'s shared cache under
  `<dataDir>/repos/` can't be mounted (a worktree's `.git` points into it,
  and a cache two people share would let one plant a hook that runs in the
  other's sandbox), so in container mode each remote's cache is in the
  folder its working copy is in: a job's first checkout clones, later ones
  fetch (found while building item 2).
- **The builder chat:** its `bash` starts in a sandbox for that chat
  turn, with the chatting person's home, on the chat's own folder, which
  stays between turns. The builder's MCP door has the same `bash` and no
  turn's end to remove a sandbox at: there each call gets its own, on the
  person's builder folder. Its file tool and the app tools' paths are in that
  same folder (item 5): they were on the whole data folder.
- **An app's journey** (`app/journey`) plays on a throwaway strut. Its runs
  get sandboxes too, so its data folder is under strut's own,
  `<dataDir>/journeys/<copy>`, not in `/tmp` (item 5).
- **A step strut runs outside any run** (a proposal's apply, a
  follow-up's look, a hold's release) gets a sandbox of its own, as a run
  does.
- **strut's own commands outside any run** stay in strut's container: a
  package's git (src/packages/git-source.ts, repos.ts), history's bare
  repositories (src/history.ts), the job sweep. The rule for each: never
  in a folder a sandbox can write. Checked for each caller of
  `runProcess` (src/concept-sources.ts runs `git ls-files` only in dev
  mode, in strut's own pages' folders). The job sweep runs no git on a
  cache in a job's folder: it removes it.

## 5. Custom steps

A custom step is code a model wrote, so in container mode it runs in the
sandbox. Writing one stays what it is today: `meta/create-step`,
`meta/run-step`, `meta/edit-step`, the same source (`import { z,
defineStep } from "strut"`, `ctx.services`), and no ask (Decided 18).

- **Why it can't stay in strut.** The registry imports every custom step
  file when it is built, to read its schema (`loadStepsFrom`,
  src/steps/registry.ts:364). Importing runs the file's code in strut's
  process.
- **Inspect once.** When a step is created or edited, strut asks the
  run's sandbox to import the file and send back its definition as data:
  every field but the functions, with the input and output schemas as
  JSON Schema (`z.toJSONSchema`). An import error comes back as the
  tool's error, as today. strut stores the definition with the step's
  version, by the source's hash. A version with none stored (written
  before this, or published by `POST /steps`) is inspected in a throwaway
  sandbox the first time the registry needs it.
- **A stand-in in the registry.** strut builds an ordinary step from the
  stored definition: the schemas turned back into zod
  (`z.fromJSONSchema`), and a `run` that sends the config to the runner.
  It goes where a custom step is already wrapped (`fenceStep`,
  registry.ts:366). The engine, `GET /steps`, an agent's tools and the
  canvas read it as any step.
  - Tested on 2026-11-28 with zod 4.6.5: defaults, descriptions and
    validation survive the round trip.
  - A refinement or a transform doesn't, and needn't. The runner parses
    the config again with the real schema. strut's copy is for the step
    list, tool schemas and an early error.
- **The runner.** One process per sandbox (`node --import tsx
  build/step-runner.js`), started on the run's first custom step and kept
  while the run lasts. A `foreach` over 1,000 items is 1,000 messages, not
  1,000 processes. It imports a step from the custom steps folder
  (mounted read-only, §2.1) by its hash, so an edit loads fresh. strut
  talks to it in JSON lines over its stdin and stdout, both ways, as it
  does with an ACP agent.
- **A small `strut` for the runner.** A custom step imports only `z` and
  `defineStep` from `"strut"`. The registry's resolver
  (`registerStrutResolver`) points that at all of `build/index.js`, which
  is most of the runner's start. In the runner, `"strut"` resolves to a
  module with those two alone.
- **`ctx.services` goes home.** In the runner, `ctx.services` forwards. A
  call such as `ctx.services.http(url)` becomes a message to strut. strut
  makes the real call on that run's services, as the run's person, and
  answers. So a cassette still records the call, masking still applies,
  and `ctx.services.shell` starts its command in the same sandbox (§1).
  The runner holds no service code.
- **Which calls cross is a list,** kept in strut, by name. To start with:
  `http`, `secrets.get`, `artifacts`, `shell` and the graph's reads, which
  is what a custom step is told to use (the builder's prompt, step-lint).
  It isn't the whole bag, because the bag holds calls that cross people,
  such as `secrets.forPrincipal`. A call off the list answers with an
  error that names it. Adding a call is adding its name.
- **What else crosses:**
  - the data in `ctx`: the run, the path, the input, the job, the person
  - `ctx.emit`
  - bytes, as base64
  - the definition's other functions (`describe`, `answerGated`,
    `onReplay`, `after.when`), each a request to the runner by name
- **What doesn't, at first:**
  - a call that takes a function or hands back a live object: a graph
    transaction, a browser page
  - `ctx.park`, `ctx.onRunEnd`, `ctx.registry`, `ctx.control`

  A step that reaches for one gets an error that names it. Each is a
  small adapter when a step needs it. Cancelling a run stops the request.
- **A package's steps** that an admin installed stay in strut's process:
  installing is already an admin's yes (`package/install`). One edited
  here is a custom step like any other (open question 10).
- **`local` mode:** unchanged. The file is imported in process.
- **Speed,** measured on 2026-11-28 with a stand-in for the runner, on
  the Mac of §2.2:
  - the runner's start, importing all of strut: about 0.6 s
  - Node with tsx and zod alone: about 0.12 s, which is what the small
    `strut` above should bring the start near. Not measured as such
  - one message to a runner that is already running: under 1 ms

  So a run's first custom step waits about 0.75 s today, the sandbox's
  start included. That is what an app's button waits when its call
  reaches a custom step (§10).
- **Built (2026-12-04),** with these differences (docs/engine.md "Custom
  steps in the sandbox"):
  - **strut hands the runner its code** (`node -e`) instead of a
    `build/step-runner.js` in the image, so the runner always speaks the
    protocol of the strut talking to it, whatever image the sandbox runs (a
    laptop's strut against the `stable` image). It takes tsx, zod and
    `src/yaml.ts` from strut's image.
  - **The small `strut`** has `dumpYaml` and `loadYaml` too: a lab step
    imports `dumpYaml` (stakgraph `mcp/src/lab/pod-setup/steps/finish.ts`).
  - **The definition is read when the registry is built**, in a throwaway
    sandbox, for every file it hasn't met, not in the run's sandbox at a
    create or an edit. One path for a boot, a publish, `POST /steps` and a
    pinned version.
  - **It is kept by hash in `<dataDir>/steps/_definitions/`**, not with the
    step's version in the workspace: it is derived and read again when
    missing, so no schema entry.
  - **The graph's reads** are `graph.reader`'s. A run's files are its own
    run's alone. `after.when` doesn't cross: a stand-in's `after` waits
    for every pending proposal of its step.
  - Measured: Node, tsx, the small `strut` and a step imported in strut's
    image, 0.19 s; a `meta/run-step` of a custom step on a busy Mac, its
    sandbox and runner included, 0.56 to 0.67 s.

## 6. Which login a turn uses

When a deployment allows own logins (`STRUT_AGENT_OWN_LOGINS=1`, off by
default), the person's own login is used for a turn only when all of
these hold:

- **The run is that person's own:** the run's principal launched it,
  directly or through their own chat or job. Not an automation running as
  its owner (`runsAs`), a visitor, a public run, a peer, or another
  person's message in a shared job.
- **They have signed in to that agent:** the fact strut keeps from the
  sign-in card (§7). The login itself is a file in their home folder:
  Claude Code's `~/.claude/.credentials.json` (its docs, read 2026-11-28),
  Codex's `~/.codex/auth.json`, Gemini's `~/.gemini/oauth_creds.json`.
  Confirm the last two before building.
- **The job, or the conversation, is theirs alone** (proposed, open
  question 12): no other person has sent it a turn. A shared job's folder
  carries files from one person's turn into the next person's, and an
  agent runs what it finds there (a hook in the project's settings, an
  install script). So one person could leave code that runs with
  another's login.

Otherwise the sandbox gets a grant: `ctx.services.llm.grant({ name,
hours })` → `{ id, env }` (src/capabilities.ts, `grantEnv` in
src/mothership.ts: `ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*` on the
gateway's routes). The grant is billed to the run's principal, set in
the agent's variables alone, and revoked when the turn ends.

- **Never both,** because Claude Code uses an API key over a subscription
  when both are set. A turn on the grant doesn't mount a home folder that
  holds a login (§2.4).
- **No grant service** (a box without the Mothership): only own logins.
  Otherwise `no_login:`, with an `ask` to sign in. A deployment's raw
  provider key never goes into a sandbox.
- **A turn strut's own agent runs** never uses a person's login,
  whichever workflow it is: the job's, the orchestrator's, the chat's. It
  isn't Claude Code. A turn an ACP agent runs follows the rule above,
  whichever workflow it is (§9.1).
- **A plan's usage limit hit mid-turn:** the turn ends with the agent's
  message. The next turn uses whatever the rule says then.

## 7. Signing in

A person signs in on a card, one for each agent, in their settings
(Decided 21). The sign-in itself is the agent's own, and finishes on the
vendor's page.

- **The card:** the agent's name, **Sign in**, and once signed in, **Sign
  out**. The agent's name appears as itself. No strut feature is named
  after it, and there's no "Sign in with Claude". Hidden when own logins
  are off.
- **What a sign-in shows.** Each agent's login comes down to at most three
  things, then done or an error:
  - a link to open: the vendor's approval page
  - a code to show, which the person types on the vendor's page (a device
    code)
  - a box for a code the vendor's page shows, which goes back to the CLI.
    A CLI in a container can't receive the browser's callback, so the
    vendor shows a code instead

  So one card serves every agent, with four states: `starting`,
  `waiting`, `done`, `error`.
- **How it runs.** The launcher's `signin` request starts a container on
  the person's home folder, with no job's folder, running the agent's own
  login command. The CLI writes its own login file into the home folder.
  strut passes the link and the device code out and the pasted code in,
  holds them in memory only, and reads nothing else. The container is
  removed when the command ends, when the person cancels, or after ten
  minutes. One sign-in at a time for a person.
- **Plain output.** The card reads the login's output as plain text. An
  interactive screen read as a stream drops characters, and a link with
  one missing fails. Where a CLI insists on a terminal, it gets one with
  its output sent to a file inside the container. Colour codes are
  stripped.
- **One row for each agent,** in the list of pins (§2.5):
  - the login command
  - which of the three things it shows, and how to find them in its
    output
  - its status and sign-out commands, where it has them. Claude Code has
    `claude auth status` (JSON, and an exit code) and `claude auth logout`
    (its CLI reference, read 2026-11-28). Otherwise the path of its login
    file, to test for and to delete
  - the variables that must not sit beside the login (§6)

  Adding an agent is adding a row.
- **What strut keeps:** one fact for a person and an agent: signed in or
  not, and since when. It is what §2.4 and §6 read. No token, and nothing
  from the login file.
- **Signed in isn't proof.** An agent may check its login only at the
  first prompt. A turn that fails with the agent's authentication error
  clears that fact, the card shows **Sign in** again, and the next turn
  follows §6.
- **No login that prints a token.** `claude setup-token` prints a
  one-year token for a variable (`CLAUDE_CODE_OAUTH_TOKEN`) and saves
  nothing, so strut would have to hold it (Decided 8). The login used is
  the one that writes the agent's own file: for Claude Code,
  `claude auth login`, whose file on Linux is
  `~/.claude/.credentials.json`.
- **What each login does with no browser,** tried on 2026-11-28 as far as
  the link. No sign-in was completed, so a pasted code being accepted is
  still to try (open question 15):
  - **Claude Code:** `claude auth login` prints a link, then `Paste code
    here if prompted >`, as plain text, even with no terminal at all. The
    Claude Code the ACP adapter bundles prints the link on a different
    line, so the card takes the first `https://` link, not a fixed line.
    `claude auth status` in an empty home answers `"loggedIn": false` and
    exits 1.
  - **Codex:** `codex login --device-auth` prints a link and a one-time
    code to type on OpenAI's page. Plain `codex login` waits for a
    callback on the container's own `localhost`, which a person's browser
    can't reach.
  - **Gemini:** it has no login command. With `NO_BROWSER=true` it prints
    a link and waits for a pasted code, but only on a terminal: with its
    output sent to a file it refuses. So Gemini keeps the terminal
    fallback at first.
  - **Don't set `NO_BROWSER` for Claude Code:** its adapter then offers
    its own login screen instead.
- **The row is strut's, not the agent's.** An ACP agent reports sign-in
  methods in `initialize` (`authMethods`), but each adapter does it its
  own way: Claude's answers nothing unless the client advertises a
  terminal, Codex's runs a device-code sign-in over ACP, and Gemini's
  writes its link onto the ACP stream itself. So they can't stand in for
  the row.
- **The terminal stays as the fallback,** for an agent with no row, or
  when the card can't read the CLI's output: a terminal on the same
  container, its bytes relayed over a WebSocket and never recorded or
  logged. Only a person's own session opens their card or their terminal.

## 8. strut's tools over MCP

- **Which tools:** all of strut's tools that strut's own agent would get
  in the same place. `acp/prompt` takes `agentTools` and `approve` as the
  `agent` step does, and job.yaml's `local` step passes the same
  `params.tools` and `approve` as its `work` step. The tools are built as
  the `agent` step builds them: registry steps, registered MCP servers,
  the caller's MCP servers, masking, run events, and approvals that
  become proposals. That building moves out of src/steps/core/agent.ts
  into a module both use, so the two agents can't drift apart.
- **How they're served:** `toolsetServer` (src/ai/mcp.ts) on a route for
  the turn. Its token is minted for that turn (an HMAC like the file
  token), opens that route alone, and dies when the turn ends.
- **How the agent gets them:** `session/new` and `session/load` pass
  `mcpServers: [{ type: "http", name: "strut", url, headers }]`. An agent
  without HTTP MCP support gets none, and `acp/prompt` warns.
- **They run in strut,** as the run's person, as they do for strut's
  agent. A tool that starts a program (`meta/run-step` with `exec`, a
  custom step) starts it in a sandbox, never in strut's container (§1,
  §5).
- **The trade-off:** code in the job's folder, such as a repo's install
  script the agent runs, can read the token while the turn lasts. Inside
  the job's grants it can do what the agent can, and writes still go
  through proposals. Since `exec` and custom steps land in a sandbox too,
  "what the agent can" no longer includes strut's container.
  `pods.md` §6 refused this for an agent inside a pod. The owner accepted
  it here (Decided 11): the tools are the point.

## 9. What the agent is told and what it answers

- **The pages:** the Job page, the kind page and recent work (the inputs
  of job.yaml's `work` step) open the first turn of a thread. They come
  again only when the kind changes. Everything else in the graph the
  agent looks up itself, with the graph and knowledge tools of §8.
- **The answer:** with a `schema`, the job's reply shape becomes the MCP
  tool `final_answer`, and `acp/prompt` returns the input of its last
  call as `object`. job.yaml's `result` reads `local?.object` beside
  `work?.object`. Without a call, `text`, as today.

### 9.1 Any agent turn, not only a job's

After §8, `acp/prompt` takes what the `agent` step takes: the tools, the
approvals, the pages and a reply shape. So an ACP agent can run any turn
strut's own agent runs (Decided 22): the orchestrator's, the builder's,
an `agent` step in a workflow a person wrote.

- **Today only the job can.** job.yaml has a branch that hands its turn
  to `acp/prompt` when the launch names `input.agent`. `orchestrator.yaml`
  and `builder.yaml` each have one plain `agent` step.
- **One switch, on the `agent` step.** When the launch names an agent, the
  `agent` step hands the turn to it, through the same code as
  `acp/prompt`. Otherwise strut's own agent runs it, as now. No workflow
  copies a branch: job.yaml's `own`, `work` and `local` steps go back
  to one agent step. Each workflow passes its launch's `agent` to its
  agent step, one line (`agent: "{{ input.agent }}"`): the step never
  reads the launch's input behind the workflow's back.
- **What carries over:** the prompt, `agentTools`, `approve`, `schema` (as
  `final_answer`), `session` and the working directory. ACP has no place
  for a system prompt, so `system` opens the first message of a thread,
  as the pages do.
- **What doesn't:**
  - what belongs to strut's own loop: `maxSteps`, `cacheTtl`,
    `toolFilter`. The step ignores them and says so in the run's events
  - `secretsEnv`: strut masks a secret out of a tool's output before its
    own agent's model reads it, and can't do that for an ACP agent's own
    shell (open question 19)
- **The orchestrator fits as it is.** It starts work with a tool and ends
  its turn, and a wake is a new turn on the same thread. With an ACP
  agent in that seat, starting a job is a strut tool call over MCP, and
  the job's turn is a run of its own with its own agent. No agent starts
  another, so §1's "nothing nested" holds.
- **The login** follows §6 for every such turn, whichever workflow it is.
  A conversation several people share stays on strut's own agent or the
  grant.
- **On a person's own strut** (`local` mode) this needs nothing else of
  this plan: no launcher, no sandbox, no sign-in card. It is their
  installed agent on their own login.
- **What such a turn costs:**
  - a thinner record, as for a job (§11)
  - the agent's process starts again on every turn and loads its thread.
    Not measured
  - a turn nobody is at the keyboard for (a wake, an automation) is
    further from "ordinary, individual usage" (Anthropic's terms, above)
    than a turn a person sent. On a hosted box that is part of what to
    ask Anthropic (open question 7)

## 10. Apps

An app is built in a job as it is today (Decided 17). Its source is in
the job's folder already, which the sandbox mounts. Nothing is copied.

| Step | Where it runs today | In container mode |
| --- | --- | --- |
| `app/init`, `app/checkout` write the source into the job's folder | strut | same |
| The agent edits `apps/<name>/src/…` | strut's container | the sandbox, same folder |
| `app/build` (esbuild and Tailwind against the kit) | strut's process | same |
| `app/look` (opens it in strut's browser) | strut and the browser container | same |
| `app/publish` (records the version in the workspace) | strut | same |
| The published app's calls, under its grants | strut | same |

- **Why one row moves.** An app never ran in the agent's shell. strut's
  own bundler builds it against the kit, with no `npm install`, no
  `node_modules` and no dev server (src/apps/build.ts), and it runs in a
  browser frame.
- **What apps need from this plan:**
  - the owner hand-off as a tool writes (§2.3), so the agent can edit
    what `app/checkout` just wrote
  - the link rule in `app/build` and `app/publish` (§2.3)
  - a short wait when an app's call reaches a custom step or `exec`:
    about 0.75 s measured, most of it the runner's start, which the small
    `strut` of §5 should cut. Keeping a sandbox for a person's app calls
    is open question 9
- **Reading another app's source:** `app/checkout`, not `cat` on strut's
  disk.

## 11. What a job gives up in container mode

- **strut's disk:** no reading another job's or run's folder, or strut's
  data, with `cat`. The tools read them (`job/read`, `app/checkout`). The
  one exception: a conversation's turn mounts the jobs that conversation
  started, read-only (§2.3).
- **A shared job's thread splits by person:** each person continues their
  own thread in their own home folder. Today a job has one thread.
- **A server the job starts** answers on `localhost` inside the sandbox
  only. strut's `http/*` steps, the browser and a child run, which has a
  sandbox of its own, don't reach it (open question 13). Running services
  belong on a pod (§12).
- **Models:** an ACP agent uses whatever it supports. strut's `agent`
  step remains for every model aieo routes.
- **No Docker inside the sandbox:** work that needs running services
  claims a pod and works in it through the pod's tools (§12).
- **A thinner record from an ACP agent:** strut keeps its tool calls and
  replies as run events, not the model's transcript, so claims and the
  graph get less from such a turn.
- **No Mothership cap on own-login turns:** the person's plan limits them
  instead.
- **A start to wait for:** a run's first program waits for the sandbox,
  about 0.3 s measured with strut in a container, more on a Mac's bind
  mounts (§2.2).
- **For a custom step:** the calls of §5 that don't cross yet.

## 12. Pods

No change to pods for this plan. A job uses a pod from the sandbox,
through the pods package's tools. The package grants the job agent `claim`, `bash`, `edit`, `git`, `url`,
`bake` and `release` (stakwork/pods `package/strut.yaml`, `job:`). They
are strut steps: they run in strut and reach the pod over the network, so
§8 serves them to a container agent as it serves every grant. The agent
claims the job's pod and codes in it through `bash` and `edit`, exactly
as strut's `agent` does today. Its model calls stay in the sandbox, so
the person's own login still applies (§6). Its own file and shell tools
act on the job's folder, and the pod's tools act on the pod: strut's
agent has the same two places today. The `Pod` page tells it which is
which.

No agent runs inside a pod (Decided 14). This plan doesn't build
`pods.md` §6's `acp/prompt { host: pod }` or strut's side of the ACP
stream in stakwork/pods `PLAN.md` §3.1. podd's side of that stream is
built and stays unused by strut.

## 13. What not to do

- No code a model wrote in strut's container, in container mode: no
  `bash`, no `exec`, no custom step, no ACP agent.
- No approval for writing a custom step, and no "use `exec` instead"
  (Decided 18).
- No list of steps `meta/run-step` refuses, as the fix for a hole.
- No `host` on a step's config, and no falling back to `local`.
- No path mapping: a mounted folder keeps its path.
- No podd and no pods service for local containers.
- No new image. No agent programs baked into strut's image.
- No Docker socket in strut's container.
- No agent token in strut: not in a secret store, not in a variable.
- No person's login for anyone else's run, an automation, a visitor or a
  public run. Never for strut's own agent.
- No deployment provider key in a sandbox.
- No mount of the data folder: only the folders of §2.1.
- No agent inside a pod (Decided 14).
- No branch copied into each workflow to reach an ACP agent (§9.1).

## Open questions

1. While a job holds a pod, should the agent's own file and shell tools be
   turned off (ACP mode or the agent's settings), so it works only through
   the pod's tools (§12)? Proposed: no; the Pod page says where the code
   is.
2. One thread per person in a shared job (§11): accept, or keep a home
   folder per job instead (which would then hold the login of whoever
   signed in there)? Proposed: accept.
3. Pages on the first turn of a thread only, or every turn (§9)?
4. The owner hand-off on a big job's folder (`node_modules`, §2.3): the
   cost of the `chown -R` before a turn, or a shared group instead?
   Measured 2026-11-29: `chown -hR` of 50,000 files in a volume, about
   45 ms.
5. Codex's and Gemini's login file paths (§6). *Answered for §8
   (2026-12-04):* each of the four pinned agents says in `initialize` that
   it takes HTTP MCP servers.
6. *Answered (Decided 20):* a sandbox for each run. No folder is linked.
7. Anthropic's answer on own logins (above), including a turn nobody is
   at the keyboard for: a wake, an orchestrator's turn (§9.1).
8. Whose provider keys the hosted Mothership uses (the resale rule).
9. Keeping a person's sandbox between runs (§2.2). None is kept for now
   (Decided 20). Reopen it with a Linux box's numbers and the runner's
   small `strut` in place (§5), if an app's call to a custom step is
   still too slow.
10. A package's steps (§5): in strut's process on an admin's yes, as
    proposed, or in the sandbox like every other custom step? The second
    is one rule, and needs the list of §5 to cover what packages call.
    *Built as proposed (2026-12-04)*: in strut's process, behind their
    fence.
11. A git token (§4): keep it in strut, with git asking strut for the
    credential, the "credential by NAME" piece docs/security.md names as
    later?
12. Own logins in a shared job (§6): the grant for everyone, as proposed?
13. Should strut's `http/*` steps reach a server in the run's sandbox by
    its name on `strut-agents` (§11)? And should a child run share its
    parent's network, so `localhost` reaches a server the parent started?
14. Which boxes run sandboxes under gVisor (§2.1).
15. Signing in with no browser (§7). Claude Code and Codex print their
    link as plain text (tried 2026-11-28). Still to try: a pasted code
    being accepted, which needs a real sign-in, and Gemini without a
    terminal.
16. *Answered (§7):* the ACP adapters' sign-in methods can't stand in for
    an agent's row. Each reports them its own way.
17. The other vendors' terms for a person's own login on a hosted box
    (OpenAI, Google, xAI). Only Anthropic's are checked above, and
    another's may be stricter. The grant path isn't affected.
18. Who names the agent for a turn (§9.1): the launch alone, as today, or
    also a default a person sets for themselves? *Built (2026-12-05)*: the
    person, per conversation. Jamie's composer lists the coding agents
    beside the models (`acp/agents`) and remembers the pick; a
    conversation keeps its first turn's agent (`ConversationRecord.agent`).
    No server-wide default: switching agents is a new conversation, never
    a restart.
19. `secretsEnv` on a turn an ACP agent runs (§9.1): not passed, as
    proposed, since strut can't mask what the agent's own shell prints
    before its model reads it? The agent can still use a secret through
    a strut tool.
20. The numbers in §2.2 and §5 are from a Mac with Docker Desktop. A
    Linux box, `volume-subpath` mounts and gVisor are not measured.

## Work items

Each is its own PR against `main`, in this order. A shared box has the
wall after item 5. Own logins come only after that, because a home folder
isn't protected before it.

1. **The seam.** One "start a program" function on the run, with `local`
   as today's spawn behind it, taken by src/shell.ts and by `AcpClient`
   (over a stream). Nothing else changes: every test passes through
   `local`. **Built** (stakwork/strut#947).
2. **The launcher module and container mode, in process.** The shape
   check (offline tests), the Docker API client, a sandbox for each run,
   the run's socket folder, same-path mounts, the owner hand-off helper, the
   link helper and its callers, the SSH agent's socket, `no_sandbox:`. A
   live suite behind `STRUT_TEST_DOCKER=1`: `bash`, `exec`, a child run's
   `exec`, a link out of the folder. Docs: `docs/engine.md`,
   `docs/agent-step.md`, `docs/environment.md`. **Built**
   (stakwork/strut#952, the module; stakwork/strut#955, the link rule;
   stakwork/strut#958, container mode).
3. **The ACP agent in the sandbox.** The agent programs volume and its
   pins (install scripts approved, Gemini's `--acp`), home folder volumes
   handed to the sandbox's user, the grant. Gateway grants only. The live
   suite runs a stand-in ACP agent. Docs: `docs/agent-step.md`. **Built**
   (stakwork/strut#1064): also the door's address a sandbox reaches strut at
   (`STRUT_SANDBOX_STRUT_URL`, §8), and a live check that each real agent
   starts from the volume.
4. **Custom steps in the sandbox.** The runner and its small `strut`, the
   stand-in, the inspect
   at create and edit, the stored definition (a schema entry in
   src/graph/strut-schemas.ts and a conformance case, as any new
   workspace field), the list of calls that cross. The runner is tested
   offline as a local child. Docs: `docs/engine.md`, `docs/builder.md`.
   **Built** (stakwork/strut#1071), with the differences in §5: the runner's code
   from strut, the definition kept by hash in the data folder (no schema
   entry). Also: the cassette leaves `sandboxFor` alone, which a cassette
   run in container mode broke.
5. **The launcher container.** Its entry point, the Unix socket protocol,
   the compose service and network (no metadata address, no traffic
   between sandboxes), `STRUT_API_KEY` required. Docs: `docs/running.md`,
   `docs/security.md`. **Built** (2026-12-23, branch
   `feature/launcher-container`), with the differences in §2.1 and §3;
   strut's image gains `nftables`. The list of every place strut starts a
   program is in docs/agent-launcher.md, "Nothing starts in strut's
   container". What it found and closed: the builder's file tool and app
   paths on the whole data folder, a journey's copy outside it, and steps
   that started a program locally when they had no sandbox. A Stadeum box
   needs the service in its own stack.
6. **strut's tools over MCP.** The toolset module out of agent.ts,
   `acp/prompt`'s `agentTools` and `approve`, the route and token for each
   turn, `final_answer`, and job.yaml's `local` step with the `work` step's
   tools, the pages and `object`. Docs: `docs/agent-step.md`,
   `docs/jobs.md`. **Built** (stakwork/strut#949).
7. **Own logins.** The sign-in card and its terminal fallback (launcher
   `signin`, each agent's row, the routes, the settings UI), the
   signed-in fact, and §6's rule behind `STRUT_AGENT_OWN_LOGINS`. A live
   test drives each agent's login as far as its link, with plain output.
   Docs: `docs/security.md`. Only after Anthropic's answer.
8. **Any agent turn on an ACP agent** (§9.1). The switch on the `agent`
   step, job.yaml back to one agent step, and the note for the inputs
   that don't carry over. Out of the order above: it needs item 6 alone,
   so it can land before the containers. Docs: `docs/agent-step.md`,
   `docs/jobs.md`. **Built** (stakwork/strut#951).

## Validation

On a laptop with Docker and `STRUT_AGENT_LAUNCHER=docker`, then on a box
with the launcher container:

1. A job on strut's own agent: `bash` lists the job's folder, and finds
   no `secrets.json`, no other job and no launcher socket.
2. A job with `agent: claude` on the grant edits a file in its folder. The
   file is there, owned so strut reads it, and the turn's tool calls are
   run events.
3. A second person's turn on another job runs in their own home folder and
   sees nothing of the first person's.
4. The launcher refuses a request with `..` in the job name or an extra
   mount.
5. The agent calls `meta/run-step { type: exec }`. The command runs in a
   sandbox of its own, on the same job's folder, not in strut's
   container. That sandbox is gone when the child run ends.
6. The agent creates a custom step, runs it, edits it and runs it again,
   with no proposal. Its `ctx.services.http` call is recorded by a
   cassette. A call to `secrets.forPrincipal` answers with an error.
7. An app: `app/checkout`, an edit from the sandbox, `app/build`,
   `app/look`, `app/publish`. A link under `public/` to a file outside
   the folder is refused.
8. `ssh` from `bash` signs with the person's key, and no key file is in
   the sandbox. (Docker Desktop for Mac can't carry the agent's Unix
   socket through a bind mount, so on a Mac this holds only with strut in
   a container: `npm run test:docker:linux`.)
9. From a sandbox, the metadata address, Neo4j and another sandbox don't
   answer. *(1, 4, 5 and 9 run in `npm run test:docker:linux`: strut and the
   launcher in two containers.)*
10. With own logins on: a person signs in on the card, and their next turn
    has no grant variables. An automation running as them gets the grant.
    A turn that fails on the agent's login shows **Sign in** again.
11. The agent calls `app/look` and `final_answer` over MCP. The look runs
    in strut, and the job's reply carries the object.
12. The same with `agent: codex` and `agent: gemini`.
13. In `local` mode, the orchestrator launched with `agent: claude`
    starts a job with a tool call and ends its turn, and the wake
    continues the same thread. job.yaml has one agent step.
