# The agent launcher

A run's sandbox: a container of strut's own image that sees the run's folders,
its job's folder and one person's home folder, and the programs a run starts
in it. Over Docker's HTTP API, in `src/agent-launcher/`.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Status

Work items 2 to 5 of `plans/agent-containers.md` are built: the
module (#952), the link rule (#955, docs/security.md "Links"), container
mode in strut's own process (#958, `STRUT_AGENT_LAUNCHER=docker`, below),
the agent programs volume with an ACP agent running in a run's sandbox on a
gateway grant (#1064, "The agent programs", below; docs/agent-step.md "An
ACP agent in a run's sandbox"), a custom step's code in the run's
sandbox (docs/engine.md "Custom steps in the sandbox"), and the launcher in
a container of its own, with the sandboxes' network walls ("The launcher
container" and "The network", below). Not yet:

- **A person's own login** for an agent (item 7): until then an ACP agent
  in a sandbox runs only on a gateway grant, so a box without the
  Mothership's grants runs none (`no_login:`).

**Which form.** In process (`docker`) is for a machine where strut's folders
are real folders on Docker's host: a laptop, its owner's own. It sets no
network walls. A shared box runs the launcher in its own container
(`STRUT_AGENT_LAUNCHER=<socket>`): strut then holds no Docker socket, and
the walls are there.

## Files

| File | What it does |
| --- | --- |
| `agents.ts` | Pure. The agents a sandbox runs: `AGENT_PINS` (each one's npm package, exact version, program and ACP arguments), `agentsManifest` (the `package.json` the fill installs), `agentsSet` (12 hex of it), `sandboxCommand`, `AGENTS` (`/opt/agents`). acp/prompt's `npx` presets read the same pins |
| `shape.ts` | Pure. `LauncherSettings`, `sandboxCreate` (the create call for a run's sandbox), `sandboxProblems` (the shape check), `cwdProblem`, `homeVolume`, `agentsVolumeName` |
| `docker.ts` | Docker's API over its Unix socket with `node:http` and `socketPath`: `docker(socketPath)` gives `call` (JSON) and `upgrade` (the connection `exec/start` hands over). `demux` splits Docker's frames, `frame` makes one, and `pour` reads a connection into streams, holding it back while nobody reads them. Every path is under `/v1.45` |
| `launcher.ts` | `createLauncher(settings).sandbox({ run, job?, person? })` makes and starts a sandbox: `{ name, folders, start, remove }`. `startIn` is the `StartProgram` (src/shell.ts) behind `start`. `agents()` fills the agent programs volume, once a process. `sweep()` removes what a dead process left, and other sets' agent programs. `open(req)` is a sandbox that was made before, by its request: what a restarted launcher container starts a program in |
| `walls.ts` | Pure. `wallRules(strut, self)`: a sandbox's network walls, as `nft` reads them |
| `socket.ts` | The launcher in another container, both ends: `serveLauncher(launcher, path, dataDir)` listens, and `launcherAt(path, dataDir)` is strut's `Launcher` over it |
| `container.ts` | `containerSettings(env)`: the launcher container's `{ path, settings }`, from its environment and from what Docker says of the container it runs in |
| `../agent-launcher.ts` | The launcher container's entry point: `node --import tsx build/agent-launcher.js` |
| `runs.ts` | Container mode in a run. `launcherMode` (`STRUT_AGENT_LAUNCHER`), `launcherModeAtBoot` (that, and `STRUT_API_KEY` required), `launcherSettings` (from the environment), `sandboxRule` (the bag's `sandboxFor`: a sandbox for each run; an agent program waits for `agents()`), `stepStart` (a step's one way to start a program), `handToSandbox` (the owner hand-off). Light: steps import it, and it loads no launcher |

No Docker CLI and no dependency. The launcher's settings come in as an
argument: it reads no environment variable and no file but the folders it
mounts. `runs.ts` reads the environment, through `bootEnv()`.

## Settings

`LauncherSettings`, all from the caller:

| Field | What |
| --- | --- |
| `socketPath` | Docker's API socket |
| `image` | strut's own image (Decided 5) |
| `network` | the network every sandbox joins (`strut-agents` on a shared box) |
| `limits` | `pids`, `memory` (bytes), `cpus`: the same for every sandbox |
| `runtime` | Docker's runtime, e.g. `runsc` for gVisor. Absent: Docker's own |
| `dataDir` | strut's data folder: `artifacts/<run>`, `sandboxes/<run>`, `jobs/<job>` are under it |
| `stepsDir` | the custom steps folder, `<dataDir>/steps`: it holds the one the registry loads (`materializeCustomSteps`: `custom`, or `_graph` on a graph workspace) and the versions a workflow pins (`_history`, `_versions`), so a step's runner imports the same file |
| `agentsVolume` | the agent programs volumes' prefix (`strut-agents`): a set of pins is `<prefix>-<set>` |
| `agents` | what the agent programs volume holds. Absent: strut's pins (`AGENTS_MANIFEST`); a test passes a set of its own |
| `strut` | `{ host, port }`, strut on the sandboxes' network. Set, every sandbox gets the walls of "The network" (the launcher container always sets it). Absent: none |
| `dataVolume` | `{ name, at }` when strut's data is a named volume mounted in strut's container at `at` (a Stadeum box). Absent: strut's folders are real folders on Docker's host (a laptop) |

## A sandbox

`sandboxCreate` builds what §2.1's `docker run` says, as the body of
`POST /containers/create?name=strut-sandbox-<run>`:

- strut's image as `1000:1000` (the image's `node` user), `HOME=/home/agent`
  and no other variable, label `strut.sandbox=<run>`
- `Entrypoint: ["sleep", "infinity"]` under Docker's init (`Init`), past the
  image's entrypoint script
- `AutoRemove`, `CapDrop: ["ALL"]`, `no-new-privileges`, the limits, the
  network, the runtime when set
- the mounts, each folder at the path strut has for it:
  - the run's folder, `<dataDir>/artifacts/<run>`
  - the run's socket folder, `<dataDir>/sandboxes/<run>`
  - the job's folder, `<dataDir>/jobs/<encodeId(job)>`, when there is a job
  - other jobs' folders, read-only (`reads`: the jobs the run's
    conversation started)
  - the custom steps folder, read-only
  - the home folder at `/home/agent`, with `volume-nocopy`
  - the agent programs volume of strut's set of pins at `/opt/agents`,
    read-only (`agentsVolumeName`)

**The two mount sources (§2.3).** Without `dataVolume` a folder is a bind of
the same path. With it, it is a `volume` mount of `dataVolume.name` with
`VolumeOptions.Subpath` (the folder's path under `at`), which needs Docker
Engine 26 (API 1.45). Docker mounts only what exists, so a job's folder that
isn't there fails the create. The launcher makes the run's folder and its
socket folder itself.

**A journey's copy** (`copy`, src/journeys/copy.ts). `app/journey` plays on a
throwaway strut whose data folder is `<dataDir>/journeys/<copy>/data`, under
strut's own so a sandbox can mount it. Its runs ask for sandboxes with the
copy's name, and the folders of the table above are then under that one
(`settingsFor`), except the custom steps' folder and the agent programs.
strut hands the copy the rule (`sandboxFor`); it makes no launcher of its own.

**The image's own variables** (`STRUT_WORKSPACE`, `NODE_ENV`, …, set by its
Dockerfile) are in the sandbox: Docker has no way to unset them. They are
defaults, not secrets. No variable of strut's process is passed.

## The shape check

`sandboxProblems({ name, body }, settings)` reads the body Docker would get,
not the request, and lists everything wrong with it. `sandbox()` refuses on
any, before any request reaches Docker. Every key the body and its
`HostConfig` may have is listed, and any other is refused, which is how "no
privileged flag, no Docker socket, nothing else" holds: `Privileged`, `Binds`,
`CapAdd`, `PidMode`, `Devices`, `Volumes`, `Cmd` are each refused by name.
Each listed one must be exactly what `sandboxCreate` makes.

The mounts: each target is one of the above, at most once each, the five
required ones present (the job's is optional), and each mount exactly as
built (its source, read-only flag and options, and nothing more). Under
`<dataDir>/jobs/` one folder may be writable (the run's job) and any number
read-only; no target twice. A target
must be a plain absolute path (`posix.normalize` leaves it alone). A job's
folder name must be `encodeId`'s own output: no `/`, never `.` or `..`, and
`encodeId(decodeURIComponent(name)) === name`. A home volume is a person's
(`strut-home-<16 hex>`) or this run's own throwaway one.

The run comes from the name (`strut-sandbox-<run>`) and must be a name Docker
takes: a letter or digit, then letters, digits, `_ . -`.

**A program's working directory** (`cwdProblem`) is a plain absolute path
inside one of the sandbox's mounted folders. `start` throws for one that
isn't, before asking Docker.

## Home folders

- **A person's** (§2.4): `strut-home-<sha256(person), 16 hex>`. `sandbox()`
  looks it up. When it isn't there, it makes it and hands it to the
  sandbox's user: a short container of strut's image, as root with only
  `CHOWN` and no network, runs `chown 1000:1000 /home/agent` on it. Docker
  makes a new volume root's, and Codex won't start in a home it can't write.
  A sandbox mounts it with `volume-nocopy`, or Docker gives an empty volume
  back to root at the next start. A hand-off that fails removes the volume,
  so the next sandbox makes it again. Two sandboxes for the same person in
  one process share one hand-off. The volume stays when the sandbox goes, and is
  labelled `strut.home`, never `strut.sandbox`, so a sweep of what sandboxes
  left can't take it.
- **A run with no person:** `strut-sandbox-<run>-home`, made and handed over
  the same way, and removed with the sandbox. Not Docker's anonymous volume,
  which §2.4 named: strut's image has no `/home/agent`, so an anonymous
  volume there is root's and the sandbox's user can't write to it (found
  2026-11-28).

## The agent programs

The ACP agents a sandbox runs (§2.5), from npm, installed once on a
machine and mounted read-only in every sandbox, so no agent can change what
the next person runs. Nothing is added to strut's image.

- **The pins** (`AGENT_PINS`, agents.ts): Claude's and Codex's ACP adapters
  (`@agentclientprotocol/claude-agent-acp`, `codex-acp`), `@google/gemini-cli`
  (`gemini --acp`) and `opencode-ai` (`opencode acp`), each at an exact
  version. goose isn't on npm, so no sandbox has it. `local` mode's `npx`
  presets read the same pins for the two adapters.
- **One volume per set** of pins: `strut-agents-<set>`, `<set>` being 12
  hex of the `package.json` the fill installs (`agentsManifest`). A bump is
  a new set, so it never changes what a running sandbox sees, and Docker
  tells when no container uses an old one. (§2.5 had one volume with a
  `current` link and a set per folder.)
- **The fill** (`launcher.agents()`), on the first agent start in a process
  (an exec or `bash` never waits for it). It makes the volume when it isn't
  there (label `strut.agents=<set>`), hands its top folder to the sandbox's
  user (the hand-over container of "Home folders"; a sandbox that mounted the
  volume first made it root's), then runs one container of strut's image as
  that user (`1000:1000`, every capability dropped, no new privileges, the
  sandbox's limits and network) that writes the manifest and runs
  `npm install` in the volume. A `.ready` file says a fill finished, so
  another process's fill exits at once, and `flock` holds a second fill on
  the same volume (another strut on the same Docker) until the first is
  done. A TTY, so its log comes back as plain text: a failed fill says the
  last 15 lines, and the next agent start tries again. At most 15 minutes.
- **Install scripts.** npm 11.19 runs a dependency's install script only
  when the project's `allowScripts` approves it. The manifest approves one,
  pinned to its version: opencode's, which puts its program for the
  platform in place (without it, linux-x64 has a 479-byte stand-in). Gemini's
  `node-pty` and `@github/keytar` scripts stay skipped, and Gemini runs
  without them.
- **Starting one.** A program under `/opt/agents/` in a run's sandbox
  (`sandboxRule`) starts once the sandbox is made AND the fill is done. A
  fill that fails fails that program alone, with `the agent programs are not
  installed: …`; the run's sandbox is fine.
- **Old sets.** The boot sweep lists the volumes named `<prefix>-<12 hex>`
  and deletes every one but this set's. Docker refuses (409) one a
  container uses, which stays until a later sweep. Two struts of different
  versions on one Docker each remove the other's set when no container uses
  it, and fill theirs again on its next agent start.
- **Measured** on 2026-12-04, the Mac of "Measured" below (load 8 to 13):
  strut's set filled in 33 s from npm (about 1 GB). From the volume, in a
  sandbox, `initialize` answered in 193 ms (claude), 228 ms (codex),
  1117 ms (gemini) and 841 ms (opencode), each saying it takes an HTTP MCP
  server. A fill of one small package took 1.1 s; the next process's look
  (hand-over and fill containers, `.ready` there) 0.35 s.

## Starting a program

`box.start` is a `StartProgram`: `docker exec -i -w <cwd> -e …` over the
API. `POST /containers/<name>/exec`, then `POST /exec/<id>/start` with
`Connection: Upgrade`, which hands the connection over:

- **The wrapper.** The program runs as
  `/bin/sh -c '<wrapper>' sh <cmd> <args…>`. The wrapper says its process id
  on stdout and `exec`s the program. Docker (runc) makes each exec'd process
  the leader of its own session and process group, so that id is the
  program's group. The wrapper's line is read off stdout before anything is
  passed on. A program that isn't on `PATH` is said on stderr before the id,
  with exit 127: `exit` then rejects with `code: "ENOENT"`, as a local spawn
  does, and `runProcess` says `command not found: <cmd>`.
- **Streams.** With no terminal, Docker frames stdout and stderr together on
  the one connection; `demux` splits them into `stdout` and `stderr`. Stdin
  (when the request asks) is written raw, and its end half-closes the
  connection, which Docker passes on as the program's end of input.
- **Variables** go on top of the sandbox's own. Any name is allowed: the
  sandbox is the wall (§3).
- **Stopping.** `kill(signal)` runs `kill -s <SIG> -- -<group>` in the
  sandbox (a detached exec), so it reaches everything the program started.
  A stop asked for before the group is known is sent when it is. Never
  throws, never waits.
- **Exit.** Once Docker ends the stream (the program's stdout and stderr
  have closed), `GET /exec/<id>/json` gives the exit code. Docker reports a
  program killed by a signal as 128 + N; when that N is a signal `kill`
  sent, `exit` says `{ code: null, signal }`, as a local child does. A
  program whose sandbox was removed under it is `{ code: null, signal:
  "SIGKILL" }`.
- **`leftRunning()` is always false.** What a program leaves running ends
  when its sandbox is removed, at its run's end (Decided 20), which is when
  a run ends a local program's leftovers (`killGroups`).

## Removing

`box.remove()`: `DELETE /containers/<name>?force=true`, which ends
everything in it; the throwaway home volume; the socket folder. A sandbox
Docker is already removing (`AutoRemove`, answered with 409) is waited out;
one already gone is done. A failed `sandbox()` removes what it made.

## The launcher container

On a shared box the launcher is a second container of strut's image, and the
one that has Docker's socket. `docker-compose.launcher.yml` is the whole of it
as an overlay on strut's own compose file:

- **Its command** is `node --import tsx build/agent-launcher.js`, past the
  image's `CMD`. It needs no network (`network_mode: none`), no key and no
  secret, and its health check is the socket's file: the image's own asks for
  strut's port.
- **Its volumes:** Docker's socket, strut's data volume at strut's own path,
  and a volume for its own socket that only it and strut mount.
- **Its settings** (`containerSettings`): the socket's path
  (`STRUT_AGENT_LAUNCHER`), strut's data folder (`STRUT_WORKSPACE`), where a
  sandbox reaches strut (`STRUT_SANDBOX_STRUT_URL`, required) and the
  sandboxes' network (`STRUT_SANDBOX_NETWORK`, default `strut-agents`, also
  the prefix of the agent programs' volumes). The rest it asks Docker, by its
  own container: the sandboxes' image is the one it runs, by id, and the data
  volume's name is that of its own mount. So an update that moves both
  containers moves the sandboxes with them, and nothing is named twice. A
  folder of the host instead of a volume must be at one path on both sides.

**The protocol** (`socket.ts`). One connection is one request. Its first line
is JSON: an `op` (`sandbox`, `remove`, `start`, `agents`, `sweep`), strut's
data folder, and for a sandbox the run, the job, the person, the jobs to read
and a journey's copy; for a program its command, arguments, working directory
and variables. Any other key, and any other `op`, is refused. The launcher
builds what Docker gets from that, and runs the shape check on it here, in its
own container: strut can name a run, a job and a person, never an image, a
mount, a user, a network or a privilege.

- Every `op` but `start` is answered with one line, `{ "value": … }` or
  `{ "error": { "message", "code"? } }`, and the connection ends.
- `start` goes on in frames like Docker's (a byte for what it is, four for its
  length). To the launcher: 1 stdin, 2 its end, 3 a signal. From it: 1 stdout,
  2 stderr, 3 the end, `{ code, signal }` or `{ error }`. A frame holds back
  the writer while the reader is behind, on both sides.
- **The caller going away ends its program** (`SIGKILL`), so a strut that
  died leaves none running. The launcher going away fails the program (`the
  agent launcher went away while "…" ran`), and its run.
- **Both containers must see one data folder.** strut names its own in every
  request, and another path than the launcher's is refused.
- **The socket is root's alone** (`0600`), as both containers run as root and
  a sandbox never mounts it.
- **No launcher yet** (the two start together, an update recreates both):
  strut tries for 30 s, then the run fails with `no_sandbox: the agent
  launcher at … does not answer`. strut itself boots without one.
- **A launcher that restarted** finds a sandbox by its run (`open`): the name,
  folders and home are all worked out from the request.

What the launcher can't know is whose a request is (§3): strut names the
person. So no program of a run may start in strut's container, which is what
"Nothing starts in strut's container" below lists.

## The network

A sandbox of a launcher container joins the sandboxes' own Docker network,
with strut on it and no other service. It reaches **the internet and strut's
port**, and nothing else: not another sandbox, not strut's other ports, not
the host, not a service on another network of the machine (Neo4j, the
browser), not the cloud's metadata address, not a private network the machine
is in.

A Docker network alone doesn't give that: containers on one reach each other,
and a cloud's metadata address answers through the host. Docker's own option
to keep containers apart (`enable_icc=false`) would cut strut off too, and
rules on the host would need the host's firewall and root on it. So each
sandbox has **walls of its own** (`wallRules`): `nftables` rules in its own
network namespace, on what it sends. In order:

1. itself: `localhost`, and Docker's name server (127.0.0.11)
2. strut's address, on strut's port
3. nothing else on the sandboxes' network
4. port 53, for a name server Docker asks from in here (on a cloud it is at a
   private or link-local address)
5. nothing private, link-local, shared, multicast or reserved, IPv4 or IPv6

Refused is `reject`, so a program fails at once instead of waiting.

- **How they get there.** Right after a sandbox starts, and before it is
  handed to anyone, the launcher runs `nft` in it with one privileged
  `docker exec` as root. It changes the sandbox's namespace and nothing on the
  host, and needs only `nftables` in strut's image and `nf_tables` in the
  machine's kernel. About 75 ms on a Mac.
- **Why they hold.** A sandbox's programs run as uid 1000 with every
  capability dropped and no way to gain one, so they can neither change the
  rules nor make another network.
- **No walls, no sandbox.** If the rules don't load, the sandbox is removed and
  the run fails (`no_sandbox: … network walls could not be set: <what nft
  said>`). gVisor (`runsc`) has a network stack of its own, and isn't tried:
  expect that error there until it is.
- **The agent programs' fill** has the same walls: its container waits for them
  before `npm install` starts.
- **Nothing connects in.** The rules are on what a sandbox sends, its answers
  included, so a server in one answers `localhost` alone. strut never connects
  to a sandbox.
- **What they leave:** port 53 of any address outside the sandboxes' network,
  and the machine's own public address when it is on its interface, as any
  host on the internet sees it: the ports its firewall opens to everyone.
- **In process** (`STRUT_AGENT_LAUNCHER=docker`) there are none: a laptop's
  sandboxes are on Docker's default network, and reach what a container of its
  owner's would.

## Nothing starts in strut's container

In container mode, every place a program starts or code a model wrote runs:

| Where | Runs |
| --- | --- |
| `exec`; the agent step's `bash`, `rg`, `git ls-files`, `stakgraph`; `acp/prompt`'s agent; every `git/*`; `ctx.services.shell`, whichever step asks | in the run's sandbox |
| a child run (`meta/run-step`, `meta/run-workflow`), a proposal's apply, a follow-up's look, a hold's release | in a sandbox of its own |
| a custom step's code, a pinned version's, and reading its definition when one is published | in the run's sandbox, or a throwaway one (docs/engine.md) |
| the builder's `bash`, in the chat and over MCP | in a sandbox on the builder's own folder |
| the runs of an app's journey, on its copy | in a sandbox each, on the copy's folders |
| the agent step's and the builder's file tool | strut's own code, in that folder alone, under the link rule |
| an app's build | strut's own code (esbuild, Tailwind): it reads the app's files and runs none of them |
| history's git, a package's git, the job sweep, an archive's `tar`, the hand-over's `chown` | strut's own commands, in no folder a sandbox writes, or running nothing from one |
| an installed package's steps | in strut's process, behind their fence: an admin installed them (the owner's ruling) |

A step has one way to start a program: `ctx.startProgram`, its run's. With no
sandbox it is refused (`stepStart`: `no_sandbox: a step's programs start in
its run's sandbox, and this one has none`), never started here instead.

**The browser** is a service of its own on a shared box (`BROWSER_WS_URL`,
docs/browser.md). With none named, strut starts a Chrome of the machine it
runs on, and its image has none.

## Container mode in a run

`STRUT_AGENT_LAUNCHER` (docs/environment.md) turns it on: `docker` is the
launcher in this process, an absolute path the socket of a launcher
container. Unset is `local`, and any other value stops the boot. So does
container mode with no `STRUT_API_KEY`: a sandbox reaches strut's port. In
process, createStrut makes one launcher (`launcherSettings`: Docker's socket
from `DOCKER_HOST` when it is `unix://…`, else `/var/run/docker.sock`;
`STRUT_SANDBOX_IMAGE`, default `ghcr.io/stakwork/strut:stable`; the `bridge`
network; 1024 processes, 4 GiB and 2 CPUs for every sandbox, which are the
launcher container's limits too; `<dataDir>/steps`). Either way it puts
`sandboxRule(launcher)` in the services bag as `sandboxFor`. The
runner asks it for each run (docs/engine.md "Shell").

**A sandbox for each run** (`sandboxRule`). The rule hands back the run's
folders and `start` at once, and makes nothing. The first program makes
the sandbox: the job's folder first when it is missing (Docker mounts only
what exists), then `launcher.sandbox`, then `chown -R` of the run's folder
and the job's (below), then the program. `StartProgram` is synchronous, so
`start` hands back a `Program` at once whose streams are passed on once
the sandbox is there; a stop asked for before then is sent when it starts.
A program whose working directory is outside the folders throws at once.
A sandbox that can't be made (the shape check, or any error from Docker)
is `no_sandbox: <why>` for every program of the run, and the run fails with
it. `remove` waits for a sandbox being made, removes it, and refuses any
program after.

**A conversation's jobs, read-only.** A run that is a turn of a
conversation (the orchestrator's, or any workflow with `params.wake`) gets,
from strut's launch, the jobs that conversation started (`RunOptions.readJobs`,
from the conversation's record). Its sandbox mounts their folders read-only,
at their usual paths, so the agent's own tools read a job's files beside
`job/read`. The newest 20 (`READS_MAX`) whose folder is there, never the
run's own job, never handed over. A job started during a turn is mounted
from the next turn on (a wake turn included). A run it starts gets none.

**The run's folder** is `<dataDir>/artifacts/<run>`: where
`services.artifacts.dir(runId)` puts it (`fileArtifactsCapability`, rooted
at `<dataDir>/artifacts`), with `dataDir` made absolute. The plan's
`<workspace>/artifacts/<runId>` is the same folder: the workspace is the
data folder.

**Owners** (`handToSandbox`, §2.3). strut runs as root in its image, and a
sandbox's programs as 1000. What strut writes into a folder a sandbox mounts
goes to that user with `chown -hR 1000:1000` (links handed over, never
followed): every `exec` folder and script, `git/checkout`'s cache folder,
`app/checkout`, `app/init`, `app/build`'s `dist/`, a launch's attachments,
the SSH agent's socket, and a file or folder the agent's edit tool makes
(`textEditIn`: the tool writes in strut's process, so without the hand-off
the agent's `bash` could not change it; the builder's file tool the same). And the run's and the job's folders
whole, before the run's first program, for what earlier runs left. Nothing in `local`
mode, or when strut isn't root. On Docker Desktop for Mac a bind mount's
files read as the sandbox's user anyway (VirtioFS), so a laptop needs none;
on Linux strut must run as root or as 1000.

**The boot sweep** (`launcher.sweep()`). A run's socket folder is made
before its sandbox and removed after it, so one left in
`<dataDir>/sandboxes/` names a run a dead process left. At boot createStrut
removes each one's sandbox, throwaway home and folder, and every hand-over
container that ended; and the same for the copies a journey left in
`<dataDir>/journeys/`, which goes whole. No sandbox is made until the sweep is done: a resumed
run makes one with the same name. Only this data folder's: another strut on
the same Docker keeps its own.

**The SSH agent's socket** (§4). The agent stays in strut's process. In
container mode its socket is `<dataDir>/sandboxes/<run>/ssh-<8 hex>.sock`,
handed to 1000, and `bash` gets its path. Docker Desktop for Mac can't carry
a Unix socket through a bind mount (`connect` fails `ENOTSUP`), so on a Mac
`sshKeys` works in `local` mode only.

**git** (§4). Every `git/*` command starts in the run's sandbox. The shared
cache under `<dataDir>/repos/` isn't mounted in any sandbox, and a worktree's
`.git` points back into its cache, so in container mode `git/checkout`
keeps a remote's cache in the folder its working copy is in
(`<root>/.git-cache/<host>/<owner>/<name>.git`, `cacheFor`): the job's for a
kept copy, the run's otherwise (removed with the working copy at the run's
end). A job's first checkout clones from the remote; later ones fetch.
The sandbox writes that folder, so any folder on the way to a cache may be
a link it left, and strut follows none (the link rule, §2.3): git, in the
sandbox, makes the cache and its folders (`fetchCache`'s `sandboxRoot`),
and the job sweep and `DELETE /jobs/:id` remove the working copy and the
whole `.git-cache` folder, both right in the job's folder, with no git
(`removeJobRepo`), in strut's own container.
`git/push` takes a working copy whose cache is there. A kept working copy
made in `local` mode points at the shared cache, and fails in container
mode until the sweep removes it.

**The builder's tools** (src/ai/tools.ts). The chat and the MCP door call
`runShell`, not a run, and take the bag's `sandboxFor` as the runner does.
In container mode `bash`, the file tool and the app tools' paths
(`scratch/apps/<name>`) all work in one folder of the builder's own, the
sandbox's, not in strut's data folder as in `local` mode, and the system
prompt says so. Which one:

- **A chat turn** has one sandbox, made at its first command, shared by
  every command of the turn and removed when the turn ends. Its folder is
  the chat's own, `<dataDir>/artifacts/chat-<chat>`, which stays between
  turns. A chat has one turn at a time.
- **The MCP door** has no turn's end to remove one at, so each call gets a
  sandbox of its own, removed after it, on the person's builder folder
  (`<dataDir>/artifacts/builder-<sha256(person), 16 hex>`), which stays. One
  call at a time per person.

**Steps strut runs outside a run** (`inOwnSandbox`, src/shell.ts): a
proposal's apply, a follow-up's look, a hold's release. Each gets a sandbox
of its own, named after it (`proposal:<id>` is `proposal-<id>`). A program
there may start in the job's folder or that sandbox's own; `exec`'s default
folder (`artifacts/proposal:<id>`) is outside both and is refused.

## Tests

- `shape.test.ts`: the shape check, offline. It refuses `..` and every other
  name strut wouldn't make for a job, an extra, second, missing or changed
  mount, another image, user or network, privileges, capabilities, the
  host's namespaces, another command or variable; and a working directory
  outside the mounts.
- `agents.test.ts`: the manifest installs every pin at its exact version
  and approves only opencode's script, at its version; a bump is another
  set; a preset's command in a sandbox and on a person's own machine; goose
  refused in a sandbox.
- `docker.test.ts`: `demux` on canned frames cut anywhere, and the requests
  the launcher sends, against a fake Docker on a temporary Unix socket
  (including the upgraded `exec/start`); the fill (its volume, the hand-over,
  its container as the sandbox's user, once a process, a failure's log and
  the retry) and the sweep of other sets' volumes and of a journey's copies;
  the walls set on a new sandbox and on the fill, and no sandbox without them.
- `socket.test.ts`: both ends over a real socket, offline. A program's input,
  variables, outputs, exit code and stop; 32 MB held back and whole; a caller
  that goes away, a launcher that isn't there yet, goes away or restarted.
  And what is refused before Docker hears of it: every name that leads
  elsewhere, a mount, an image or any other key of the caller's own, another
  data folder, another `op`, no JSON.
- `container.test.ts`: the launcher container's settings from its environment
  and Docker's word on it, and what stops it; the order of the walls' rules.
- `launcher.live.test.ts`: real sandboxes, skipped unless
  `STRUT_TEST_DOCKER=1` (`npm run test:docker`, docs/running.md). It uses
  strut's image when one is local, otherwise `node:22-bookworm-slim`, and
  says which. The agent programs with a set of one small package: filled
  once, read-only in a sandbox, an older set's volume swept. With
  `STRUT_TEST_AGENTS=1` too, strut's real set: each pinned agent answers
  `initialize` from the volume.
- `runs.test.ts`: container mode in a run, offline, over a fake launcher:
  an agent program waiting for the fill, and a failed fill failing it
  alone; none for a run with no program, one for each run and each child run (same
  job and person), removed on success, error and cancel, `no_sandbox:` with
  nothing started locally (the launcher in process and behind its socket), a
  step with no sandbox refused, the working directory and the agent step's `cwd`
  refused outside the folders; a conversation's jobs given to its next
  turn, read-only; a chat turn's two commands in one sandbox; the builder's
  `bash`, file tool and app paths in one folder; a journey's copy;
  `STRUT_AGENT_LAUNCHER` and the key it needs; git's cache in the job's folder and the sweep
  that removes it with no git.
- `runs.live.test.ts`: real runs in real sandboxes, through the launcher's
  socket (`npm run test:docker`):
  `exec`, the agent's `bash`, a file its edit tool makes mid-run that its
  `bash` then changes and removes, the edit tool refusing strut's temp
  folder, a child run's `exec` through `meta/run-step`
  in a sandbox of its own that is gone when it ends, no `secrets.json`, no
  other job's folder and no Docker socket in a sandbox, a conversation's
  earlier job read and never written, `no_sandbox:`, the
  boot sweep, `ssh-add -L` listing the person's key with no key file, and
  an ACP agent's turn (a stand-in in the job's folder) as the sandbox's
  user on a grant's variables, reaching its door from the sandbox, the
  grant revoked at the end, and a custom step written, run with a cassette,
  edited and run again, its code in each run's sandbox as uid 1000.
  `npm run test:docker:linux` (scripts/test-docker-linux.sh) runs it as on
  a box: strut in a container of its image, as root, its data in a volume,
  and the launcher in a second one. The owner hand-off, subpath mounts and
  the SSH case, which a Mac skips, and the walls: `bash` finds its own run
  and job and nothing else of strut's data, no process of strut's, no
  launcher's or Docker's socket; the internet and strut's port answer, and
  the metadata address, a service on another network, an unwalled neighbour
  and another sandbox on its own, the host and another port of strut's are
  each refused at once (every one of the box's shown up and answering strut
  first). `sh scripts/test-docker-linux.sh "the walls"` runs those alone.

**Measured** with `npm run test:docker` on 2026-11-28: a Mac (M4 Max,
Docker Desktop 29.6.2), strut's `stable` image, a person's home already
made, medians of five, three runs. The Mac was busy (load average 24 to 40,
other test suites running), so making and removing a sandbox were slower than
the plan's quiet-machine numbers (§2.2); the `docker` CLI was as slow at the
same moment.

| What | This module | `docker` CLI, same moment |
| --- | --- | --- |
| Make and start a sandbox | 873 to 1061 ms | `run -d`, two mounts: 707 ms |
| Its first program (`true`) | 34 to 57 ms | |
| A program in a running sandbox | 15 to 53 ms | |
| Remove it | 130 to 501 ms | `rm -f`, two mounts: 276 ms |

In the third run removing took 130 ms, as §2.2 measured, so the
slow ones were the load. A bare `DELETE` of a container with no mounts took
180 to 260 ms at the busiest. On
Docker Desktop a bind mount's files show on the Mac as the Mac's user;
inside the sandbox they are 1000's. A Linux box is not measured.

**Measured through real runs** on 2026-11-29, the same Mac, busy again (load
15 to 38; plain `docker run -d` with no mounts took 195 to 320 ms at the same
moment). Ten each, medians:

| What | strut in its image, data in a volume | strut on the Mac, bind mounts |
| --- | --- | --- |
| Make and start, a person's home already made | 322 ms | 538 ms (322 to 2151) |
| Make and start, no person | 558 ms | 1063 ms |
| A run's first `exec` (local: 3 to 11 ms) | 277 ms | 684 ms (260 to 4005) |
| An agent's first `bash` (local: 3 to 5 ms) | 294 ms | 532 ms |
| A program in a running sandbox | 47 ms | 24 to 33 ms |
| Remove | 192 ms | 223 ms |

The Mac's bind mounts (VirtioFS) are most of the difference: three of them
alone took 0.12 to 2.5 s to start on 2026-11-29, against 0.06 s with none.
