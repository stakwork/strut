/**
 * The launcher in a container of its own (plans/agent-containers.md §3): both
 * ends of its Unix socket. `serveLauncher` is the launcher container's
 * (src/agent-launcher.ts), which alone holds Docker's socket; `launcherAt` is
 * strut's, a `Launcher` like the one in process. docs/agent-launcher.md.
 *
 * One connection is one request: a first line of JSON (`Ask`), checked here
 * and built into a sandbox there, so no body of Docker's ever comes from
 * strut. Every request but `start` is answered with one line of JSON,
 * `{ value }` or `{ error }`, and the connection ends. `start` goes on in
 * frames, Docker's own (./docker.ts), both ways until the program ends. The
 * caller going away ends its program.
 */

import { chmod, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { PassThrough, type Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { StartProgram } from "../shell.js";
import { demux, drained, frame, pour } from "./docker.js";
import type { DockerLauncher, Launcher, Sandbox } from "./launcher.js";
import type { SandboxRequest } from "./shape.js";

const sandboxRequest = z.strictObject({
  run: z.string(),
  job: z.string().optional(),
  person: z.string().optional(),
  reads: z.array(z.string()).optional(),
  copy: z.string().optional(),
});
const programRequest = z.strictObject({
  cmd: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  env: z.record(z.string(), z.string()).optional(),
  stdin: z.boolean().optional(),
});
/** `dataDir`: strut's data folder as strut has it. Another path than the
 *  launcher's would mount folders strut doesn't see, so it is refused. */
const dataDir = z.string();
const ask = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("sandbox"), dataDir, req: sandboxRequest }),
  z.strictObject({ op: z.literal("remove"), dataDir, req: sandboxRequest }),
  z.strictObject({ op: z.literal("start"), dataDir, req: sandboxRequest, program: programRequest }),
  z.strictObject({ op: z.literal("agents"), dataDir }),
  z.strictObject({ op: z.literal("sweep"), dataDir }),
]);
type Ask = z.infer<typeof ask>;
type Without<T, K extends string> = T extends unknown ? Omit<T, K> : never;

/** A `start`'s frames to the launcher, and from it. `END` is the program's
 *  end: `{ code, signal }`, or `{ error }` when it did not start. */
const STDIN = 1, STDIN_END = 2, SIGNAL = 3;
const STDOUT = 1, STDERR = 2, END = 3;

/** The longest first line: a program's arguments and variables. */
const LINE_MAX = 16 * 1024 * 1024;

type Fault = { message: string; code?: string };
const fault = (e: unknown): Fault => {
  const code = (e as { code?: unknown } | null)?.code;
  return { message: e instanceof Error ? e.message : String(e), ...(typeof code === "string" ? { code } : {}) };
};
const raised = (f: Fault) => Object.assign(new Error(f.message), f.code ? { code: f.code } : {});

// ── the launcher's end ─────────────────────────────────────────────────────

/** Serves `launcher` at `path`, for the strut whose data folder is
 *  `dataDir`. Resolves once it listens. Only root may connect. */
export async function serveLauncher(launcher: DockerLauncher, path: string, dataDir: string): Promise<Server> {
  // Each run's sandbox made here, so a program that ends because its sandbox
  // was removed says so. One made before a restart is opened by its name.
  const boxes = new Map<string, Sandbox>();
  const boxOf = (req: SandboxRequest) => boxes.get(req.run) ?? launcher.open(req);

  const answer = async (a: Exclude<Ask, { op: "start" }>): Promise<unknown> => {
    if (a.op === "agents") return launcher.agents();
    if (a.op === "sweep") {
      boxes.clear();
      return launcher.sweep();
    }
    const req = a.req as SandboxRequest;
    if (a.op === "sandbox") {
      const box = await launcher.sandbox(req);
      boxes.set(req.run, box);
      return { name: box.name, folders: box.folders };
    }
    await boxOf(req).remove();
    boxes.delete(req.run);
    return undefined;
  };

  /** Runs a program over `socket`; what reads the caller's frames. */
  const start = (a: Extract<Ask, { op: "start" }>, socket: Socket): ((chunk: Buffer) => void) => {
    const program = boxOf(a.req as SandboxRequest).start(a.program as Parameters<StartProgram>[0]);
    const send = async (from: Readable, as: number) => {
      for await (const chunk of from) if (!socket.destroyed && !socket.write(frame(as, chunk as Buffer))) await drained(socket);
    };
    let ended = false;
    socket.on("close", () => void (ended || program.kill("SIGKILL"))); // the caller went away
    void Promise.all([program.exit.catch((e: unknown) => ({ error: fault(e) })), send(program.stdout, STDOUT), send(program.stderr, STDERR)]).then(([end]) => {
      ended = true;
      socket.end(frame(END, JSON.stringify(end)));
    });
    program.stdin?.on("error", () => {}); // it ended before it read everything
    // Its input is not held back while it doesn't read: a signal comes the same way.
    return demux((type, data) => {
      if (type === STDIN) program.stdin?.write(data);
      else if (type === STDIN_END) program.stdin?.end();
      else if (type === SIGNAL && /^SIG[A-Z0-9]+$/.test(data.toString())) program.kill(data.toString() as NodeJS.Signals);
    });
  };

  const server = createServer((socket) => {
    socket.on("error", () => {}); // the close settles it
    let head: Buffer = Buffer.alloc(0);
    let read = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(0x0a);
      if (nl < 0) return void (head.length > LINE_MAX && socket.destroy());
      const line = head.subarray(0, nl).toString("utf8");
      const rest = head.subarray(nl + 1);
      read = () => {}; // one request
      let op: unknown;
      try {
        const said = JSON.parse(line) as { op?: unknown };
        op = said.op;
        const a = ask.parse(said);
        if (a.dataDir !== dataDir) throw new Error(`strut's data folder is ${a.dataDir} and the launcher's is ${dataDir}: both containers need the same volume at the same path`);
        if (a.op === "start") {
          read = start(a, socket);
          if (rest.length) read(rest);
          return;
        }
        answer(a).then(
          (value) => socket.end(`${JSON.stringify({ value })}\n`),
          (e: unknown) => socket.end(`${JSON.stringify({ error: fault(e) })}\n`),
        );
      } catch (e) {
        const error = e instanceof z.ZodError ? { message: `not a request the launcher takes: ${z.prettifyError(e)}` } : fault(e);
        socket.end(op === "start" ? frame(END, JSON.stringify({ error })) : `${JSON.stringify({ error })}\n`);
      }
    };
    socket.on("data", (chunk: Buffer) => read(chunk));
  });

  await rm(path, { force: true }); // what an earlier launcher left there
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  await chmod(path, 0o600);
  return server;
}

