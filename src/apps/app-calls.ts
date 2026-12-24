/**
 * AN APP'S CALL, MADE ON A LINKED SERVER: `step_run` on that server's `/mcp`,
 * under the identity its copy of the app carries, held to that copy's grants.
 *
 * Two callers. A linked box's work page copied here sends its own calls home
 * (./peer-pages.ts, with this box's account there), and an app that keeps one
 * set of data sends what it saves and reads to the server it came from
 * (./shared-data.ts, with the person's own link).
 *
 * A file the call names by its `upload` (sent here in parts first,
 * `app/upload` running here) is sent there the same way, through that
 * server's own `app/upload`, and the call names theirs (`uploadsNamed`,
 * `withUploads`).
 */
import { open, rm } from "node:fs/promises";
import { MAX_ATTACHMENT_BYTES, UPLOAD_PART_BYTES, formatBytes, namesUpload, openUpload } from "../ai/attachments.js";
import type { PeerFetchInit } from "../peers.js";
import { DOCUMENT_FILE, TOKEN_META } from "./build.js";

/** The app tool's name on their `/mcp` (`STEP_RUN_TOOL`, ./tools.ts). */
const STEP_RUN = "step_run";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A version of an app on a linked server. */
export interface AppThere {
  /** Our record's id for the server. */
  peer: string;
  /** The app's name there. */
  app: string;
  /** Its version there. */
  version: string;
}

/** One call of the app's: a step, its config, and the scope its templates read. */
export interface AppCallThere {
  type: string;
  config: Record<string, unknown>;
  input?: unknown;
}

/** The step's output, or why there is none: `unreachable`, the server never
 *  answered; `status`, it answered with an HTTP failure. */
export type AppAnswer = { result: unknown } | { error: string; unreachable?: true; status?: number };

/** The server answered with an HTTP failure. */
export class PeerAnswered extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** No answer came from the server. */
export class Unreached extends Error {}

/** A call refused here, its reason as the page reads it. */
class CallRefused extends Error {}

/** The identity their document carries (`<meta name="strut-app-token">`), unescaped. */
export function identityIn(html: string): string | undefined {
  const raw = html.match(new RegExp(`<meta name="${TOKEN_META}" content="([^"]*)">`))?.[1];
  return raw?.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** The files a call names by an upload (`namesUpload`, src/ai/attachments.ts:
 *  `{ name, mediaType?, upload }`, sent in parts first), anywhere in it —
 *  run/launch's `attachments`, job/upload's own fields, a step of theirs
 *  that takes files — each upload once. Pure. */
export function uploadsNamed(value: unknown, out: Map<string, string> = new Map()): Map<string, string> {
  if (Array.isArray(value)) for (const v of value) uploadsNamed(v, out);
  else if (isRecord(value)) {
    if (namesUpload(value) && !out.has(value.upload)) out.set(value.upload, value.name.trim());
    for (const v of Object.values(value)) uploadsNamed(v, out);
  }
  return out;
}

/** `value` with each upload `moved` names replaced by the one it moved to. Pure. */
export function withUploads(value: unknown, moved: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withUploads(v, moved));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withUploads(v, moved);
  if (namesUpload(value) && moved.has(value.upload)) out["upload"] = moved.get(value.upload);
  return out;
}

/** A path of an app's files as a URL's, each segment encoded. */
export const urlPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export interface AppCalls {
  /** A GET there, its answer; throws `PeerAnswered` on an HTTP
   *  failure, `Unreached` with no answer. */
  reply(peer: string, path: string): Promise<Response>;
  /** A version's files there: the route, the token it takes, the listing. */
  filesOf(peer: string, app: string, version: string): Promise<{ base: string; t: string; files: string[] }>;
  /** Keep the identity of a version already read off its document. */
  learn(at: AppThere, identity: string): void;
  /** Run one call there, with their identity for the version. */
  call(at: AppThere, call: AppCallThere): Promise<AppAnswer>;
}

