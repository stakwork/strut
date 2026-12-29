/**
 * A play's CALLS (plans/scale-tests.md item 2): every `step_run` the page
 * makes, read off its requests to `/mcp` and `/public/mcp` — the fetch the
 * host answers the page with (`StrutFetch`), so the same recorder works on a
 * throwaway copy and on a real box reached through a fetch of its own.
 * Kept as `calls.json` beside the walkthrough, so it belongs to the same
 * Evidence, about the same app version; the scale run (item 3) replays it
 * as new people.
 *
 * - Each call keeps the app it was made for, by NAME (`step_run`'s `app`
 *   is this box's signed identity, `app:<name>@<vN>.<token>`, which no other
 *   box takes): the replay builds the target's own identity from it, and a
 *   journey across two apps says which app made which call. `public` marks
 *   a call made on `/public/mcp`, whose identity is the public view's.
 * - A call's `config` and its `input` (what `{{ input.* }}` in the config
 *   is filled from) are both kept, and traced the same way.
 * - A value in a later call's config or input that first appeared in an earlier
 *   answer is written `{ from, path }` (the earlier call's index and a dot
 *   path into its answer); the calling person's own id `{ person: "actor" }`.
 *   Only values of `TRACE_MIN` characters or more are matched.
 * - A value of that size in neither the journey file, the app's own files
 *   (a workflow's name in its code) nor an earlier answer is UNTRACED (an id only this copy had): listed on its call, and a
 *   recording with any is not replayed as it is.
 * - A value over `BLOB_MIN` characters (a photo's base64) is kept as a file
 *   of its own beside `calls.json`, `{ blob: "<file>" }`, so the file stays
 *   readable; the replay sends it as it was.
 * - Polling is kept, with its timing: it is load too. `t` counts from when
 *   the first page opened (`start`), not from when the copy was made.
 * - `bytes` is the call's own answer: in a batch, its message alone.
 * - `recordedOn` says where the play ran: `copy` (a throwaway strut) or a
 *   box's origin. The replay (src/scale/replay.ts) refuses a copy's
 *   recording with untraced values, and gives each person a fresh value of
 *   the same shape for those a target's own recording carries.
 */
import { createHash } from "node:crypto";
import type { StrutFetch } from "../browser/service.js";

/** The file beside the walkthrough. */
export const CALLS_FILE = "calls.json";
/** The shortest value matched against earlier answers and the journey file. */
export const TRACE_MIN = 8;
/** The longest value written inline; longer ones are kept as files. */
export const BLOB_MIN = 4096;
/** The page's MCP doors. */
const MCP_PATH = /^\/(?:public\/)?mcp\/?$/;

/** One call as the page made it, before values are traced. */
export interface RawCall {
  /** ms from when the first page opened to the request. */
  t: number;
  /** The persona that made it. */
  as: string;
  /** Their actor id on the strut that answered. */
  actor: string;
  /** The app it was made for, by name. */
  app: string;
  /** Made on `/public/mcp`, as a visitor. */
  public?: true;
  type: string;
  config: unknown;
  input?: unknown;
  ms: number;
  ok: boolean;
  /** The answer's size on the wire. */
  bytes: number;
  /** The step's answer (`structuredContent`, else its text read as JSON). */
  answer?: unknown;
}

/** One call as `calls.json` keeps it. */
export interface JourneyCall {
  t: number;
  as: string;
  /** The app it was made for, by name: the replay sends the target's own identity for it. */
  app: string;
  public?: true;
  type: string;
  config: unknown;
  input?: unknown;
  ms: number;
  ok: boolean;
  bytes: number;
  /** Dot paths of values nothing traces: `config.<path>` or `input.<path>`. */
  untraced?: string[];
}

/** Where a play ran: a throwaway copy, or a box by its origin (`https://dev.stadeum.ai`). */
export type RecordedOn = "copy" | string;

/** `calls.json`. */
export interface JourneyCalls {
  app: string;
  version?: string;
  journey: string;
  /** Where it was recorded; a file without it was recorded on a copy. */
  recordedOn?: RecordedOn;
  calls: JourneyCall[];
  /** How many values nothing traces, over every call: 0 replays as it is. */
  untraced: number;
  /** Dollars the apps' model calls cost in this play, real (full mode) or
   *  as recorded (free mode): what one more person on the journey costs,
   *  a scale run's estimate. Absent where nothing counted them (a play on
   *  a box, whose model calls are that box's). */
  cost?: number;
}

