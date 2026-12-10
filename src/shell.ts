/**
 * Shared child-process helpers for every place strut shells out (the agent
 * step's repo tools + bash, the chat builder's bash). One implementation so
 * timeout semantics, output capping, and — critically — env scrubbing are
 * identical everywhere.
 *
 * **The seam.** Every program starts through one function, `StartProgram`:
 * given a program, its arguments, a working directory and variables, it
 * hands back the program's three streams, its exit and a way to stop it. The
 * runners below take one (default `startLocal`), and so does the ACP client
 * (src/steps/lib/acp/_client.ts). A run holds its own (`ctx.startProgram`,
 * handed to the runs it starts), so where its programs run is the run's to
 * say, never a step's config (plans/agent-containers.md §1). `startLocal` is
 * the one spawn in strut's engine: a child of this process.
 *
 * **Env scrubbing.** Children get a MINIMAL environment (`minimalEnv`), not
 * `process.env`: the strut server's env holds exactly the credentials the
 * secrets boundary exists to keep away from models (ANTHROPIC_API_KEY,
 * STRUT_SECRET_KEY, provider keys, …) — a naive spawn would hand them to any
 * model-authored `env`/`printenv` one-liner. Steps get credentials via
 * `ctx.services.secrets`, never ambient env, so scrubbing costs adapters
 * nothing.
 */

import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { StepContext } from "./core.js";
import { bootEnv } from "./env.js";

/** Allowlisted env vars a shell needs to behave normally (run tools from
 *  PATH, resolve ~, write temp files, keep git/locale sane). Everything
 *  else — API keys above all — is withheld. */
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
] as const;

/** The scrubbed child env: allowlisted vars from `process.env` only. */
export function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOWLIST) {
    if (bootEnv()[k] !== undefined) env[k] = bootEnv()[k];
  }
  return env;
}

// ── the seam: one function starts every program ────────────────────────────

/** What to start (`StartProgram`). */
export interface ProgramRequest {
  /** Program to run, resolved from PATH. No shell: `args` reach it verbatim. */
  cmd: string;
  args: string[];
  cwd: string;
  /** Variables on top of the shell basics the start function gives every
   *  program (`minimalEnv()` for `startLocal`). Never the server's own. */
  env?: Record<string, string>;
  /** Pipe stdin (`Program.stdin`). Without it the program reads nothing. */
  stdin?: boolean;
}

/** A started program: its three streams, its exit, and a way to stop it. */
export interface Program {
  /** Null unless the request asked for stdin. */
  stdin: Writable | null;
  stdout: Readable;
  stderr: Readable;
  /** Settles when the program exits (its output may still be arriving;
   *  `closed` waits for that too). Rejects when it could not start, with the
   *  error as the system gave it. */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Send `signal` to the program and everything it started, even after it
   *  has exited. Never throws. */
  kill(signal: NodeJS.Signals): void;
  /** Once it has exited and its output has closed: whether something it
   *  started is still running, which `kill` would end. */
  leftRunning(): boolean;
}

/** Starts a program. The ONE door from strut to the operating system for a
 *  run's programs: the runners below and the ACP client take one, and a run
 *  holds its own (`StepContext.startProgram`). May throw for a request it
 *  cannot even try. */
export type StartProgram = (req: ProgramRequest) => Program;

/** A run's sandbox in container mode (plans/agent-containers.md §2.2): where
 *  its programs start. It is made when the run first starts a program, so a
 *  run that starts none has none, and removed when the run ends. */
export interface RunSandbox {
  start: StartProgram;
  /** The folders a program may start in, the run's own folder first. */
  folders: readonly string[];
  /** The run's socket folder: a socket strut serves the sandbox goes here
   *  (the SSH agent's). */
  sockets: string;
  /** Removes it, with everything still running in it. Nothing when it was
   *  never made. Safe to call twice. */
  remove(): Promise<void>;
}

/** The deployment's rule for a run's programs in container mode: a sandbox
 *  for each run, a child run's included (Decided 20). `reads`: other jobs
 *  whose folders it may read, read-only (the jobs the run's conversation
 *  started). `onFailure` hears a sandbox that could not start, once: the run
 *  fails with it (`no_sandbox:`). Absent from the services bag: `local`
 *  mode, a child of this process. */
