import { createInterface } from "node:readline";
import type { Program } from "../../../shell.js";

/**
 * A minimal Agent Client Protocol client (agentclientprotocol.com): JSON-RPC
 * 2.0, one message per line, over a started program's stdin and stdout. Only
 * the client half the `acp/prompt` step needs — initialize, session/new|load|
 * set_mode|set_model|prompt|cancel, and answering the agent's
 * session/request_permission. It advertises no fs or terminal capability, so
 * the agent uses its own tools.
 *
 * It starts nothing: acp/prompt starts the agent through the run's
 * `startProgram` (src/shell.ts) and hands the client the `Program`, a
 * long-lived one spoken to for the whole turn, which `runProcess` (run to
 * completion, output captured) cannot be.
 */

export interface AcpUpdate {
  sessionUpdate: string;
  [k: string]: unknown;
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; kind?: string; rawInput?: unknown };
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface AcpHandlers {
  update: (sessionId: string, update: AcpUpdate) => void;
  permission: (req: PermissionRequest) => PermissionOutcome | Promise<PermissionOutcome>;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** An error the agent answered a request with: its JSON-RPC `code` and
 *  `data` kept, so a caller can tell ACP's errors apart (`AUTH_REQUIRED`). */
export class AcpError extends Error {
  constructor(message: string, readonly code: number | undefined, readonly data: unknown) {
    super(message);
  }
}

/** ACP's `auth_required`: the agent needs its person signed in first. */
export const AUTH_REQUIRED = -32000;

export class AcpClient {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stderr = "";
  private ended = false;
  private exited: Promise<number | null>;

  /** `program`: the agent, started with stdin piped; `name`: what an error calls it. */
  constructor(private program: Program, name: string, private handlers: AcpHandlers) {
    program.stderr.on("data", (d) => (this.stderr = (this.stderr + String(d)).slice(-8000)));
    createInterface({ input: program.stdout }).on("line", (line) => this.onLine(line));
    this.exited = program.exit.then(
      ({ code }) => {
        this.ended = true;
        this.failAll(new Error(`acp: ${name} exited (${code ?? "signal"})${this.tail()}`));
        return code;
      },
      (e: Error) => {
        this.ended = true;
        this.failAll(new Error(`acp: could not start ${name}: ${e.message}`));
        return null;
      },
    );
  }

  /** The last lines the agent wrote to stderr, for an error message. */
  tail(): string {
    const t = this.stderr.trim().split("\n").slice(-5).join("\n");
    return t ? `: ${t}` : "";
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  async close(): Promise<void> {
    if (this.ended) return;
    this.program.stdin?.end();
    const timer = setTimeout(() => this.program.kill("SIGTERM"), 2000);
    await this.exited;
    clearTimeout(timer);
  }

  private send(msg: unknown): void {
    if (this.program.stdin?.writable) this.program.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // an agent's stray log line on stdout
    }
    // A response to one of ours.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const { code, message, data } = msg.error;
        p.reject(new AcpError(`acp: ${message ?? "error"}${data ? ` ${JSON.stringify(data)}` : ""}`, typeof code === "number" ? code : undefined, data));
      }
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      this.handlers.update(msg.params?.sessionId, msg.params?.update ?? {});
      return;
    }
    // A request from the agent: answer it, or say we don't do it.
    if (msg.id !== undefined) {
      if (msg.method === "session/request_permission") {
        Promise.resolve(this.handlers.permission(msg.params))
          .then((outcome) => this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome } }))
          .catch(() => this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }));
        return;
      }
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }
}
