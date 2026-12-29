/**
 * REPLAY (plans/scale-tests.md item 3): a journey's `calls.json`
 * (src/journeys/calls.ts) played against a target strut as N new people,
 * with no browser. Each call is timed and its end sorted, so the scale run
 * (item 6) can read p50, p95 and errors by kind beside the pulse.
 *
 * - ONE NEW PERSON PER PERSONA: each copy signs up a fresh P-256 key for
 *   every `as` in the recording, through the real sign-up (`GET
 *   /visitors/challenge`, signed, `POST /visitors/session { method: "key" }`).
 *   `{ person: "actor" }` is that person's own id.
 * - AT THE TARGET'S OWN ADDRESS, the way visitors reach it, never over a
 *   peer link (which carries the admin's credential), and only through the
 *   `http` it is handed (a step's `ctx.services.http`).
 * - THE TARGET'S OWN IDENTITY for each call's app: the `strut-app-token`
 *   meta of the page the target serves for it — the public view's document
 *   for a `public` call, the app's own document otherwise — read once per
 *   app per replayer, never once per call.
 * - VALUES: `{ from, path }` is that person's own earlier answer, `{ blob }`
 *   the file as recorded. A recording with untraced values is refused unless
 *   it was recorded on the target (`recordedOn`); there each such value is
 *   one the page made, and each person gets a fresh one of the same shape (a
 *   UUID a new UUID, an ISO time now; anything else as recorded).
 * - PACE: each call goes at its recorded `t` from its person's start,
 *   polling included; copies start spread across `rampMs`. People run at
 *   once: nothing here waits on one person before starting the next.
 * - ENDS: `ok`, `refused` (with the budget the answer names in its `budget`
 *   field, as the pulse's `refused` names it, src/pulse.ts; a 429 naming
 *   none is `refused`), `step` (the step or its door said no), `5xx`,
 *   `timeout`, `unreachable` (no answer at all), `skipped` (a call whose
 *   earlier answer it carries never came).
 */
import { randomBytes, randomUUID, webcrypto } from "node:crypto";
import type { HttpCapability, HttpResponse } from "../capabilities.js";
import type { JourneyCall, JourneyCalls } from "../journeys/calls.js";

/** How a call (or a sign-up) ended. */
export type End = "ok" | "refused" | "step" | "5xx" | "timeout" | "unreachable" | "skipped";

/** A call's timeout, by default: a polling `run/get` waits up to its own `wait`. */
export const CALL_TIMEOUT_MS = 30_000;
/** The visit a host names on `/public/mcp` (public-surface.ts `VISIT_HEADER`). */
const VISIT_HEADER = "x-strut-visit";
/** Item 4's test token, on every request when one is given. */
export const TEST_HEADER = "x-strut-test";
/** The page's identity in its document (apps/build.ts `TOKEN_META`). */
const TOKEN_META = /<meta name="strut-app-token" content="([^"]+)">/;

/** The budget a refusal names (src/pulse.ts `budgetRefusal`): a JSON
 *  body's `budget`, or a tool's error result's `structuredContent.budget`. */
const budgetOf = (v: unknown): string | undefined => {
  const b = (v as { budget?: unknown } | undefined)?.budget;
  return typeof b === "string" ? b : undefined;
};

export interface ReplayOptions {
  http: HttpCapability;
  /** The target's own address (`https://dev.stadeum.ai`). */
  target: string;
  /** Item 4's test token. Without it, the per-address budgets hold. */
  testToken?: string;
  /** Copies start spread across this many ms (0: all at once). */
  rampMs?: number;
  timeoutMs?: number;
  /** Told of each call and sign-up as it ends, so a scale run (item 6)
   *  counts it at once, not when the play is over. */
  onCall?: (c: CallEnded) => void;
}

/** A call (or a sign-up) as it ended, for `onCall`. */
export interface CallEnded {
  copy: number;
  as: string;
  /** `step_run`'s type; absent for the sign-up. */
  type?: string;
  /** When it was sent, epoch ms. */
  sent: number;
  ms: number;
  end: End;
  refused?: string;
  error?: string;
}

/** One call as it went. `t` is when the recording made it, `at` when this
 *  person made it, both from the person's start. */