export type SandboxFor = (run: { run: string; job?: string; person?: string; reads?: string[]; onFailure?: (err: Error) => void }) => RunSandbox;

/** A step strut runs outside any run (a proposal's apply, a follow-up's
 *  look, a hold's release): in container mode in a sandbox of its own, as a
 *  run is, named after `id`, and removed when `body` is done. Its
 *  `services.shell`, `startProgram` and `sandbox` are the sandbox's. In
 *  `local` mode `ctx` as it is. */
export async function inOwnSandbox<T>(ctx: StepContext<unknown>, id: string, body: (ctx: StepContext<unknown>) => Promise<T>): Promise<T> {
  const sandboxFor = (ctx.services as { sandboxFor?: SandboxFor } | null | undefined)?.sandboxFor;
  if (!sandboxFor) return body(ctx);
  let failure: Error | undefined;
  const box = sandboxFor({
    // A name Docker takes: `proposal:<id>` is `proposal-<id>`.
    run: id.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z0-9]+/, ""),
    ...(ctx.job ? { job: ctx.job } : {}),
    ...(ctx.actor ? { person: ctx.actor } : {}),
    onFailure: (err) => (failure = err),
  });
  try {
    const shell = (req: ProcessRequest) => runProcess(req, box.start);
    const out = await body({ ...ctx, services: { ...(ctx.services as object), shell }, startProgram: box.start, sandbox: { folders: box.folders, sockets: box.sockets } });
    if (failure) throw failure;
    return out;
  } finally {
    await box.remove().catch((err: unknown) => console.error(`[sandbox] ${id}: not removed:`, err));
  }
}

/** Today's spawn: a child of this process with the scrubbed env, in a
 *  process group of its own (`detached`, non-Windows), so `kill` reaches the
 *  whole tree — a `sh -c "a | b"`, or a script that spawned ffmpeg — not just
 *  the immediate child. (The group also outlives a crash of the server.) */
