/**
 * The launcher (plans/agent-containers.md §3): makes a run's sandbox, starts
 * its programs in it as a `StartProgram` (src/shell.ts), and removes it.
 * Everything goes through Docker's HTTP API (./docker.ts) and every sandbox
 * passes the shape check (./shape.ts) first. Settings come in as an
 * argument; nothing here reads the environment. docs/agent-launcher.md.
 */

import { mkdir, readdir, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { StartProgram } from "../shell.js";
import { demux, docker, DockerError, pour, type Docker } from "./docker.js";
import { AGENTS_MANIFEST, agentsSet } from "./agents.js";
import {
  AGENTS,
  HOME,
  LABEL,
  RUN_RE,
  SANDBOX_USER,
  agentsVolumeName,
  cwdProblem,
  homeVolume,
  journeysDir,
  sandboxCreate,
  sandboxFolders,
  sandboxName,
  sandboxProblems,
  settingsFor,
  throwawayHome,
  type LauncherSettings,
  type SandboxRequest,
} from "./shape.js";
import { wallRules } from "./walls.js";

export interface Sandbox {
  /** Docker's name for it: `strut-sandbox-<run>`. */
  name: string;
  /** Where a program may start: the mounted folders. */
  folders: string[];
  /** Starts a program in this sandbox. */
  start: StartProgram;
  /** Stops and removes it, with its throwaway home and its socket folder.
   *  Ends everything still running in it. Done when already gone. */
  remove(): Promise<void>;
}

export interface Launcher {
  /** Makes a run's sandbox and starts it. Refuses one the shape check
   *  refuses, before anything reaches Docker. */
  sandbox(req: SandboxRequest): Promise<Sandbox>;
  /** The agent programs (§2.5), once this process has seen them there: on
   *  the first call a short container fills the set's volume from npm when
   *  it isn't filled yet (minutes, the first time on a machine). A failed
   *  fill is tried again on the next call. */
  agents(): Promise<void>;
  /** Removes what a dead process left of strut's data folder: for each run
   *  that still has a socket folder (made before its sandbox, removed after
   *  it), the sandbox, its throwaway home and the folder; the journeys'
   *  copies, their runs' the same; every hand-over or fill container that
   *  ended; and every other set's agent programs volume no container uses.
   *  Before the first sandbox: a resumed run makes one by the same name.
   *  Returns those runs. */
  sweep(): Promise<string[]>;
}

/** The launcher over Docker's socket. */
export interface DockerLauncher extends Launcher {
  /** The handle of a run's sandbox made earlier, by this process or one
   *  before it: what a launcher that restarted removes and starts programs
   *  by. Asks Docker nothing. */
  open(req: SandboxRequest): Sandbox;
}

export function createLauncher(s: LauncherSettings): DockerLauncher {
  const api = docker(s.socketPath);
  // A home volume being made and handed over, so a second sandbox for the
  // same person waits for the hand-off instead of mounting root's volume.
  const making = new Map<string, Promise<void>>();

  /** A home volume the sandbox's user can write (§2.4). Docker makes a new
   *  volume root's, so a short root container of strut's image hands it to
   *  that user, once, when the launcher makes it. The sandbox then mounts it
   *  with volume-nocopy, or Docker hands an empty one back to root. */
  const ensureHome = (name: string, labels: Record<string, string>, fresh: boolean) => {
    const inFlight = making.get(name);
    if (inFlight) return inFlight;
    const made = (async () => {
      if (!fresh) {
        try {
          await api.call("GET", `/volumes/${name}`);
          return; // made earlier, and handed over then
        } catch (e) {
          if (!(e instanceof DockerError && e.status === 404)) throw e;
        }
      }
      await api.call("POST", "/volumes/create", { Name: name, Labels: labels });
      try {
        await handOver(name, HOME);
      } catch (e) {
        // Not left half made: the next sandbox would find it and skip the hand-off.
        await removeVolume(name).catch(() => {});
        throw e;
      }
    })().finally(() => making.delete(name));
    making.set(name, made);
    return made;
  };

  /** The volume's top folder to the sandbox's user, by a short container
   *  of strut's image as root with only `CHOWN` and no network. */
  const handOver = async (volume: string, at: string) => {
    const { Id } = await api.call<{ Id: string }>("POST", "/containers/create", {
      Image: s.image,
      User: "0:0",
      Entrypoint: ["chown", SANDBOX_USER, at],
      Labels: { [LABEL]: "hand-over" },
      HostConfig: {
        NetworkMode: "none",
        CapDrop: ["ALL"],
        CapAdd: ["CHOWN"],
        Mounts: [{ Type: "volume", Source: volume, Target: at, VolumeOptions: { NoCopy: true } }],
      },
    });
    try {
      await api.call("POST", `/containers/${Id}/start`);
      const { StatusCode } = await api.call<{ StatusCode: number }>("POST", `/containers/${Id}/wait`);
      if (StatusCode !== 0) throw new Error(`handing volume ${volume} to the sandbox's user failed (exit ${StatusCode})`);
    } finally {
      await removeContainer(Id).catch(() => {});
    }
  };

  /** Gone, whether it was running, already removing itself (`AutoRemove`) or
   *  never there. */
  const removeContainer = async (name: string) => {
    try {
      await api.call("DELETE", `/containers/${name}?force=true`);
      return;
    } catch (e) {
      if (!(e instanceof DockerError) || (e.status !== 404 && e.status !== 409)) throw e;
      if (e.status === 404) return;
    }
    // 409: Docker is removing it already. Wait for that to finish.
    for (let i = 0; i < 100; i++) {
      try {
        await api.call("GET", `/containers/${name}/json`);
      } catch (e) {
        if (e instanceof DockerError && e.status === 404) return;
        throw e;
      }
      await sleep(100);
    }
    throw new Error(`container ${name} is still being removed`);
  };

  const removeVolume = async (name: string) => {
    for (let i = 0; ; i++) {
      try {
        await api.call("DELETE", `/volumes/${name}`);
        return;
      } catch (e) {
        if (e instanceof DockerError && e.status === 404) return;
        // 409: still in use by a container on its way out.
        if (!(e instanceof DockerError && e.status === 409) || i >= 50) throw e;
        await sleep(100);
      }
    }
  };

  /** The network walls (./walls.ts), in a container that has started and in
   *  which nothing of a run's has: one command as the container's root with
   *  every privilege, the only one there is. `then` runs after them. */
  const wall = async (container: string, then = "") => {
    if (!s.strut) return;
    const at = (await api.call("GET", `/containers/${container}/json`)).NetworkSettings?.Networks?.[s.network] as { IPAddress?: string; IPPrefixLen?: number } | undefined;
    if (!at?.IPAddress || !at.IPPrefixLen) throw new Error(`the sandbox has no address on the network ${s.network}`);
    const { Id } = await api.call<{ Id: string }>("POST", `/containers/${container}/exec`, {
      User: "0:0",
      Privileged: true,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ["/bin/sh", "-c", `/usr/sbin/nft "$1"${then}`, "sh", wallRules(s.strut, { address: at.IPAddress, prefix: at.IPPrefixLen })],
    });
    const { socket, head } = await api.upgrade(`/exec/${Id}/start`, { Detach: false, Tty: false });
    let said = "";
    await new Promise<void>((resolve) => {
      const feed = demux((_stream, data) => void (said = (said + data.toString("utf8")).slice(0, 2000)));
      socket.on("data", feed);
      socket.on("error", () => {});
      socket.on("close", () => resolve());
      if (head.length) feed(head);
    });
    const { ExitCode } = await api.call<{ ExitCode: number }>("GET", `/exec/${Id}/json`);
    if (ExitCode !== 0) throw new Error(`the sandbox's network walls could not be set (exit ${ExitCode}): ${said.trim()}`);
  };

  // ── the agent programs (§2.5) ──────────────────────────────────────────
  const agentsVolume = agentsVolumeName(s);
  const manifest = s.agents ?? AGENTS_MANIFEST;
  let filled: Promise<void> | undefined;

  /** One container, as the sandbox's user, that installs the set into its
   *  volume unless an earlier fill finished it (`.ready`). `flock` keeps a
   *  second fill, another strut's on the same Docker, waiting. A TTY, so its
   *  log reads as plain text when it fails. */
  const fill = async () => {
    try {
      await api.call("GET", `/volumes/${agentsVolume}`);
    } catch (e) {
      if (!(e instanceof DockerError && e.status === 404)) throw e;
      await api.call("POST", "/volumes/create", { Name: agentsVolume, Labels: { "strut.agents": agentsSet(manifest) } });
    }
    // Docker makes a volume root's, the first sandbox that mounts it included.
    await handOver(agentsVolume, AGENTS);
    const { Id } = await api.call<{ Id: string }>("POST", "/containers/create", {
      Image: s.image,
      User: SANDBOX_USER,
      Entrypoint: ["/bin/sh", "-c", s.strut ? `${WALLED}; ${FILL}` : FILL, "sh", JSON.stringify(manifest)],
      Env: ["HOME=/tmp", ...NPM_QUIET],
      Tty: true,
      Labels: { [LABEL]: "fill" },
      HostConfig: {
        NetworkMode: s.network,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        PidsLimit: s.limits.pids,
        Memory: s.limits.memory,
        NanoCpus: Math.round(s.limits.cpus * 1e9),
        Mounts: [{ Type: "volume", Source: agentsVolume, Target: AGENTS, VolumeOptions: { NoCopy: true } }],
        ...(s.runtime ? { Runtime: s.runtime } : {}),
      },
    });
    try {
      await api.call("POST", `/containers/${Id}/start`);
      await wall(Id, " && touch /tmp/walled");
      const waited = api.call<{ StatusCode: number }>("POST", `/containers/${Id}/wait`);
      waited.catch(() => {}); // after a timeout, the removal below ends it
      const timeout = sleep(FILL_TIMEOUT_MS, { StatusCode: -1 }, { ref: false }); // never holds the process open
      const { StatusCode } = await Promise.race([waited, timeout]);
      if (StatusCode === 0) return;
      const log = String((await api.call("GET", `/containers/${Id}/logs?stdout=true&stderr=true&tail=15`).catch(() => "")) ?? "");
      const why = StatusCode === -1 ? `still running after ${FILL_TIMEOUT_MS / 60_000} minutes` : `exit ${StatusCode}`;
      throw new Error(`installing the agent programs into ${agentsVolume} failed (${why})${log.trim() ? `: ${log.trim()}` : ""}`);
    } finally {
      await removeContainer(Id).catch(() => {});
    }
  };

  const open = (req: SandboxRequest): Sandbox => {
    const own = settingsFor(req, s);
    const create = sandboxCreate(req, own);
    const problems = sandboxProblems(create, own);
    if (problems.length) throw new Error(`sandbox refused: ${problems.join("; ")}`);
    const f = sandboxFolders(req, own);
    const folders = [f.run, f.sockets, ...(f.job ? [f.job] : []), ...f.reads, f.steps, HOME, AGENTS];
    let removing = false;
    return {
      name: create.name,
      folders,
      start: startIn(api, create.name, folders, () => removing),
      async remove() {
        removing = true;
        await removeContainer(create.name);
        if (req.person === undefined) await removeVolume(throwawayHome(req.run));
        await rm(f.sockets, { recursive: true, force: true });
      },
    };
  };

  return {
    open,
    agents() {
      return (filled ??= fill().catch((e: unknown) => {
        filled = undefined;
        throw e;
      }));
    },
    async sweep() {
      const names = (at: string) => readdir(at).catch(() => [] as string[]);
      const journeys = journeysDir(s.dataDir);
      const bases = [s.dataDir, ...(await names(journeys)).map((copy) => `${journeys}/${copy}/data`)].map((at) => `${at}/sandboxes`);
      const runs: string[] = [];
      for (const base of bases) {
        for (const run of await names(base)) {
          if (RUN_RE.test(run)) {
            await removeContainer(sandboxName(run));
            await removeVolume(throwawayHome(run));
            runs.push(run);
          }
          await rm(`${base}/${run}`, { recursive: true, force: true });
        }
      }
      await rm(journeys, { recursive: true, force: true });
      for (const label of ["hand-over", "fill"]) {
        const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${label}`], status: ["exited", "dead"] }));
        const ended = await api.call<{ Id: string }[]>("GET", `/containers/json?all=true&filters=${filters}`);
        for (const c of ended) await removeContainer(c.Id).catch(() => {});
      }
      // Another set's programs: Docker refuses (409) one a container uses.
      const set = new RegExp(`^${s.agentsVolume.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9a-f]{12}$`);
      const named = encodeURIComponent(JSON.stringify({ name: [`${s.agentsVolume}-`] }));
      const { Volumes } = await api.call<{ Volumes: { Name: string }[] | null }>("GET", `/volumes?filters=${named}`);
      for (const v of Volumes ?? []) {
        if (!set.test(v.Name) || v.Name === agentsVolume) continue;
        await api.call("DELETE", `/volumes/${v.Name}`).catch((e: unknown) => {
          if (!(e instanceof DockerError && (e.status === 404 || e.status === 409))) throw e;
        });
      }
      return runs;
    },
    async sandbox(req) {
      const box = open(req); // refuses what the shape check refuses
      const own = settingsFor(req, s);
      const create = sandboxCreate(req, own);
      const f = sandboxFolders(req, own);
      const throwaway = req.person === undefined;
      const home = throwaway ? throwawayHome(req.run) : homeVolume(req.person!);
      try {
        // Docker mounts only what exists. The run's folders are strut's to
        // make; a job's folder must already be there, or Docker refuses it.
        await mkdir(f.run, { recursive: true });
        await mkdir(f.sockets, { recursive: true });
        // A person's home outlives every sandbox, so it carries no sandbox's label.
        await ensureHome(home, throwaway ? { [LABEL]: req.run } : { "strut.home": "1" }, throwaway);
        await api.call("POST", `/containers/create?name=${create.name}`, create.body);
        await api.call("POST", `/containers/${create.name}/start`);
        await wall(create.name);
      } catch (e) {
        await box.remove().catch(() => {});
        throw e;
      }
      return box;
    },
  };
}

/** The fill (§2.5): one at a time on a volume, nothing when an earlier one
 *  finished, then `npm install` of the manifest (`$1`), which runs only the
 *  install scripts it approves. */
const FILL = `set -e; cd ${AGENTS}; exec 9>.lock; flock 9; [ -f .ready ] && exit 0; printf "%s" "$1" > package.json; npm install; touch .ready`;

/** On a box with network walls, the fill waits for its own (`wall`), 30 seconds at most. */
const WALLED = "i=0; until [ -e /tmp/walled ]; do i=$((i+1)); [ $i -gt 300 ] && { echo no network walls >&2; exit 1; }; sleep 0.1; done";

/** npm with no network calls of its own beyond the install, and plain output. */
const NPM_QUIET = ["npm_config_cache=/tmp/npm", "npm_config_update_notifier=false", "npm_config_fund=false", "npm_config_audit=false", "npm_config_progress=false", "npm_config_color=false"];

/** How long a fill may take: about 1 GB from npm. */
const FILL_TIMEOUT_MS = 15 * 60_000;

/** The program runs under `sh`, which first says its process id and then
 *  becomes the program. Docker makes each exec'd process the leader of its
 *  own session and process group, so that id is the group a stop reaches. A
 *  program that isn't there is said on stderr before the id, as a local
 *  spawn's ENOENT. */
const WRAP = 'command -v "$1" >/dev/null 2>&1 || { echo "command not found: $1" >&2; exit 127; }; echo $$; exec "$@"';

/** Linux's numbers, to read an exit code of 128 + N as the signal sent. */
const LINUX_SIGNALS: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
};

/** `StartProgram` in a running sandbox: `docker exec -i -w <cwd> -e …`, over
 *  the API. The request's variables go on top of the sandbox's own (its
 *  image's, and `HOME`). Throws, before anything reaches Docker, for a
 *  working directory outside the mounted folders.
 *
 *  Differences from `startLocal`, both from Docker's API:
 *  - `exit` settles once Docker has ended the program's output stream,
 *    which is when its stdout and stderr have closed.
 *  - `leftRunning()` is always false. What a program leaves running ends
 *    when its sandbox is removed, at its run's end (Decided 20), which is
 *    when a run ends a local program's leftovers. */
export function startIn(api: Docker, container: string, folders: string[], removing: () => boolean = () => false): StartProgram {
  return ({ cmd, args, cwd, env, stdin: wantStdin }) => {
    const problem = cwdProblem(cwd, folders);
    if (problem) throw new Error(problem);

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = wantStdin ? new PassThrough() : null;
    let group: number | null = null;
    const sent: NodeJS.Signals[] = [];

    const signal = (sig: NodeJS.Signals) => {
      api
        .call<{ Id: string }>("POST", `/containers/${container}/exec`, {
          Cmd: ["/bin/sh", "-c", 'kill -s "$1" -- "-$2" 2>/dev/null', "sh", sig.replace(/^SIG/, ""), String(group)],
        })
        .then(({ Id }) => api.call("POST", `/exec/${Id}/start`, { Detach: true }))
        .catch(() => {});
    };

    const exit = (async () => {
      let early = ""; // what was said before the program started: the reason it didn't
      try {
        const { Id } = await api.call<{ Id: string }>("POST", `/containers/${container}/exec`, {
          AttachStdin: !!wantStdin,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          WorkingDir: cwd,
          Env: Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`),
          Cmd: ["/bin/sh", "-c", WRAP, "sh", cmd, ...args],
        });
        const { socket, head } = await api.upgrade(`/exec/${Id}/start`, { Detach: false, Tty: false });
        const write = pour(socket);
        let before: Buffer | null = Buffer.alloc(0); // stdout up to the wrapper's line; null once read
        const feed = demux((stream, data) => {
          if (stream === 1 && before) {
            before = Buffer.concat([before, data]);
            const nl = before.indexOf(0x0a);
            if (nl < 0) return;
            const id = before.subarray(0, nl).toString();
            data = before.subarray(nl + 1);
            before = null;
            if (/^\d+$/.test(id)) group = Number(id);
            for (const sig of group === null ? [] : sent) signal(sig);
            if (data.length) write(stdout, data);
          } else if (stream === 1) write(stdout, data);
          else if (stream === 2) {
            if (group === null && early.length < 4096) early += data.toString("utf8");
            write(stderr, data);
          } else if (stream === 3) early += data.toString("utf8"); // Docker's own error
        });
        await new Promise<void>((resolve) => {
          socket.on("data", feed);
          socket.on("error", () => {}); // the close settles it; the exit code tells
          socket.on("close", () => resolve());
          if (head.length) feed(head);
          if (stdin) stdin.pipe(socket);
        });
        const inspect = () => api.call<{ Running: boolean; ExitCode: number }>("GET", `/exec/${Id}/json`);
        let info: { Running: boolean; ExitCode: number };
        try {
          info = await inspect();
          while (info.Running) {
            await sleep(100);
            info = await inspect();
          }
        } catch (e) {
          // The sandbox was removed under it, and its exec with it.
          if (group !== null && removing() && e instanceof DockerError && e.status === 404) return { code: null, signal: "SIGKILL" as const };
          throw e;
        }
        if (group === null) {
          const err = new Error(early.trim() || `${cmd} did not start (exit ${info.ExitCode})`);
          throw info.ExitCode === 127 ? Object.assign(err, { code: "ENOENT" }) : err;
        }
        // Removing the sandbox kills what runs in it (128 + 9).
        const killed: NodeJS.Signals[] = removing() ? [...sent, "SIGKILL"] : sent;
        const by = killed.find((sig) => LINUX_SIGNALS[sig] !== undefined && info.ExitCode === 128 + LINUX_SIGNALS[sig]!);
        return by ? { code: null, signal: by } : { code: info.ExitCode, signal: null };
      } finally {
        stdout.end();
        stderr.end();
      }
    })();
    exit.catch(() => {}); // the caller reads the failure; never an unhandled rejection

    return {
      stdin,
      stdout,
      stderr,
      exit,
      kill(sig) {
        sent.push(sig);
        if (group !== null) signal(sig); // before that, the group's line sends it
      },
      leftRunning: () => false,
    };
  };
}
