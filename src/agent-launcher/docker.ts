/**
 * Docker's HTTP API over its Unix socket, with `node:http` and nothing else:
 * no Docker CLI, no client library (plans/agent-containers.md §3).
 * docs/agent-launcher.md.
 */

import { request } from "node:http";
import type { Duplex, PassThrough, Writable } from "node:stream";

/** The API version every path is under. 1.45 (Engine 26) is the first with
 *  `volume-subpath` mounts (§2.3); Engine 29 takes 1.44 and newer. */
export const API_VERSION = "v1.45";

/** An answer of Docker's that wasn't a success, with its status. */
export class DockerError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface Docker {
  /** One JSON request; the parsed answer (undefined when empty). Throws a
   *  `DockerError` for a status of 400 or more. */
  call<T = any>(method: string, path: string, body?: unknown): Promise<T>;
  /** A request Docker answers by handing over the connection (`101`, as
   *  `exec/start` does): the raw socket and the bytes already read past
   *  the answer's head. */
  upgrade(path: string, body: unknown): Promise<{ socket: Duplex; head: Buffer }>;
}

export function docker(socketPath: string): Docker {
  const open = (method: string, path: string, body: unknown, upgrade: boolean) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      socketPath,
      method,
      path: `/${API_VERSION}${path}`,
      headers: {
        ...(data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        ...(upgrade ? { Connection: "Upgrade", Upgrade: "tcp" } : {}),
      },
    });
    req.end(data);
    return req;
  };
  const failure = (method: string, path: string, status: number, text: string) => {
    let message = text.trim();
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? message;
    } catch {
      /* plain text */
    }
    return new DockerError(`docker ${method} ${path}: ${status} ${message}`, status);
  };
  const read = (res: NodeJS.ReadableStream) =>
    new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });

  return {
    call(method, path, body) {
      return new Promise((resolve, reject) => {
        const req = open(method, path, body, false);
        req.on("error", reject);
        req.on("response", (res) => {
          read(res).then((text) => {
            const status = res.statusCode ?? 0;
            if (status >= 400) return reject(failure(method, path, status, text));
            try {
              resolve(text ? JSON.parse(text) : undefined);
            } catch {
              resolve(text as never);
            }
          }, reject);
        });
      });
    },
    upgrade(path, body) {
      return new Promise((resolve, reject) => {
        const req = open("POST", path, body, true);
        req.on("error", reject);
        req.on("upgrade", (_res, socket, head) => resolve({ socket, head }));
        req.on("response", (res) => {
          read(res).then((text) => reject(failure("POST", path, res.statusCode ?? 0, text)), reject);
        });
      });
    },
  };
}

/** Docker's frames on a stream with no terminal: an 8-byte head (the
 *  stream: 1 stdout, 2 stderr, 3 Docker's own error; three zero bytes; the
 *  size, big-endian) and that many bytes. Feed it chunks as they arrive, cut
 *  anywhere; it calls `onFrame` once per whole frame. */
export function demux(onFrame: (stream: number, data: Buffer) => void): (chunk: Buffer) => void {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4);
      if (pending.length < 8 + size) break;
      onFrame(pending[0]!, pending.subarray(8, 8 + size));
      pending = pending.subarray(8 + size);
    }
  };
}

/** One such frame. The launcher's socket (./socket.ts) speaks them too. */
export function frame(stream: number, data: Buffer | string): Buffer {
  const body = typeof data === "string" ? Buffer.from(data) : data;
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** Writes what a connection brings into a program's streams, and stops
 *  reading the connection while one of them is full: a program nobody reads
 *  waits, as on a pipe, instead of filling this process's memory. */
export function pour(from: Duplex): (to: PassThrough, data: Buffer) => void {
  const full = new Set<PassThrough>();
  return (to, data) => {
    if (to.write(data) || full.has(to)) return;
    full.add(to);
    from.pause();
    void drained(to).then(() => {
      full.delete(to);
      if (!full.size) from.resume();
    });
  };
}

/** Settles when a full stream takes more, or has closed. */
export function drained(to: Writable): Promise<void> {
  return new Promise((resolve) => {
    if (to.destroyed) return resolve();
    const done = () => {
      to.off("drain", done);
      to.off("close", done);
      resolve();
    };
    to.on("drain", done);
    to.on("close", done);
  });
}
