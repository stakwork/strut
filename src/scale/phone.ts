/**
 * A tile's PHONE (plans/scale-tests.md item 6): the journey played on the
 * target in this strut's browser at 390×844, again and again, each play as
 * new test people.
 *
 * - Each persona the journey names is a fresh P-256 key signed up on the
 *   target carrying the test's token (as src/scale/replay.ts does), so it
 *   is one of the test's people: a visitor, never a member.
 * - The page is strut's UI hosting the app as the target's public view
 *   serves it (`&public=1`), every request it makes answered by the TARGET
 *   at its own address (`targetFetch`), with the test's token and as that
 *   visitor — never over the peer link, which carries the admin's
 *   credential. The visitor's session is in the page's storage before its
 *   scripts run (`visitorSessionScript`), so the host knows who signed in.
 * - `expect` holds: a phone that cannot see what it expects is an error
 *   under load. `check` and `judge` are passed over (the journeys' claims
 *   already say whether the app works).
 * - With a `CallRecorder`, the play is the journey's recording on the
 *   target (`recordedOn` its origin): what its copies replay.
 */
import { webcrypto } from "node:crypto";
import type { HttpCapability } from "../capabilities.js";
import type { BrowserService, StrutFetch } from "../browser/service.js";
import { journeyDriver, type DriverOptions } from "../journeys/driver.js";
import { personaName, VIEWPORTS, type Journey, type Persona } from "../journeys/journey.js";
import { hostFakesScript } from "../journeys/fakes.js";
import type { CallRecorder } from "../journeys/calls.js";
import { playJourney, type JourneyDriver, type JourneyFailure } from "../journeys/play.js";
import { TEST_HEADER, sortHttp, type CallEnded, type End } from "./replay.js";

/** A phone's screen: the size its journey plays at. */
export const PHONE = VIEWPORTS.phone;
/** A tile's frames: half the phone's size, which a tile of the 8×3 grid shows. */
export const TILE_FRAME = { width: PHONE.width / 2, height: PHONE.height / 2 };
/** How long a phone's page waits for what a step names, under load. */
export const PHONE_WAIT_MS = 20_000;

/** A test person signed up on the target. */
export interface Visitor {
  actor: string;
  token: string;
  exp: number;
}

/** What a phone plays its journey in: strut's browser (`phoneBrowser`), or a test's stand-in. */
export interface PhoneBrowser {
  /** A journey driver over hosted pages (src/journeys/driver.ts). */
  driver(o: Omit<DriverOptions, "browser">): JourneyDriver & { close(): Promise<void>; keys(): string[] };
  /** Hold `key` as a scale page (its own cap, no budget). */
  hold(key: string): void;
  /** The page under `key`'s paints, as JPEG: at full phone size while
   *  `focused` (`resize` switches), else at a tile's. */
  cast(key: string, onFrame: (jpeg: Buffer) => void, focused: boolean): Promise<PhoneCast>;
  /** Let the page under `key` go. */
  release(key: string): Promise<void>;
}

export interface PhoneCast {
  close(): Promise<void>;
  resize(focused: boolean): Promise<void>;
}

/** The persona names a journey switches to, as written (`worker@2` too). */
export function personasUsed(j: Journey): string[] {
  return [...new Set([j.as, ...j.steps.filter((s) => s.verb === "as").map((s) => String(s.arg))])];
}

/** A fresh P-256 key signed up on the target with the test's token: the
 *  real sign-up (`GET /visitors/challenge`, signed, `POST /visitors/session`). */
export async function signUpVisitor(http: HttpCapability, base: string, testToken: string): Promise<Visitor> {
  const head = { [TEST_HEADER]: testToken };
  const ch = await http(`${base}/visitors/challenge`, { headers: head, timeout: 30_000 });
  const challenge = (ch.body as { challenge?: string } | undefined)?.challenge;
  if (!ch.ok || !challenge) throw new Error(`the target gave no sign-in challenge (${ch.status})`);
  const subtle = webcrypto.subtle;
  const key = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const hex = (b: ArrayBuffer) => Buffer.from(new Uint8Array(b)).toString("hex");
  const sig = hex(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(challenge)));
  const res = await http(`${base}/visitors/session`, {
    method: "POST",
    headers: head,
    body: { challenge, method: "key", key: hex(await subtle.exportKey("raw", key.publicKey)), sig },
    timeout: 30_000,
  });
  const got = res.body as { actor?: string; token?: string; exp?: number; error?: string } | undefined;
  if (!res.ok || !got?.actor || !got.token) throw new Error(`the target refused the sign-up (${res.status}): ${got?.error ?? ""}`.trim());
  return { actor: got.actor, token: got.token, exp: got.exp ?? Date.now() + 86_400_000 };
}

