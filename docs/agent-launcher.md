# The agent launcher

A run's sandbox: a container of strut's own image that sees the run's folders,
its job's folder and one person's home folder, and the programs a run starts
in it. Over Docker's HTTP API, in `src/agent-launcher/`.

This file is the reference for one area of strut; [AGENTS.md](../AGENTS.md) is the
index. A change in this area updates this file, not AGENTS.md.

## Status

The first half of work item 2 of `plans/agent-containers.md`: the module and
its tests. **Nothing in strut calls it yet.** The second half wires it into
runs: `STRUT_AGENT_LAUNCHER`, a sandbox for each run (Decided 20) set as the
run's `startProgram` and removed when the run ends, `no_sandbox:`, the owner
hand-off and link helpers, the SSH agent's socket. The launcher container and
its socket protocol are work item 5.

## Files

| File | What it does |
| --- | --- |
| `shape.ts` | Pure. `LauncherSettings`, `sandboxCreate` (the create call for a run's sandbox), `sandboxProblems` (the shape check), `cwdProblem`, `homeVolume` |
| `docker.ts` | Docker's API over its Unix socket with `node:http` and `socketPath`: `docker(socketPath)` gives `call` (JSON) and `upgrade` (the connection `exec/start` hands over). `demux` splits Docker's frames. Every path is under `/v1.45` |
| `launcher.ts` | `createLauncher(settings).sandbox({ run, job?, person? })` makes and starts a sandbox: `{ name, folders, start, remove }`. `startIn` is the `StartProgram` (src/shell.ts) behind `start` |

No Docker CLI and no dependency. Settings come in as an argument: the module
reads no environment variable and no file but the folders it mounts.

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
| `stepsDir` | the custom steps folder (`<workspace>/steps/custom`) |
| `agentsVolume` | the agent programs volume (`strut-agents`) |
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
  - the custom steps folder, read-only
  - the home folder at `/home/agent`, with `volume-nocopy`
  - the agent programs volume at `/opt/agents`, read-only

**The two mount sources (§2.3).** Without `dataVolume` a folder is a bind of
the same path. With it, it is a `volume` mount of `dataVolume.name` with
`VolumeOptions.Subpath` (the folder's path under `at`), which needs Docker
Engine 26 (API 1.45). Docker mounts only what exists, so a job's folder that
isn't there fails the create. The launcher makes the run's folder and its
socket folder itself.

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

The mounts: each target is one of the six above, at most once each, the five
required ones present (the job's is optional), and each mount exactly as
built (its source, read-only flag and options, and nothing more). A target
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

## Tests

- `shape.test.ts`: the shape check, offline. It refuses `..` and every other
  name strut wouldn't make for a job, an extra, second, missing or changed
  mount, another image, user or network, privileges, capabilities, the
  host's namespaces, another command or variable; and a working directory
  outside the mounts.
- `docker.test.ts`: `demux` on canned frames cut anywhere, and the requests
  the launcher sends, against a fake Docker on a temporary Unix socket
  (including the upgraded `exec/start`).
- `launcher.live.test.ts`: real sandboxes, skipped unless
  `STRUT_TEST_DOCKER=1` (`npm run test:docker`, docs/running.md). It uses
  strut's image when one is local, otherwise `node:22-bookworm-slim`, and
  says which.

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
