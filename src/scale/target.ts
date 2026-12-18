/**
 * THE TARGET of a scale run (plans/scale-tests.md item 6): the box under
 * test, reached two ways.
 *
 * - OVER THE ADMIN'S OWN PEER LINK (`ctx.services.peers`): what an admin
 *   reads or does there — the test (`POST /tests`, `DELETE /tests/:id`),
 *   the pulse (`GET /health/pulse`), its apps' versions, files and claims.
 * - AT ITS OWN ADDRESS (the peer's `baseUrl`), as test people: the phones'
 *   pages and the replays. Never with the link's credential.
 *
 * Both leave from this strut's Node process, so the box sees one address,
 * the one `POST /tests` was made from and the test's pass holds to.
 */
import type { PeersCapability } from "../peers.js";
import type { PulseSample } from "../pulse.js";
import type { JourneyCalls } from "../journeys/calls.js";

/** The box under test. */
export interface Target {
  /** The peer link's id here. */
  peer: string;
  /** Its own address: the peer's base URL, no trailing slash. */
  base: string;
  /** A request over the link, answered as it is. */
  fetch(path: string, init?: { method?: string; body?: unknown }): Promise<Response>;
}

/** A request over the link that did not answer 2xx. */
export class TargetError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TargetError";
  }
}

/** The target a peer link names, as the run's principal reaches it. */
export async function reachTarget(peers: PeersCapability, peer: string): Promise<Target> {
  const found = (await peers.list()).find((p) => p.id === peer);
  if (!found) {
    const ids = (await peers.list()).map((p) => p.id);
    throw new Error(`no peer link "${peer}" here${ids.length ? ` (the links: ${ids.join(", ")})` : ""}: the box under test is reached through an admin's own link`);
  }
  return {
    peer,
    base: found.baseUrl.replace(/\/+$/, ""),
    fetch: (path, init = {}) =>
      peers.fetch(peer, path, {
        method: init.method ?? "GET",
        ...(init.body !== undefined ? { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } } : {}),
      }),
  };
}

async function readJson<T>(t: Target, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await t.fetch(path, init);
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const said = (body as { error?: unknown } | undefined)?.error;
    throw new TargetError(`${init?.method ?? "GET"} ${path} on ${t.peer}: ${res.status} ${typeof said === "string" ? said : text.slice(0, 300)}`, res.status);
  }
  return body as T;
}

/** A test on the target (src/tests.ts), and its token: told once. */
export interface StartedTest {
  id: string;
  token: string;
  until: string;
  address?: string;
}

/** `POST /tests { minutes }` over the link, with no address: the test
 *  takes the one this request came from, as every request of the run does. */
export function startTest(t: Target, minutes: number): Promise<StartedTest> {
  return readJson<StartedTest>(t, "/tests", { method: "POST", body: { minutes } });
}

/** How long a DELETE that answers 409 (the test's runs still ending) is tried again. */
export const DELETE_TRIES_MS = 60_000;

/** `DELETE /tests/:id` over the link: the test's people cleared. A 409 (a
 *  run of theirs still ending, cancelled by the first DELETE) is tried
 *  again each second up to `triesMs`; a 404 is a test already gone. */
export async function deleteTest(t: Target, id: string, triesMs = DELETE_TRIES_MS): Promise<{ cleared?: unknown; kept?: unknown; gone?: true }> {
  const until = Date.now() + triesMs;
  for (;;) {
    const res = await t.fetch(`/tests/${encodeURIComponent(id)}`, { method: "DELETE" });
    const body = (await res.json().catch(() => ({}))) as { error?: string; cleared?: unknown; kept?: unknown };
    if (res.ok) return { ...(body.cleared !== undefined ? { cleared: body.cleared } : {}), ...(body.kept !== undefined ? { kept: body.kept } : {}) };
    if (res.status === 404) return { gone: true };
    if (res.status !== 409 || Date.now() >= until) throw new TargetError(`DELETE /tests/${id} on ${t.peer}: ${res.status} ${body.error ?? ""}`.trim(), res.status);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The target's pulse samples after `since` (epoch ms, the target's clock). */
export async function readPulse(t: Target, since?: number): Promise<PulseSample[]> {
  const q = since === undefined ? "" : `?since=${since}`;
  return (await readJson<{ samples?: PulseSample[] }>(t, `/health/pulse${q}`)).samples ?? [];
}

/** The apps the target's public view lists, by name: the only apps a test
 *  person (a visitor) can open. Read from the view's record (`GET
 *  /public-view`), an admin's read: `/public/*` counts against the
 *  address's budget, which the run's own load spends. */
export async function publicApps(t: Target): Promise<Set<string>> {
  const view = await readJson<{ surface?: { apps?: Array<{ name?: string }> } }>(t, "/public-view");
  return new Set((view.surface?.apps ?? []).map((a) => a.name).filter((n): n is string => typeof n === "string"));
}

/** An app's live version on the target. */
export async function liveVersion(t: Target, app: string): Promise<string> {
  const v = await readJson<{ version?: string }>(t, `/apps/${encodeURIComponent(app)}`);
  if (!v.version) throw new Error(`${app} has no live version on ${t.peer}`);
  return v.version;
}

/** One file of an app's version on the target, as an admin reads it; null when there is none. */
export async function appFile(t: Target, app: string, version: string, path: string): Promise<Uint8Array | null> {
  const res = await t.fetch(`/apps/${encodeURIComponent(app)}/${encodeURIComponent(version)}/files/${path.split("/").map(encodeURIComponent).join("/")}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new TargetError(`${app}@${version}: ${path} on ${t.peer}: ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
  return new Uint8Array(await res.arrayBuffer());
}

/** A play's recording the target keeps: `calls.json` beside the newest
 *  play's walkthrough, and how to read a blob it names beside it. */
export interface TargetRecording {
  calls: JourneyCalls;
  /** Where it was read: the walkthrough's folder on the target. */
  dir: string;
  blob(name: string): Promise<string>;
}

/** The newest play of `journey` the target keeps as its claim's evidence
 *  (`GET /claims?kind=app`, plans/journey-claims.md): its `calls.json`,
 *  beside its walkthrough. Null when it was never played, its newest play
 *  is not of the live version (`stale`), or kept no calls. */
export async function newestRecording(t: Target, app: string, journey: string): Promise<TargetRecording | null> {
  const listing = await readJson<{ claims?: Array<{ status?: string; checks?: Array<{ name?: string }>; latest?: { locator?: { url?: string } } }> }>(
    t,
    `/claims?kind=app&name=${encodeURIComponent(app)}`,
  ).catch(() => ({ claims: [] }));
  const claim = (listing.claims ?? []).find((c) => c.checks?.[0]?.name === journey);
  const url = claim?.latest?.locator?.url;
  if (!claim || !url || (claim.status !== "supported" && claim.status !== "refuted")) return null;
  const dir = url.replace(/[?#].*$/, "").replace(/\/[^/]*$/, "");
  const res = await t.fetch(`${dir}/calls.json`);
  if (!res.ok) return null;
  const calls = (await res.json().catch(() => null)) as JourneyCalls | null;
  if (!calls || !Array.isArray(calls.calls)) return null;
  return {
    calls,
    dir,
    async blob(name) {
      const b = await t.fetch(`${dir}/${encodeURIComponent(name)}`);
      if (!b.ok) throw new Error(`the recording's file ${name} on ${t.peer}: ${b.status}`);
      return b.text();
    },
  };
}