/** The base path a target is served under (`/lab`), or "". */
function basePath(base: string): string {
  return new URL(base).pathname.replace(/\/+$/, "");
}

/**
 * The fetch a phone's page is answered by: each request the page makes to
 * strut's UI (`STRUT_ORIGIN`) sent to the target's own address, carrying
 * the test's token and, unless the page sent a credential of its own, the
 * visitor's session for the persona the page is (`people`, by actor).
 */
export function targetFetch(o: { base: string; testToken: string; people: ReadonlyMap<string, Visitor>; fetch?: typeof fetch }): StrutFetch {
  const origin = new URL(o.base).origin;
  const prefix = basePath(o.base);
  const send = o.fetch ?? fetch;
  return async (req, actor) => {
    const url = new URL(req.url);
    const path = prefix && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) ? url.pathname : `${prefix}${url.pathname}`;
    const headers = new Headers(req.headers);
    headers.set(TEST_HEADER, o.testToken);
    const who = actor ? o.people.get(actor) : undefined;
    if (who && !headers.has("authorization") && !headers.has("x-strut-visitor")) headers.set("authorization", `Bearer ${who.token}`);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    return send(`${origin}${path}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}), redirect: "manual" });
  };
}

/** The page's storage holding the visitor's session before strut's UI
 *  loads (web/src/visitor-signin.ts keeps it under the seller's base), and
 *  the first-visit card about a browser key already dismissed
 *  (web/src/link-safety.ts): it would sit over the app, where a journey's
 *  steps look, and a person taps it away once. */
export function visitorSessionScript(v: Visitor, base: string): string {
  const keys = [...new Set(["strut.visitorSession:", `strut.visitorSession:${basePath(base)}`])];
  const value = JSON.stringify(v);
  const dismissed = ["browser", "invite"].map((mode) => `strut.linkSafetyDismissed:${v.actor}:${mode}`);
  return `try { for (const k of ${JSON.stringify(keys)}) localStorage.setItem(k, ${JSON.stringify(value)}); for (const k of ${JSON.stringify(dismissed)}) localStorage.setItem(k, "1"); } catch (e) {}`;
}

/** Each `step_run` the page makes told as it ends (`onCall`), timed and
 *  sorted as a replay's are. */
export function observed(fetch: StrutFetch, onCall: (c: Omit<CallEnded, "copy">) => void, asOf: (actor: string | undefined) => string): StrutFetch {
  return async (req, actor) => {
    const path = new URL(req.url).pathname;
    if (req.method !== "POST" || !/\/(?:public\/)?mcp\/?$/.test(path)) return fetch(req, actor);
    const text = await req.clone().text().catch(() => "");
    const type = /"name"\s*:\s*"step_run"/.test(text) ? (/"type"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "step_run") : undefined;
    if (!type) return fetch(req, actor);
    const sent = Date.now();
    const t = performance.now();
    let end: End = "unreachable";
    let refused: string | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(req, actor);
      const read = await res.clone().text();
      let body: unknown = read;
      try {
        body = JSON.parse(read);
      } catch {
        /* an event stream */
      }
      const sorted = sortHttp({ ok: res.ok, status: res.status, headers: {}, body });
      end = sorted.end;
      refused = sorted.refused;
      error = sorted.error;
      return res;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      onCall({ as: asOf(actor), type, sent, ms: Math.round(performance.now() - t), end, ...(refused ? { refused } : {}), ...(error ? { error } : {}) });
    }
  };
}

export interface PhonePlay {
  pass: boolean;
  failed?: JourneyFailure;
  /** The test people it signed up. */
  people: string[];
  ms: number;
}

export interface PhoneOptions {
  browser: PhoneBrowser;
  http: HttpCapability;
  /** The tile's session prefix: one page per persona under it. */
  key: string;
  base: string;
  testToken: string;
  journey: Journey;
  /** The journey's fake camera's photos, as files. */
  photos: string[];
  /** Each frame the tile's page paints. */
  onFrame(jpeg: Buffer): void;
  /** The tile is focused on a wall page (live.ts): its frames at full size. */
  focus?: { focused(): boolean; onFocus(fn: (focused: boolean) => void): () => void };
  /** Each `step_run` the page makes, as it ends. */
  onCall?(c: Omit<CallEnded, "copy">): void;
  /** Told each person as they sign up. */
  onPerson?(actor: string): void;
  /** Make this play the recording. */
  recorder?: CallRecorder;
  waitMs?: number;
}

/** One play of the journey on the target, as new test people. Never throws
 *  for the app's sake: a step that does not hold is `failed`. */
export async function playPhone(o: PhoneOptions): Promise<PhonePlay> {
  const started = Date.now();
  const names = personasUsed(o.journey);
  const bases = [...new Set(names.map(personaName))];
  const signedUp = await Promise.all(bases.map(() => signUpVisitor(o.http, o.base, o.testToken)));
  for (const v of signedUp) o.onPerson?.(v.actor);
  const byName = new Map(bases.map((b, i) => [b, signedUp[i]!] as const));
  const byActor = new Map(signedUp.map((v) => [v.actor, v] as const));
  const asOf = new Map(bases.map((b, i) => [signedUp[i]!.actor, b] as const));
  let fetch = targetFetch({ base: o.base, testToken: o.testToken, people: byActor });
  if (o.onCall) fetch = observed(fetch, o.onCall, (a) => (a && asOf.get(a)) || "");
  const keys = names.map((n) => `${o.key}/${n}`);
  const casts: PhoneCast[] = [];
  const unwatch = o.focus?.onFocus((on) => void Promise.all(casts.map((c) => c.resize(on).catch(() => undefined))));
  for (const k of keys) o.browser.hold(k);
  const fakes = hostFakesScript(o.journey.fakes);
  const driver = o.browser.driver({
    key: o.key,
    strut: fetch,
    viewport: PHONE,
    init: (actor) => `${fakes}\n${byActor.get(actor) ? visitorSessionScript(byActor.get(actor)!, o.base) : ""}`,
    photos: o.photos,
    timeoutMs: o.waitMs ?? PHONE_WAIT_MS,
    visitor: true,
    ...(o.recorder ? { calls: o.recorder } : {}),
    onOpen: async (k) => {
      casts.push(await o.browser.cast(k, o.onFrame, !!o.focus?.focused()).catch(() => ({ close: async () => {}, resize: async () => {} })));
    },
  });
  try {
    const played = await playJourney(o.journey, {
      driver,
      mode: "free",
      check: async () => undefined,
      skip: new Set(["check", "judge"]),
      persona: (name): Persona | undefined => {
        const v = byName.get(name);
        return v ? { actor: v.actor, invited: false } : undefined;
      },
      frame: async () => {},
    });
    return { pass: played.pass, ...(played.failed ? { failed: played.failed } : {}), people: signedUp.map((v) => v.actor), ms: Date.now() - started };
  } finally {
    unwatch?.();
    await Promise.all(casts.map((c) => c.close().catch(() => undefined)));
    await driver.close().catch(() => undefined);
    await Promise.all(keys.map((k) => o.browser.release(k).catch(() => undefined)));
  }
}

/** A tile's frames' JPEG quality: small, many at once. */
const TILE_QUALITY = 60;
/** A focused tile's: one at a time, read closely. */
const FOCUS_QUALITY = 80;

/** A phone in strut's own browser: hosted pages held as scale pages. */
export function phoneBrowser(b: BrowserService): PhoneBrowser {
  return {
    driver: (o) => journeyDriver({ ...o, browser: b }),
    hold: (k) => b.holdScalePage(k),
    cast: async (k, f, focused) => {
      const size = (on: boolean) => [on ? PHONE : TILE_FRAME, on ? FOCUS_QUALITY : TILE_QUALITY] as const;
      const c = await b.screencast(k, f, ...size(focused));
      return { close: () => c.close(), resize: (on) => c.resize(...size(on)) };
    },
    release: (k) => b.dispose(k),
  };
}