/** `fetch`: a request to a linked server with whichever token the caller goes by. */
export function createAppCalls(deps: { fetch(peer: string, path: string, init?: PeerFetchInit): Promise<Response> }): AppCalls {
  const ask = (peer: string, path: string, init?: PeerFetchInit): Promise<Response> =>
    deps.fetch(peer, path, init).catch((err: unknown) => {
      throw new Unreached(err instanceof Error ? err.message : String(err), { cause: err });
    });
  const reply = async (peer: string, path: string): Promise<Response> => {
    const res = await ask(peer, path);
    if (!res.ok) throw new PeerAnswered(`${peer} answered ${res.status} for ${path.split("?")[0]}: ${(await res.text().catch(() => "")).slice(0, 300)}`, res.status);
    return res;
  };
  /** Their file token for a version, and the files route under it. */
  const filesOf = async (peer: string, app: string, version: string) => {
    const base = `/apps/${encodeURIComponent(app)}/${encodeURIComponent(version)}/files`;
    const listing = (await (await reply(peer, base)).json()) as { files?: unknown; token?: unknown };
    const t = typeof listing.token === "string" ? `?t=${encodeURIComponent(listing.token)}` : "";
    return { base, t, files: Array.isArray(listing.files) ? listing.files.filter((x): x is string => typeof x === "string") : [] };
  };

  // Their identity for a version (`app:<name>@<vN>.<their token>`): read
  // off their document, kept in memory and read again when it is missing.
  const identities = new Map<string, string>();
  const identityKey = (p: AppThere) => `${p.peer}\n${p.app}\n${p.version}`;
  const readIdentity = async (at: AppThere): Promise<string> => {
    const { base, t } = await filesOf(at.peer, at.app, at.version);
    const identity = identityIn(await (await reply(at.peer, `${base}/${DOCUMENT_FILE}${t}`)).text());
    if (!identity) throw new Error(`${at.peer}'s ${at.app}@${at.version} carries no identity in its document`);
    identities.set(identityKey(at), identity);
    return identity;
  };

  return {
    reply,
    filesOf,
    learn: (at, identity) => void identities.set(identityKey(at), identity),
    async call(to, call) {
      /** One `step_run` on their `/mcp`, with their identity for the version. */
      const stepRun = async (identity: string, type: string, config: Record<string, unknown>, input: unknown): Promise<AppAnswer> => {
        const res = await ask(to.peer, "/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: STEP_RUN, arguments: { app: identity, type, config, ...(input !== undefined ? { input } : {}) } },
          }),
        });
        const text = await res.text();
        if (!res.ok) return { error: `${to.peer} answered ${res.status}: ${text.slice(0, 300)}`, status: res.status };
        const line = text.split("\n").find((l) => l.startsWith("data: "));
        let body: { result?: { isError?: boolean; content?: Array<{ text?: unknown }> }; error?: { message?: unknown } };
        try {
          body = JSON.parse(line ? line.slice(6) : text);
        } catch {
          return { error: `${to.peer} answered something that is not JSON-RPC: ${text.slice(0, 200)}` };
        }
        if (body.error) return { error: `${to.peer}: ${String(body.error.message ?? "the call failed")}` };
        const content = body.result?.content?.[0]?.text;
        let out: unknown;
        try {
          out = typeof content === "string" ? JSON.parse(content) : null;
        } catch {
          out = content;
        }
        if (!body.result?.isError) return { result: out };
        return { error: isRecord(out) && typeof out["error"] === "string" ? out["error"] : String(content ?? `${type} failed on ${to.peer}`) };
      };
      let identity: string | undefined;
      /** One call there. Their signing secret moved since the identity was
       *  read: read it again, once. */
      const there = async (type: string, config: Record<string, unknown>, input?: unknown) => {
        identity ??= identities.get(identityKey(to)) ?? (await readIdentity(to));
        const out = await stepRun(identity, type, config, input);
        if (!("error" in out) || !/not a valid app identity/.test(out.error)) return out;
        identity = await readIdentity(to);
        return stepRun(identity, type, config, input);
      };
      /** A file sent here in parts, sent there in parts the same way (their
       *  own `app/upload`, which every page has): their upload's id. */
      const send = async (file: { name: string; path: string; size: number }): Promise<string> => {
        if (file.size > MAX_ATTACHMENT_BYTES) throw new CallRefused(`step_run refused: ${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(MAX_ATTACHMENT_BYTES)}`);
        const handle = await open(file.path, "r");
        try {
          let theirs: string | undefined;
          let at = 0;
          do {
            const part = Buffer.alloc(Math.min(UPLOAD_PART_BYTES, file.size - at));
            const { bytesRead } = await handle.read(part, 0, part.length, at);
            if (bytesRead !== part.length) throw new CallRefused(`step_run refused: ${file.name} changed while it was sent to ${to.peer}`);
            const out = await there("app/upload", { ...(theirs ? { upload: theirs } : {}), at, data: part.toString("base64") });
            if ("error" in out) throw new CallRefused(`step_run refused: ${file.name} could not be sent to ${to.peer}, where this call runs: ${out.error}`);
            const got = out.result as { upload?: unknown; size?: unknown } | null;
            if (typeof got?.upload !== "string" || got.size !== at + part.length) {
              throw new CallRefused(`step_run refused: ${to.peer} answered a part of ${file.name} with ${JSON.stringify(got)}`);
            }
            theirs = got.upload;
            at += part.length;
          } while (at < file.size);
          return theirs;
        } finally {
          await handle.close();
        }
      };
      // The files the call names by an upload are this box's (`app/upload`
      // runs here for a copy's page): each is sent to their box first, and
      // the call names theirs. One this box does not have is refused, never
      // sent on.
      const named = new Map([...uploadsNamed(call.config), ...uploadsNamed(call.input)]);
      const files: Array<{ id: string; name: string; path: string; size: number }> = [];
      try {
        for (const [id, name] of named) files.push({ id, name, ...openUpload(id, `${call.type} (${name})`) });
      } catch (err) {
        return { error: `step_run refused: ${err instanceof Error ? err.message : String(err)}` };
      }
      try {
        const moved = new Map<string, string>();
        for (const file of files) moved.set(file.id, await send(file));
        const config = moved.size ? (withUploads(call.config, moved) as Record<string, unknown>) : call.config;
        const input = moved.size && call.input !== undefined ? withUploads(call.input, moved) : call.input;
        return await there(call.type, config, input);
      } catch (err) {
        if (err instanceof CallRefused) return { error: err.message };
        const error = `${to.peer} could not be reached: ${err instanceof Error ? err.message : String(err)}`;
        return { error, ...(err instanceof PeerAnswered ? { status: err.status } : {}), ...(err instanceof Unreached ? { unreachable: true as const } : {}) };
      } finally {
        // The call takes the files it names, sent or not, as every reader of an upload does.
        await Promise.all(files.map((f) => rm(f.path, { force: true })));
      }
    },
  };
}