export interface CallResult {
  i: number;
  type: string;
  t: number;
  at: number;
  ms: number;
  end: End;
  /** The budget that refused it. */
  refused?: string;
  status?: number;
  error?: string;
}

/** One new person: a persona of one copy. */
export interface PersonResult {
  copy: number;
  as: string;
  actor?: string;
  /** ms from the replay's start to this person's. */
  start: number;
  signUp: Omit<CallResult, "i" | "type" | "t" | "at">;
  calls: CallResult[];
}

/** A journey replayed, as the scale run reads it. */
export interface JourneyReplay {
  app: string;
  journey: string;
  version?: string;
  copies: number;
  people: PersonResult[];
  /** Over the calls that ended `ok`, in ms. */
  p50: number;
  p95: number;
  calls: number;
  /** Every end but `ok`, a sign-up's too, by kind: a refusal by its budget. */
  errors: Record<string, number>;
}

/** A recording that cannot be replayed as it is. */
export class ReplayRefused extends Error {
  constructor(
    message: string,
    readonly paths: string[],
  ) {
    super(message);
    this.name = "ReplayRefused";
  }
}

/** The file a `{ blob }` names, beside `calls.json`. */
export type BlobReader = (name: string) => Promise<string>;

export interface Replayer {
  /** The recording as `copies` new people; refused up front (`ReplayRefused`)
   *  when it carries values nothing traces from another box. */
  play(calls: JourneyCalls, copies: number, blob?: BlobReader): Promise<JourneyReplay>;
}