/** What the result says of a play's calls. */
export interface CallsSummary {
  /** The served link of `calls.json`. */
  url: string;
  count: number;
  /** The answers' bytes, summed. */
  bytes: number;
  untraced: number;
}

/** A play's call log: `wrap` the fetch a persona's page is answered by. */
export class CallRecorder {
  readonly calls: RawCall[] = [];
  private started: number | undefined;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The clock's 0: when the first page opens (the driver's `open`). Once. */
  start(): void {
    this.started ??= this.now();
  }

  /** `fetch` as `as` (whose id is `actor`), logging each `step_run` it answers. */
  wrap(fetch: StrutFetch, as: string, actor: string): StrutFetch {
    return async (req, who) => {
      if (req.method !== "POST" || !MCP_PATH.test(new URL(req.url).pathname)) return fetch(req, who);
      const asked = stepRuns(await req.clone().text().catch(() => ""));
      if (!asked.size) return fetch(req, who);
      this.start();
      const started = this.started!;
      const t = this.now() - started;
      const isPublic = new URL(req.url).pathname.startsWith("/public/");
      const res = await fetch(req, who);
      const read = res
        .clone()
        .text()
        .then((body) => {
          const ms = this.now() - started - t;
          const answers = rpcAnswers(body, res.headers.get("content-type") ?? "");
          for (const [id, call] of asked) {
            const a = answers.get(id);
            // One call alone in its request is answered by the whole body.
            const bytes = asked.size === 1 ? Buffer.byteLength(body) : a?.bytes ?? 0;
            this.calls.push({
              t,
              as,
              actor,
              app: call.app,
              ...(isPublic ? { public: true as const } : {}),
              type: call.type,
              config: call.config,
              ...(call.input !== undefined ? { input: call.input } : {}),
              ms,
              ok: res.ok && !!a && a.ok,
              bytes,
              ...(a && a.answer !== undefined ? { answer: a.answer } : {}),
            });
          }
        })
        .catch(() => undefined)
        .finally(() => this.pending.delete(read));
      this.pending.add(read);
      return res;
    };
  }

  /** Every answer read: before the log is written. */
  async settle(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  /** The log as `calls.json` keeps it, and the blobs to keep beside it. */
  file(meta: TraceMeta): { calls: JourneyCalls; blobs: Record<string, string> } {
    return traceCalls(this.calls, meta);
  }
}

/** What a log is traced against: `known` the texts a value may come from
 *  as it is (the journey file, the app's own files). */
export interface TraceMeta {
  app: string;
  version?: string;
  journey: string;
  known: readonly string[];
  /** Where the play ran: `copy` unless a box's origin is given. */
  recordedOn?: RecordedOn;
  /** The apps' model calls' dollars in the play (`JourneyCalls.cost`). */
  cost?: number;
}

interface AskedCall {
  app: string;
  type: string;
  config: unknown;
  input?: unknown;
}

/** The `step_run` calls in a JSON-RPC body (one, or a batch), by id. */
function stepRuns(body: string): Map<string | number, AskedCall> {
  const out = new Map<string | number, AskedCall>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return out;
  }
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    const msg = m as { id?: string | number; method?: string; params?: { name?: string; arguments?: { type?: unknown; config?: unknown; input?: unknown; app?: unknown } } };
    if (msg?.method !== "tools/call" || msg.params?.name !== "step_run" || msg.id === undefined) continue;
    const args = msg.params.arguments;
    if (typeof args?.type !== "string") continue;
    out.set(msg.id, { app: appName(args.app), type: args.type, config: args.config ?? {}, ...(args.input !== undefined ? { input: args.input } : {}) });
  }
  return out;
}

/** The app's name in `step_run`'s `app`: a page's identity
 *  (`app:<name>@<vN>.<token>`, auth.ts `appIdentity`), or a host's name as it is. */
export function appName(app: unknown): string {
  if (typeof app !== "string") return "";
  const m = /^app:(.+)@(?:v\d+|preview-[0-9a-f]{12})\.[^.]*$/.exec(app);
  return m ? m[1]! : app;
}