export const startLocal: StartProgram = ({ cmd, args, cwd, env, stdin }) => {
  const detached = process.platform !== "win32";
  const child = spawn(cmd, args, {
    cwd,
    stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
    env: env && Object.keys(env).length ? { ...minimalEnv(), ...env } : minimalEnv(),
    detached,
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on("error", reject); // a spawn failure (ENOENT…); a no-op once it has exited
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  exit.catch(() => {}); // the caller reads the failure; never an unhandled rejection
  return {
    stdin: child.stdin,
    stdout: child.stdout!,
    stderr: child.stderr!,
    exit,
    kill(signal) {
      if (child.pid === undefined) return;
      try {
        if (detached) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* already gone */
      }
    },
    leftRunning: () => detached && child.pid !== undefined && groupAlive(child.pid),
  };
};

/** The program's exit once its stdout and stderr have closed too — a child's
 *  "close": what a runner that reads all of its output waits for. */
export async function closed(program: Program): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const done = (s: Readable) => new Promise<void>((resolve) => (s.closed ? resolve() : s.once("close", () => resolve())));
  const [exit] = await Promise.all([program.exit, done(program.stdout), done(program.stderr)]);
  return exit;
}

/** The platform shell running one command line: `/bin/sh -c`, or
 *  `cmd.exe /d /s /c` on Windows. */
function shellLine(command: string): { cmd: string; args: string[] } {
  return process.platform === "win32"
    ? { cmd: "cmd.exe", args: ["/d", "/s", "/c", command] }
    : { cmd: "/bin/sh", args: ["-c", command] };
}

// ── capture-and-throw: the agent's search tools, the chat builder's bash ────

/** What `capture` appends to an output it cut at its cap. */
export const OUTPUT_TRUNCATED = "[... output truncated ...]";

/** Capture a started program's stdout with a timeout + output cap. Exit 1
 *  with no stderr → "No matches found" (grep/rg/find idiom). `withStderr`
 *  appends a non-empty stderr to a SUCCESSFUL result too — for model-authored
 *  shell lines, where `mkdir /x && … ; echo done` exits 0 and would otherwise
 *  hide the step that failed. */
export function capture(
  program: Program,
  timeoutMs: number,
  maxBytes: number,
  withStderr = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const cap = (s: string) =>
      s.length > maxBytes ? s.slice(0, maxBytes) + `\n\n${OUTPUT_TRUNCATED}` : s;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      program.kill("SIGKILL");
      finish(() => reject(new Error(`Command timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    program.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > maxBytes) {
        program.kill("SIGKILL");
        finish(() => resolve(cap(stdout)));
      }
    });
    // stderr is capped the same way stdout is: a failing build can emit
    // megabytes, and an uncapped string here both risks V8's max string
    // length and dumps the whole thing into a tool result the model reads.
    program.stderr.on("data", (d) => {
      if (stderr.length <= maxBytes) stderr += d.toString();
    });
    closed(program).then(
      ({ code }) =>
        finish(() => {
          if (code === 0) resolve(cap(stdout) + (withStderr && stderr ? `\n[stderr]\n${cap(stderr)}` : ""));
          else if (code === 1 && !stderr) resolve(cap(stdout) || "No matches found");
          else reject(new Error(`Command failed (${code}): ${cap(stderr || stdout || "Unknown error")}`));
        }),
      (err) => finish(() => reject(err)),
    );
  });
}

/** Run a program with explicit args (NO shell) — safe for untrusted args like a
 *  search query (no quoting/escaping/injection). Scrubbed env. */
export const runCmd = (cmd: string, args: string[], cwd: string, timeoutMs = 10000, maxBytes = 10000, start: StartProgram = startLocal) =>
  capture(start({ cmd, args, cwd }), timeoutMs, maxBytes);

/** Run an arbitrary shell command string (the `bash` tools need a full shell).
 *  Scrubbed env — model-authored commands never see the server's API keys.
 *
 *  `extraEnv` is the ONE sanctioned widening of the scrubbed env: the agent
 *  step's `secretsEnv` config resolves named secrets via ctx.services.secrets
 *  and injects the VALUES here — into the subprocess env only, never into a
 *  prompt or log (the model writes `$NAME`; the shell expands it at exec
 *  time, and the agent step masks the values out of every tool output before
 *  the model or the event log sees them). Callers other than that path should
 *  not pass it. */
export const runShell = (
  command: string,
  cwd: string,
  timeoutMs = 15000,
  maxBytes = 10000,
  extraEnv?: Record<string, string>,
  start: StartProgram = startLocal,
) => capture(start({ ...shellLine(command), cwd, ...(extraEnv ? { env: extraEnv } : {}) }), timeoutMs, maxBytes, true);

// ── subprocess: the primitive under ctx.services.shell + the exec step ──────

/** Replace every occurrence of each secret value in `text` with a marker.
 *  Plain string splitting (no regex) — values are opaque tokens. Shared by
 *  the agent step (tool outputs) and the exec step (stdout/stderr). */
export function maskSecretValues(text: string, values: string[]): string {
  let out = text;
  for (const v of values) out = out.split(v).join("[MASKED_SECRET]");
  return out;
}

export interface ProcessRequest {
  /** Program to run, resolved from PATH. No shell: `args` reach the program
   *  verbatim (safe for templated values). For a pipeline run `bash -c`. */
  cmd: string;
  args?: string[];
  cwd: string;
  /** Piped to the child's stdin, then closed. Absent → stdin is closed. */
  stdin?: string;
  /** Widens the scrubbed env (`minimalEnv`). Never `process.env`. */
  env?: Record<string, string>;
  /** SIGKILL the process group after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Per-stream cap: past it the head and tail are kept and the middle is
   *  dropped — the child keeps running. Default 500k chars. */
  maxOutputChars?: number;
  /** Abort → SIGTERM the process group, SIGKILL 2s later. */
  signal?: AbortSignal;
  /** Called once the command has returned, when something it started is
   *  STILL RUNNING — a dev server put in the background, a browser behind
   *  `| tail` whose shell came back — with what ends it. The caller ends
   *  those with the run (`killGroups` from `ctx.onRunEnd`): nothing a run
   *  spawns may outlive it. A function, so a cassette never records it and a
   *  replay never kills a stranger's process. */
  onLeftover?: (left: Leftover) => void;
}

/** What a command left running (`onLeftover`): `kill` ends it. */
export type Leftover = Pick<Program, "kill">;

export interface ProcessResult {
  /** Exit code, or null when the child died from a signal (timeout/abort). */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Either stream exceeded `maxOutputChars`. */
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** Bounded capture of one stream: the first half of the budget verbatim and
 *  the last half as a rolling tail, so both a JSON result (head) and the
 *  error that ended a build (tail) survive truncation. */
class OutputSink {
  private head = "";
  private tail = "";
  private total = 0;
  private readonly headMax: number;
  private readonly tailMax: number;
  constructor(max: number) {
    this.headMax = Math.floor(max / 2);
    this.tailMax = max - this.headMax;
  }
  push(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < this.headMax) {
      const take = this.headMax - this.head.length;
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    if (chunk) {
      this.tail += chunk;
      if (this.tail.length > this.tailMax) this.tail = this.tail.slice(-this.tailMax);
    }
  }
  get truncated(): boolean {
    return this.total > this.headMax + this.tailMax;
  }
  text(): string {
    if (!this.truncated) return this.head + this.tail;
    const dropped = this.total - this.head.length - this.tail.length;
    return `${this.head}\n[... ${dropped} chars truncated ...]\n${this.tail}`;
  }
}

/** Run a program and capture its outcome — the primitive under
 *  `ctx.services.shell` (capabilities.ts) and the `exec` step. Unlike
 *  `runCmd`/`runShell` it never throws on a non-zero exit (the result carries
 *  `code`), doesn't kill on big output, and takes stdin + an abort signal.
 *
 *  The program starts through `start` (default `startLocal`, whose kill
 *  reaches the whole process group). Start failure, e.g. a program that
 *  isn't on PATH, rejects. */
export function runProcess(req: ProcessRequest, start: StartProgram = startLocal): Promise<ProcessResult> {
  const { cmd, args = [], cwd, stdin, env, timeoutMs = 600_000, maxOutputChars = 500_000, signal, onLeftover } = req;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const program = start({ cmd, args, cwd, ...(env ? { env } : {}), ...(stdin !== undefined ? { stdin: true } : {}) });
    const out = new OutputSink(maxOutputChars);
    const err = new OutputSink(maxOutputChars);
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      program.kill("SIGKILL");
    }, timeoutMs);
    const onAbort = () => {
      program.kill("SIGTERM");
      setTimeout(() => program.kill("SIGKILL"), 2000).unref();
    };
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    program.stdout.setEncoding("utf8");
    program.stderr.setEncoding("utf8");
    program.stdout.on("data", (d: string) => out.push(d));
    program.stderr.on("data", (d: string) => err.push(d));
    if (stdin !== undefined && program.stdin) {
      program.stdin.on("error", () => {}); // EPIPE when the child exits before reading
      program.stdin.end(stdin);
    }
    closed(program).then(
      ({ code, signal: sig }) => {
        finish();
        // The program is gone and its output closed; anything still running
        // is what the command left behind.
        if (onLeftover && program.leftRunning()) onLeftover(program);
        resolve({
          code,
          signal: sig,
          stdout: out.text(),
          stderr: err.text(),
          truncated: out.truncated || err.truncated,
          timedOut,
          durationMs: Date.now() - started,
        });
      },
      (e: NodeJS.ErrnoException) => {
        finish();
        reject(e.code === "ENOENT" ? new Error(`command not found: ${cmd}`) : e);
      },
    );
  });
}

/** Whether any process is still in group `pgid` (a signal-0 probe). */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** End what a run's commands left running (`onLeftover`): SIGTERM now,
 *  SIGKILL two seconds later, never awaited — a run's end does not wait on a
 *  server's shutdown. Empties the set. */
export function killGroups(left: Set<Leftover>): void {
  const programs = [...left];
  left.clear();
  for (const p of programs) p.kill("SIGTERM");
  if (programs.length) setTimeout(() => programs.forEach((p) => p.kill("SIGKILL")), 2000).unref();
}

/** `runProcess` for a model-authored command LINE: the platform shell runs it
 *  (`/bin/sh -c`; `cmd.exe /d /s /c` on Windows), so pipes and redirects work,
 *  and the group kill still reaches everything the line started — the
 *  background browser, the `| tail` waiting on it. The agent step's `bash`
 *  tool runs on this; `runShell` above is the older capture-and-throw form. */
export function runShellProcess(
  command: string,
  opts: Omit<ProcessRequest, "cmd" | "args" | "stdin">,
  start: StartProgram = startLocal,
): Promise<ProcessResult> {
  return runProcess({ ...opts, ...shellLine(command) }, start);
}