const subtle = webcrypto.subtle;
const hex = (b: ArrayBuffer) => Buffer.from(new Uint8Array(b)).toString("hex");
/** Until the clock reads `at`: a timer may fire a millisecond early by `Date.now()`, so it is asked again. */
const sleepUntil = async (at: number) => {
  for (let ms = at - Date.now(); ms > 0; ms = at - Date.now()) await new Promise<void>((r) => setTimeout(r, ms));
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** A replayer over one target: apps' identities are read once for all its plays. */
export function createReplay(o: ReplayOptions): Replayer {
  const base = o.target.replace(/\/+$/, "");
  const timeout = o.timeoutMs ?? CALL_TIMEOUT_MS;
  const identities = new Map<string, Promise<string>>();

  const send = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<HttpResponse> =>
    o.http(`${base}${path}`, { ...init, timeout, headers: { ...(o.testToken ? { [TEST_HEADER]: o.testToken } : {}), ...init.headers } });

  /** The target's identity for `app`: its public view's page, or its own (read with `token`). */
  const identity = (app: string, isPublic: boolean, token: string): Promise<string> => {
    const key = `${isPublic ? "public" : "app"}:${app}`;
    let got = identities.get(key);
    if (!got) {
      got = (async () => {
        const bearer: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
        let doc: HttpResponse;
        if (isPublic) doc = await send(`/public/apps/${app}/document`);
        else {
          const name = encodeURIComponent(app);
          const view = await send(`/apps/${name}`, { headers: bearer });
          const version = (view.body as { version?: string } | undefined)?.version;
          if (!view.ok || !version) throw new Error(`${app}'s page is not served to a new person here (${view.status}): ${errorText(view.body)}`);
          const files = await send(`/apps/${name}/${version}/files`, { headers: bearer });
          const t = (files.body as { token?: string } | undefined)?.token;
          if (!files.ok || !t) throw new Error(`${app}@${version}'s files are not served to a new person here (${files.status}): ${errorText(files.body)}`);
          doc = await send(`/apps/${name}/${version}/files/dist/index.html?t=${encodeURIComponent(t)}`);
        }
        const meta = typeof doc.body === "string" ? TOKEN_META.exec(doc.body)?.[1] : undefined;
        if (!doc.ok || !meta) throw new Error(`no strut-app-token in ${app}'s ${isPublic ? "public " : ""}page (${doc.status})`);
        return unescapeHtml(meta);
      })();
      identities.set(key, got);
    }
    return got;
  };

  /** A new key, signed up: the person's id and token, or how it ended. */
  const signUp = async (): Promise<{ actor: string; token: string; ms: number } | Sorted> => {
    const got = await timed(async () => {
      const ch = await send("/visitors/challenge");
      const challenge = (ch.body as { challenge?: string } | undefined)?.challenge;
      if (!ch.ok || !challenge) return ch;
      const key = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
      const sig = hex(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(challenge)));
      return send("/visitors/session", { method: "POST", body: { challenge, method: "key", key: hex(await subtle.exportKey("raw", key.publicKey)), sig } });
    });
    if ("end" in got) return got;
    const body = got.res.body as { actor?: string; token?: string } | undefined;
    if (got.res.ok && body?.actor && body.token) return { actor: body.actor, token: body.token, ms: got.ms };
    return { ...sortHttp(got.res), ms: got.ms };
  };

  return {
    async play(rec, copies, blob) {
      const untraced = rec.calls.flatMap((c, i) => (c.untraced ?? []).map((p) => `calls.${i}.${p}`));
      const onTarget = rec.recordedOn !== undefined && rec.recordedOn !== "copy" && sameOrigin(rec.recordedOn, base);
      if (untraced.length && !onTarget) {
        throw new ReplayRefused(
          `${rec.app}/${rec.journey} was recorded on ${rec.recordedOn && rec.recordedOn !== "copy" ? rec.recordedOn : "a throwaway copy"} with values nothing traces (${untraced.join(", ")}): record it again on ${base}`,
          untraced,
        );
      }
      const blobs = new Map<string, Promise<string>>();
      const readBlob = (name: string) => {
        if (!blob) throw new Error(`the recording sends the file ${name}, and none was given`);
        let b = blobs.get(name);
        if (!b) blobs.set(name, (b = blob(name)));
        return b;
      };
      const personas = [...new Set(rec.calls.map((c) => c.as))];
      // The public pages first (no person needed), so no one's calls wait on them;
      // one that fails is that app's calls' error.
      await Promise.all([...new Set(rec.calls.filter((c) => c.public).map((c) => c.app))].map((app) => identity(app, true, "").catch(() => undefined)));
      const started = Date.now();
      const ramp = o.rampMs ?? 0;
      // Every copy at once, each waiting for its own place on the ramp.
      const played = await Promise.all(
        Array.from({ length: copies }, (_, copy) => playCopy(rec.calls, personas, copy, started + (copies > 1 ? (ramp * copy) / copies : 0), started, readBlob)),
      );
      const people = played.flat();
      const ok = people.flatMap((p) => p.calls.filter((c) => c.end === "ok").map((c) => c.ms)).sort((a, b) => a - b);
      const errors: Record<string, number> = {};
      const count = (r: { end: End; refused?: string }) => {
        if (r.end === "ok") return;
        const kind = r.end === "refused" ? r.refused ?? "refused" : r.end;
        errors[kind] = (errors[kind] ?? 0) + 1;
      };
      for (const p of people) {
        count(p.signUp);
        p.calls.forEach(count);
      }
      return {
        app: rec.app,
        journey: rec.journey,
        ...(rec.version ? { version: rec.version } : {}),
        copies,
        people,
        p50: percentile(ok, 50),
        p95: percentile(ok, 95),
        calls: people.reduce((n, p) => n + p.calls.length, 0),
        errors,
      };
    },
  };

  /** One copy: a new person per persona, then every call at its `t`. */
  async function playCopy(calls: JourneyCall[], personas: string[], copy: number, at: number, started: number, blob: BlobReader): Promise<PersonResult[]> {
    await sleepUntil(at);
    const t0 = Date.now();
    const tell = (as: string, type: string | undefined, sent: number, r: { ms?: number; end: End; refused?: string; error?: string }) =>
      o.onCall?.({ copy, as, ...(type ? { type } : {}), sent, ms: r.ms ?? 0, end: r.end, ...(r.refused ? { refused: r.refused } : {}), ...(r.error ? { error: r.error } : {}) });
    const signed = new Map(
      personas.map((as) => [as, signUp().then((got) => (tell(as, undefined, t0, "end" in got ? got : { ms: got.ms, end: "ok" }), got))] as const),
    );
    const visits = new Map(personas.map((as) => [as, randomBytes(24).toString("base64url")] as const));
    const fresh = new Map(personas.map((as) => [as, new Map<string, string>()] as const));
    // Each call waits for its moment and for the answers it carries, never for the calls before it.
    const answers: Array<Promise<unknown>> = [];
    const one = async (c: JourneyCall, i: number): Promise<{ r: CallResult; answer?: unknown }> => {
      const head = { i, type: c.type, t: c.t };
      const skipped = (error: string) => ({ r: { ...head, at: Date.now() - t0, ms: 0, end: "skipped" as const, error } });
      const who = await signed.get(c.as)!;
      if ("end" in who) return skipped("this person never signed up");
      await sleepUntil(t0 + c.t);
      const needs = [...new Set(fromsIn([c.config, c.input]))];
      const carried = await Promise.all(needs.map((j) => answers[j]));
      const missing = needs.find((_, k) => carried[k] === undefined);
      if (missing !== undefined) return skipped(`call ${missing} gave no answer to carry`);
      const values = { actor: who.actor, from: new Map(needs.map((j, k) => [j, carried[k]] as const)), blob };
      const args = { config: await resolve(c.config, values), ...(c.input !== undefined ? { input: await resolve(c.input, values) } : {}) };
      for (const path of c.untraced ?? []) freshen(args, path, fresh.get(c.as)!);
      const at = Date.now() - t0;
      let app: string;
      try {
        app = await identity(c.app, !!c.public, who.token);
      } catch (err) {
        return { r: { ...head, at, ms: 0, end: "step", error: err instanceof Error ? err.message : String(err) } };
      }
      const got = await timed(() =>
        send(c.public ? "/public/mcp" : "/mcp", {
          method: "POST",
          headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${who.token}`, ...(c.public ? { [VISIT_HEADER]: visits.get(c.as)! } : {}) },
          body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { type: c.type, app, ...args } } },
        }),
      );
      if ("end" in got) return { r: { ...head, at, ...tidy(got) } };
      const sorted = sortHttp(got.res);
      return { r: { ...head, at, ...tidy(sorted), ms: got.ms }, ...(sorted.end === "ok" ? { answer: sorted.answer ?? null } : {}) };
    };
    const results = calls.map((c, i) => one(c, i).then((x) => (tell(c.as, c.type, t0 + x.r.at, x.r), x)));
    // A call's answer, for the calls that carry it (undefined: none came).
    results.forEach((p, i) => (answers[i] = p.then((x) => x.answer)));
    const [done, signedUp] = await Promise.all([Promise.all(results), Promise.all(personas.map((as) => signed.get(as)!))]);
    const people = new Map(
      personas.map((as, k) => {
        const got = signedUp[k]!;
        const person: PersonResult = { copy, as, start: t0 - started, ...("end" in got ? { signUp: tidy(got) } : { actor: got.actor, signUp: { ms: got.ms, end: "ok" as const } }), calls: [] };
        return [as, person] as const;
      }),
    );
    for (const { r } of done) people.get(calls[r.i]!.as)!.calls.push(r);
    return [...people.values()];
  }
}

/** How a request ended, read off its answer. */
interface Sorted {
  end: End;
  ms?: number;
  refused?: string;
  status?: number;
  error?: string;
  answer?: unknown;
}

const tidy = ({ answer: _answer, ...r }: Sorted): Omit<CallResult, "i" | "type" | "t" | "at"> => ({ ms: 0, ...r });

/** The request, timed; a throw is a timeout or no answer at all. */
async function timed(go: () => Promise<HttpResponse>): Promise<{ res: HttpResponse; ms: number } | Sorted> {
  const t = performance.now();
  try {
    const res = await go();
    return { res, ms: Math.round(performance.now() - t) };
  } catch (err) {
    const ms = Math.round(performance.now() - t);
    const name = (err as { name?: string } | undefined)?.name;
    const error = err instanceof Error ? err.message : String(err);
    return { end: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable", ms, error };
  }
}

/** An answer sorted: a JSON-RPC answer by its result, anything else by its status. */
export function sortHttp(res: HttpResponse): Sorted {
  const msg = rpcAnswer(res.body);
  if (!msg) {
    const error = errorText(res.body);
    const kind = budgetOf(res.body);
    if (kind || res.status === 429) return { end: "refused", refused: kind ?? "refused", status: res.status, error };
    if (res.status >= 500) return { end: "5xx", status: res.status, error };
    return res.ok ? { end: "ok", status: res.status, answer: res.body } : { end: "step", status: res.status, error };
  }
  const text = msg.error ? String(msg.error.message ?? JSON.stringify(msg.error)) : msg.result?.content?.find((c) => c.type === "text")?.text ?? "";
  if (msg.error || msg.result?.isError) {
    const kind = budgetOf(msg.result?.structuredContent);
    return kind ? { end: "refused", refused: kind, status: res.status, error: text } : { end: "step", status: res.status, error: text };
  }
  let answer: unknown = msg.result?.structuredContent;
  if (answer === undefined) {
    try {
      answer = JSON.parse(text);
    } catch {
      answer = text;
    }
  }
  return { end: "ok", status: res.status, answer };
}

interface RpcAnswer {
  error?: { message?: string };
  result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
}

/** The JSON-RPC answer in a body: JSON, or an event stream's `data:`. */
function rpcAnswer(body: unknown): RpcAnswer | undefined {
  const isAnswer = (v: unknown): v is RpcAnswer => !!v && typeof v === "object" && ("result" in v || "error" in v) && (v as { jsonrpc?: unknown }).jsonrpc === "2.0";
  if (typeof body === "string") {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const v = JSON.parse(line.slice(5).trim());
        const m = Array.isArray(v) ? v.find(isAnswer) : v;
        if (isAnswer(m)) return m;
      } catch {
        /* not one */
      }
    }
    return undefined;
  }
  const m = Array.isArray(body) ? body.find(isAnswer) : body;
  return isAnswer(m) ? m : undefined;
}

function errorText(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 500);
  const e = (body as { error?: unknown } | undefined)?.error;
  return typeof e === "string" ? e : JSON.stringify(body ?? "").slice(0, 500);
}

const marker = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const keysAre = (v: Record<string, unknown>, ...keys: string[]) => {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => own.includes(k));
};
const isFrom = (v: Record<string, unknown>) => keysAre(v, "from", "path") && typeof v["from"] === "number" && typeof v["path"] === "string";

/** The earlier calls whose answers a value carries. */
function* fromsIn(v: unknown): Generator<number> {
  if (Array.isArray(v)) for (const x of v) yield* fromsIn(x);
  const m = marker(v);
  if (!m) return;
  if (isFrom(m)) yield m["from"] as number;
  else for (const x of Object.values(m)) yield* fromsIn(x);
}

/** A recorded value with its markers filled for this person. */
async function resolve(v: unknown, o: { actor: string; from: Map<number, unknown>; blob: BlobReader }): Promise<unknown> {
  if (Array.isArray(v)) return Promise.all(v.map((x) => resolve(x, o)));
  const m = marker(v);
  if (!m) return v;
  if (isFrom(m)) return valueAt(o.from.get(m["from"] as number), m["path"] as string);
  if (keysAre(m, "person") && m["person"] === "actor") return o.actor;
  if (keysAre(m, "blob") && typeof m["blob"] === "string") return o.blob(m["blob"]);
  return Object.fromEntries(await Promise.all(Object.entries(m).map(async ([k, x]) => [k, await resolve(x, o)] as const)));
}

/** The value at a dot path (`""`: the whole). */
function valueAt(v: unknown, path: string): unknown {
  if (!path) return v;
  return path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as Record<string, unknown>)[k] : undefined), v);
}

/** A page-made value at `path` (`config.<path>`), given this person's fresh one of the same shape. */
function freshen(args: Record<string, unknown>, path: string, mine: Map<string, string>): void {
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = valueAt(args, keys.join("."));
  if (!parent || typeof parent !== "object") return;
  const was = (parent as Record<string, unknown>)[last];
  if (typeof was !== "string") return;
  let now = mine.get(was);
  if (now === undefined) {
    now = UUID.test(was) ? randomUUID() : ISO_TIME.test(was) ? new Date().toISOString() : was;
    mine.set(was, now);
  }
  (parent as Record<string, unknown>)[last] = now;
}

/** Nearest-rank percentile of sorted ms; 0 for none. */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function unescapeHtml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
