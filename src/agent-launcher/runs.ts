/**
 * Container mode in strut's own process (plans/agent-containers.md §1, §2):
 * the setting, the launcher's settings, the owner hand-off, the rule that
 * gives each run a sandbox of its own (`SandboxFor`, Decided 20), and a
 * step's one way to start a program (`stepStart`). Light on purpose: steps
 * import it, and nothing here loads the launcher. docs/agent-launcher.md.
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { bootEnv } from "../env.js";
import { encodeId } from "../session-store.js";
import { runProcess, startLocal, type Program, type ProgramRequest, type SandboxFor, type StartProgram } from "../shell.js";
import type { Launcher, Sandbox } from "./launcher.js";
import { AGENTS, HOME, SANDBOX_USER, cwdProblem, sandboxFolders, settingsFor, type LauncherSettings } from "./shape.js";

/** `local`: a child of this process. The other two are container mode:
 *  `docker`, the launcher in this process, or the path of the socket a
 *  launcher in a container of its own listens on (./socket.ts). */
export type LauncherMode = "local" | "docker" | `/${string}`;

/** `STRUT_AGENT_LAUNCHER`: unset is `local`; `docker` or a socket's absolute
 *  path is container mode; anything else is refused. The deployment's
 *  choice, never a step's. */
export function launcherMode(env: NodeJS.ProcessEnv = bootEnv()): LauncherMode {
  const v = env["STRUT_AGENT_LAUNCHER"]?.trim();
  if (!v) return "local";
  if (v === "docker") return "docker";
  if (v.startsWith("/")) return v as `/${string}`;
  throw new Error(`STRUT_AGENT_LAUNCHER="${v}" is not a mode: leave it unset for local mode, or set it to docker or to the launcher's socket (an absolute path)`);
}

/** The mode at boot. A sandbox reaches strut's port, so container mode needs
 *  the key that closes it (§2.1). */
export function launcherModeAtBoot(env: NodeJS.ProcessEnv = bootEnv()): LauncherMode {
  const mode = launcherMode(env);
  if (mode !== "local" && !env["STRUT_API_KEY"]?.trim()) {
    throw new Error("container mode (STRUT_AGENT_LAUNCHER) needs STRUT_API_KEY: a sandbox can reach this server, and without a key every endpoint is open to it");
  }
  return mode;
}

/** A step's way to start a program: its run's own (`ctx.startProgram`), or
 *  in `local` mode a child of this process. In container mode a step with no
 *  sandbox starts nothing (Decided 19). */
export function stepStart(ctx: { startProgram?: StartProgram } | undefined): StartProgram {
  if (ctx?.startProgram) return ctx.startProgram;
  if (launcherMode() !== "local") throw new Error("no_sandbox: a step's programs start in its run's sandbox, and this one has none");
  return startLocal;
}

/** The launcher's settings for container mode in this process: Docker's own
 *  socket (`DOCKER_HOST` when it is `unix://…`), strut's image
 *  (`STRUT_SANDBOX_IMAGE`), the default network, and limits that are the
 *  same for every sandbox. strut's folders are real folders on Docker's host
 *  (a laptop). The launcher container's are ./container.ts's. */
export function launcherSettings(dataDir: string, env: NodeJS.ProcessEnv = bootEnv()): LauncherSettings {
  const host = env["DOCKER_HOST"]?.trim();
  if (host && !host.startsWith("unix://")) throw new Error(`DOCKER_HOST="${host}": container mode needs Docker's Unix socket (unix://…)`);
  return {
    socketPath: host ? host.slice("unix://".length) : "/var/run/docker.sock",
    image: env["STRUT_SANDBOX_IMAGE"]?.trim() || "ghcr.io/stakwork/strut:stable",
    network: "bridge",
    limits: { pids: 1024, memory: 4 * 1024 ** 3, cpus: 2 },
    dataDir,
    stepsDir: join(dataDir, "steps"),
    agentsVolume: "strut-agents",
  };
}

/**
 * The owner hand-off (§2.3 "Owners"). strut runs as root and a sandbox's
 * programs as its user, so what strut writes into a folder a sandbox mounts
 * goes to that user, with everything under it: links are handed over
 * themselves, never followed (`chown -hR`). Nothing in `local` mode, or when
 * strut is not root (its files are already its own user's). A path that is
 * not there is skipped.
 */
export async function handToSandbox(...paths: string[]): Promise<void> {
  if (launcherMode() === "local" || process.getuid?.() !== 0) return;
  const there = paths.filter((p) => existsSync(p));
  if (!there.length) return;
  const r = await runProcess({ cmd: "chown", args: ["-hR", SANDBOX_USER, "--", ...there], cwd: "/", timeoutMs: 600_000 });
  if (r.code !== 0) throw new Error(`handing ${there.join(", ")} to the sandbox's user failed: ${(r.stderr || r.stdout).trim()}`);
}

