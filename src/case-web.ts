/**
 * A case's web (specs/EVAL_SPEC.md §3): what a fresh sample's
 * `services.http` answers for the sites a case names, so the work can call
 * them while it builds, and its checks can run what it built on the case's
 * inputs, without the real site.
 *
 * A request to a site a fixture names is answered by the first fixture it
 * matches (its path, every query parameter the fixture's URL gives, its
 * method when the fixture gives one, each value its `json` gives at that key
 * of the request's JSON body), or 404, as a server with only those pages
 * would. A fixture's `headers` are what the request must carry: one
 * without them is answered 401. Every other site is the real web.
 */
import { z } from "zod";

import type { HttpCapability, HttpResponse } from "./capabilities.js";

export const webFixtureSchema = z
  .object({
    url: z.string().url().describe("Its address. A query parameter here must be on the request too; the request may carry more."),
    method: z.string().min(1).optional().describe("GET, POST, …; any method when absent."),
    headers: z.record(z.string(), z.string()).optional().describe("Headers the request must carry, each with this value; a request without them is answered 401."),
    json: z.record(z.string(), z.unknown()).optional().describe("Values the request's JSON body holds at these keys; it may hold more. An RPC's parameters."),
    status: z.number().int().min(100).max(599).optional().describe("Default 200."),
    body: z.unknown().optional().describe("The answer: JSON, or text."),
  })
  .strict();
export type WebFixture = z.infer<typeof webFixtureSchema>;

/** At most this many fixtures a case. */
export const WEB_FIXTURES_MAX = 200;

/** `real` with the fixtures' sites answered from them. */
export function fixtureWeb(fixtures: readonly WebFixture[], real: HttpCapability): HttpCapability {
  const sites = new Set(fixtures.map((f) => new URL(f.url).origin));
  return async (url, opts = {}) => {
    let at: URL;
    try {
      at = new URL(url);
    } catch {
      return real(url, opts);
    }
    for (const [k, v] of Object.entries(opts.query ?? {})) at.searchParams.append(k, String(v));
    if (!sites.has(at.origin)) return real(url, opts);
    const method = (opts.method ?? (opts.body !== undefined ? "POST" : "GET")).toUpperCase();
    const sent = jsonOf(opts.body);
    const hit = fixtures.find((f) => {
      const want = new URL(f.url);
      if (want.origin !== at.origin || trimmed(want.pathname) !== trimmed(at.pathname)) return false;
      if (f.method && f.method.toUpperCase() !== method) return false;
      for (const [k, v] of want.searchParams) if (!at.searchParams.getAll(k).includes(v)) return false;
      for (const [k, v] of Object.entries(f.json ?? {})) if (canonical(sent?.[k]) !== canonical(v)) return false;
      return true;
    });
    if (!hit) return answer(404, { error: `Not Found: ${method} ${at.pathname}` });
    const carried = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    for (const [k, v] of Object.entries(hit.headers ?? {})) if (carried[k.toLowerCase()] !== v) return answer(401, { error: "Unauthorized" });
    return answer(hit.status ?? 200, hit.body === undefined ? null : structuredClone(hit.body));
  };
}

const trimmed = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/** A request's body as JSON: an object as sent, or text that parses to one. */
function jsonOf(body: unknown): Record<string, unknown> | undefined {
  let v = body;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** JSON with its keys sorted, so two values compare as values. */
const canonical = (v: unknown): string | undefined =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

function answer(status: number, body: unknown): HttpResponse {
  return { status, ok: status >= 200 && status < 300, headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" }, body };
}
