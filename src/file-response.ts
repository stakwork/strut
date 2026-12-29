// A file on this disk as an HTTP response: what the file routes answer with
// (`GET /jobs/:id/files/<path>`, `GET /artifacts/:runId/<path>`;
// docs/engine.md "Artifacts", HTTP).
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";

/** The bytes a `Range` header asks for of a file `size` long, first and last
 *  inclusive; `null` when none of the file is in it (416); undefined with no
 *  header, or one that is not a single range of bytes (several ranges,
 *  another unit, malformed), which HTTP lets a server answer in full. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) {
    // `-N`: the last N bytes.
    const n = Number(m[2]);
    return n > 0 && size > 0 ? { start: Math.max(0, size - n), end: size - 1 } : null;
  }
  const start = Number(m[1]);
  const last = m[2] ? Number(m[2]) : size - 1;
  if (m[2] && last < start) return undefined;
  return start < size ? { start, end: Math.min(last, size - 1) } : null;
}

/** What changes when a file is written again: its size and the time it was
 *  written. */
export function fileVersion(info: { size: number; mtimeMs: number }): string {
  return `${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}`;
}

/** What of a request the answer depends on. */
export interface FileRequest {
  method: string;
  range?: string | undefined;
  ifRange?: string | undefined;
}

/**
 * The file at `path` as a response, STREAMED from the disk: a request holds
 * a buffer of it, never the file, so what can be served is bounded by the
 * disk and not by memory. Read whole, a file over 2 GiB could not be served
 * at all (`readFile`'s limit: a 4.8 GiB zip a job made, 2026-12-18) and a
 * smaller one was held twice over for each request.
 *
 * It says its length, so a browser shows how far a download is, and answers
 * one byte range (206), so a download that broke resumes and a player
 * seeks. The `etag` (size and time written) is what a browser resumes
 * against: a range sent with an `If-Range` that names another is answered
 * with the whole file. A HEAD opens nothing.
 *
 * Throws as `stat` does (ENOENT), and EISDIR for a folder.
 */
export async function fileResponse(req: FileRequest, path: string, headers: Record<string, string>): Promise<Response> {
  const info = await stat(path);
  if (!info.isFile()) throw Object.assign(new Error(`not a file: ${path}`), { code: "EISDIR" });
  const size = info.size;
  const etag = `"${fileVersion(info)}"`;
  const range = req.ifRange && req.ifRange.trim() !== etag ? undefined : byteRange(req.range, size);
  if (range === null) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const init = {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      etag,
      "accept-ranges": "bytes",
      "content-length": String(end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    },
  };
  if (req.method === "HEAD" || size === 0) return new Response(null, init);
  return new Response(Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream, init);
}