// ── strut's end ────────────────────────────────────────────────────────────

/** How long strut waits for a launcher that isn't there yet: Docker starts
 *  the two containers in any order after a reboot, and an update restarts
 *  both. */
const WAIT_MS = 30_000;

/** The launcher that listens at `path`. A `Launcher` as the one in process,
 *  whose every request is a connection of its own, so a launcher that
 *  restarted answers the next one. */
export function launcherAt(path: string, dataDir: string, waitMs = WAIT_MS): Launcher {
  const dial = async (): Promise<Socket> => {
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        return await new Promise<Socket>((resolve, reject) => {
          const socket = connect(path, () => {
            socket.off("error", reject);
            socket.on("error", () => {}); // the close settles it
            resolve(socket);
          }).once("error", reject);
        });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if ((code !== "ENOENT" && code !== "ECONNREFUSED") || Date.now() >= until) throw new Error(`the agent launcher at ${path} does not answer (${code ?? String(e)}): is its container running?`);
        await sleep(250);
      }
    }
  };

  const request = async <T>(a: Without<Exclude<Ask, { op: "start" }>, "dataDir">): Promise<T> => {
    const socket = await dial();
    const said: Buffer[] = [];
    await new Promise<void>((resolve) => {
      socket.on("data", (d: Buffer) => said.push(d));
      socket.on("close", () => resolve());
      socket.write(`${JSON.stringify({ ...a, dataDir })}\n`);
    });
    const text = Buffer.concat(said).toString("utf8");
    if (!text.endsWith("\n")) throw new Error(`the agent launcher went away before it answered "${a.op}"`);
    const { value, error } = JSON.parse(text) as { value?: T; error?: Fault };
    if (error) throw raised(error);
    return value as T;
  };

  const startAt =
    (req: SandboxRequest): StartProgram =>
    ({ cmd, args, cwd, env, stdin: wantStdin }) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = wantStdin ? new PassThrough() : null;
      let socket: Socket | undefined;
      const sent: NodeJS.Signals[] = []; // before the connection is there
      const signal = (sig: NodeJS.Signals) => void (socket!.writable && socket!.write(frame(SIGNAL, sig)));
      const exit = (async () => {
        try {
          socket = await dial();
          socket.write(`${JSON.stringify({ op: "start", dataDir, req, program: { cmd, args, cwd, env, stdin: !!wantStdin } } satisfies Ask)}\n`);
          for (const sig of sent) signal(sig);
          if (stdin) void feed(stdin, socket);
          return await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            const write = pour(socket!);
            let end: { code: number | null; signal: NodeJS.Signals | null; error?: Fault } | undefined;
            const read = demux((type, data) => {
              if (type === STDOUT) write(stdout, data);
              else if (type === STDERR) write(stderr, data);
              else if (type === END) end = JSON.parse(data.toString("utf8"));
            });
            socket!.on("data", read);
            socket!.on("close", () => {
              if (!end) reject(new Error(`the agent launcher went away while "${cmd}" ran`));
              else if (end.error) reject(raised(end.error));
              else resolve({ code: end.code, signal: end.signal });
            });
          });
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
          if (socket) signal(sig);
          else sent.push(sig);
        },
        // What a program leaves running ends with its sandbox (./launcher.ts `startIn`).
        leftRunning: () => false,
      };
    };

  return {
    async sandbox(req) {
      const made = await request<{ name: string; folders: string[] }>({ op: "sandbox", req });
      return { ...made, start: startAt(req), remove: () => request<void>({ op: "remove", req }) };
    },
    agents: () => request<void>({ op: "agents" }),
    sweep: () => request<string[]>({ op: "sweep" }),
  };
}

/** A program's input, to the launcher as it comes. */
async function feed(stdin: PassThrough, socket: Socket): Promise<void> {
  try {
    for await (const chunk of stdin) if (socket.writable && !socket.write(frame(STDIN, chunk as Buffer))) await drained(socket);
    if (socket.writable) socket.write(frame(STDIN_END, ""));
  } catch {
    /* the caller dropped the stream: the program's end says the rest */
  }
}