/** How many of a conversation's jobs a run's sandbox mounts, the newest. */
export const READS_MAX = 20;

/**
 * A sandbox for each run (Decided 20), from one launcher: what goes in the
 * services bag as `sandboxFor`. Nothing is made until the run starts its
 * first program, so a run that starts none has none. Then the sandbox is
 * made on the run's folder, its job's folder (made here when missing: Docker
 * mounts only what exists) and its person's home, and both folders are
 * handed to the sandbox's user before the first program starts. `reads`,
 * the jobs the run's conversation started, are mounted read-only: the
 * newest `READS_MAX` whose folder is there, never the run's own job, and
 * never handed over. A sandbox that can't be made fails every program of
 * the run with `no_sandbox: …`, and `onFailure` hears it once. `ready` holds every sandbox back until it
 * settles (the boot sweep of what a dead process left). `copy`: the rule of a
 * journey's throwaway strut, whose data folder is under this one's
 * (`SandboxRequest.copy`).
 */
export function sandboxRule(launcher: Launcher, settings: LauncherSettings, opts: { ready?: Promise<unknown>; copy?: string } = {}): SandboxFor {
  const copy = opts.copy !== undefined ? { copy: opts.copy } : {};
  const s = settingsFor(copy, settings);
  return ({ run, job, person, reads, onFailure }) => {
    const others = [...new Set(reads ?? [])].filter((j) => j !== job && existsSync(`${s.dataDir}/jobs/${encodeId(j)}`)).slice(-READS_MAX);
    const req = { run, ...copy, ...(job !== undefined ? { job } : {}), ...(person !== undefined ? { person } : {}), ...(others.length ? { reads: others } : {}) };
    const f = sandboxFolders(req, s);
    const folders = [f.run, f.sockets, ...(f.job ? [f.job] : []), ...f.reads, f.steps, HOME, AGENTS];
    let made: Promise<Sandbox> | undefined;
    let removed = false;
    const make = (): Promise<Sandbox> =>
      (made ??= (async () => {
        await opts.ready;
        if (f.job) await mkdir(f.job, { recursive: true });
        const box = await launcher.sandbox(req);
        try {
          // What strut or an earlier run left there as root: an attachment,
          // a checkout, a job's files from before container mode.
          await handToSandbox(f.run, ...(f.job ? [f.job] : []));
        } catch (e) {
          await box.remove().catch(() => {});
          throw e;
        }
        return box;
      })().catch((e: unknown) => {
        const err = new Error(`no_sandbox: ${e instanceof Error ? e.message : String(e)}`);
        onFailure?.(err);
        throw err;
      }));
    // An agent program (§2.5) waits for its volume to be filled as well.
    // A fill that fails fails that program alone, not the run's sandbox.
    const withAgents = () =>
      make().then(async (box) => {
        try {
          await launcher.agents();
        } catch (e) {
          throw new Error(`the agent programs are not installed: ${e instanceof Error ? e.message : String(e)}`);
        }
        return box;
      });
    const start: StartProgram = (p) => {
      const problem = cwdProblem(p.cwd, folders);
      if (problem) throw new Error(problem);
      if (removed) throw new Error("no_sandbox: the run has ended, and its sandbox with it");
      return later(p.cmd.startsWith(`${AGENTS}/`) ? withAgents() : make(), p);
    };
    return {
      start,
      folders,
      sockets: f.sockets,
      async remove() {
        removed = true;
        const box = await made?.catch(() => undefined);
        await box?.remove();
      },
    };
  };
}

/** A `Program` handed back at once (`StartProgram` is synchronous) for one
 *  that starts once its sandbox is there. Its streams are passed on; a stop
 *  asked for before then is sent when it starts. A sandbox that never comes
 *  rejects `exit` with its error. */
function later(box: Promise<Sandbox>, req: ProgramRequest): Program {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = req.stdin ? new PassThrough() : null;
  let program: Program | undefined;
  const sent: NodeJS.Signals[] = [];
  const exit = box.then(
    (b) => {
      try {
        program = b.start(req);
      } catch (e) {
        stdout.end();
        stderr.end();
        throw e;
      }
      for (const sig of sent) program.kill(sig);
      program.stdout.pipe(stdout);
      program.stderr.pipe(stderr);
      if (stdin && program.stdin) stdin.pipe(program.stdin);
      return program.exit;
    },
    (e: unknown) => {
      stdout.end();
      stderr.end();
      throw e;
    },
  );
  exit.catch(() => {}); // the caller reads the failure; never an unhandled rejection
  return {
    stdin,
    stdout,
    stderr,
    exit,
    kill(sig) {
      if (program) program.kill(sig);
      else sent.push(sig);
    },
    // What a program leaves running ends with the sandbox, at the run's end.
    leftRunning: () => false,
  };
}