/** The answers in a JSON-RPC response — JSON, or an event stream of them. */
function rpcAnswers(body: string, contentType: string): Map<string | number, { ok: boolean; answer?: unknown; bytes: number }> {
  /** Each message with its own size: an event's data, or its part of a batch. */
  const messages: Array<{ m: unknown; bytes: number }> = [];
  const take = (text: string) => {
    try {
      const v = JSON.parse(text);
      if (Array.isArray(v)) for (const m of v) messages.push({ m, bytes: Buffer.byteLength(JSON.stringify(m)) });
      else messages.push({ m: v, bytes: Buffer.byteLength(text) });
    } catch {
      /* not one */
    }
  };
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split(/\r?\n/)) if (line.startsWith("data:")) take(line.slice(5).trim());
  } else take(body);
  const out = new Map<string | number, { ok: boolean; answer?: unknown; bytes: number }>();
  for (const { m, bytes } of messages) {
    const msg = m as { id?: string | number; error?: unknown; result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> } };
    if (msg?.id === undefined || (!msg.result && !msg.error)) continue;
    if (msg.error || !msg.result) {
      out.set(msg.id, { ok: false, bytes });
      continue;
    }
    const r = msg.result;
    const text = r.content?.find((c) => c.type === "text")?.text;
    let answer: unknown = r.structuredContent;
    if (answer === undefined && text !== undefined) {
      try {
        answer = JSON.parse(text);
      } catch {
        answer = text;
      }
    }
    out.set(msg.id, { ok: !r.isError, bytes, ...(r.isError ? {} : { answer }) });
  }
  return out;
}

/**
 * The raw log, traced: each call's config and input with values carried forward from
 * earlier answers (`{ from, path }`), the caller's own id (`{ person:
 * "actor" }`), long values as blobs, and what nothing traces marked. An
 * answer counts as earlier when it came back before the call was made.
 */
export function traceCalls(raw: readonly RawCall[], meta: TraceMeta): { calls: JourneyCalls; blobs: Record<string, string> } {
  const sorted = [...raw].sort((a, b) => a.t - b.t);
  const blobs: Record<string, string> = {};
  let untracedTotal = 0;
  const calls = sorted.map((c, i): JourneyCall => {
    const untraced: string[] = [];
    const trace = (v: unknown, path: string): unknown => {
      if (Array.isArray(v)) return v.map((x, k) => trace(x, path ? `${path}.${k}` : String(k)));
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trace(x, path ? `${path}.${k}` : k)]));
      if (typeof v !== "string" || v.length < TRACE_MIN) return v;
      if (v === c.actor) return { person: "actor" };
      if (v.length > BLOB_MIN) {
        const name = `calls-${createHash("sha256").update(v).digest("hex").slice(0, 16)}.txt`;
        blobs[name] = v;
        return { blob: name };
      }
      for (let j = 0; j < i; j++) {
        const e = sorted[j]!;
        if (e.t + e.ms > c.t || e.answer === undefined) continue;
        const at = findValue(e.answer, v);
        if (at !== undefined) return { from: j, path: at };
      }
      if (!meta.known.some((text) => inText(text, v))) untraced.push(path);
      return v;
    };
    const config = trace(c.config, "config");
    const input = c.input !== undefined ? trace(c.input, "input") : undefined;
    untracedTotal += untraced.length;
    return {
      t: c.t,
      as: c.as,
      app: c.app,
      ...(c.public ? { public: true as const } : {}),
      type: c.type,
      config,
      ...(input !== undefined ? { input } : {}),
      ms: c.ms,
      ok: c.ok,
      bytes: c.bytes,
      ...(untraced.length ? { untraced } : {}),
    };
  });
  return {
    calls: { app: meta.app, ...(meta.version ? { version: meta.version } : {}), journey: meta.journey, recordedOn: meta.recordedOn ?? "copy", calls, untraced: untracedTotal, ...(meta.cost !== undefined ? { cost: meta.cost } : {}) },
    blobs,
  };
}

/** The dot path of `want` in `v`, first found. */
function findValue(v: unknown, want: string, path = ""): string | undefined {
  if (v === want) return path;
  if (!v || typeof v !== "object") return undefined;
  for (const [k, x] of Object.entries(v)) {
    const at = findValue(x, want, path ? `${path}.${k}` : k);
    if (at !== undefined) return at;
  }
  return undefined;
}

/** Whether the journey file holds `v`, as written or escaped in JSON. */
function inText(text: string, v: string): boolean {
  return text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1));
}

/** "42 calls, 1.2 MB": what a play cost the box. */
export function callsLine(s: Pick<CallsSummary, "count" | "bytes">): string {
  const mb = s.bytes / 1_000_000;
  const size = mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(s.bytes / 1000))} kB`;
  return `${s.count} call${s.count === 1 ? "" : "s"}, ${size}`;
}
