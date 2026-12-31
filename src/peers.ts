/**
 * Peers — the OTHER struts this one may call (plans/federation.md §2.2, §3).
 *
 * A strut knows nothing about other struts. (A host may tell it its OWN
 * workspace — `self`, `{ id?, label?, description?, repos? }`, no baseUrl or
 * token: nothing is ever dispatched to self — so an agent knows which repos
 * are here. It is kept under `S_self`, never a peer.) A peer
 * is a record `{ id, baseUrl, token, label?, description?, repos? }` someone
 * put here: a host
 * pushes it (`PUT /peers/:id`, the way hive pushes delegations and actor
 * secrets), or a person pastes it on a strut the host cannot reach — a
 * desktop strut behind NAT (`STRUT_PEERS`). The id is the caller's name for
 * the peer — hive uses the workspace slug, what a person types as `@slug`.
 *
 * The records live in a FOURTH encrypted `FileSecretStore` file,
 * `peers.json`, beside `secrets.json`, `mothership.json` and
 * `actor-secrets.json` — one entry per peer, `P_<hex(id)>` → the record as
 * JSON — never in `GET /secrets` or the builder's `list_secrets`.
 *
 * TWO KINDS OF LINK (plans/peer-person-links.md): the record's `token` is
 * the BOX's, for everyone here, and may be missing; beside it each PERSON
 * may hold their own token for the same peer id, one entry each in the same
 * file (`T_<hex(id)>_<hex(actor)>`), so a person is themselves on the peer.
 * When a run reaches a peer it uses its person's own token if they have one,
 * else the box's; with neither, the peer is not there for that person.
 *
 * What a step gets is `ctx.services.peers`, a capability that NAMES a peer
 * and makes a request with a token injected, bound per run to its principal
 * (`forPrincipal`, runner.ts `bindPrincipal`): no token is readable by
 * anything (`list` returns everything else). What a step can do through it
 * is bounded by the token's scope on the peer.
 *
 * The client below is what `strut/run-workflow` and the builder's
 * `peer`-taking tools share: launch a run on the peer (`POST …/run`, the
 * caller's principal forwarded as `x-strut-actor` — billed and secret-bound
 * on the peer, for that person), then wait on the peer's SSE tail. The tail
 * is READER-initiated — the caller needs to reach the peer and nothing
 * else, which is what lets a strut behind NAT call a cloud one — so a
 * dropped connection is reattached with `?skip=N`, N the events read so
 * far (`TailOpts.skip`, the join the web UI already makes), and every event
 * reaches the caller once. Nothing of a run's secrets or files crosses: a
 * run executes, reads secrets and keeps its artifacts where the workflow
 * lives.
 */

import { Agent, fetch as undiciFetch } from "undici";
import { personNamedBy } from "./auth.js";
import { coerceJsonArg, type RunEvent, type RunResult } from "./core.js";
import { UnreadableSecretError, type SecretStore } from "./secret-store.js";

/** The peers file, beside `secrets.json` under `dataDir`. */
export const PEERS_FILE = "peers.json";

export interface Peer {
  /** The caller's name for the peer: `[A-Za-z0-9][A-Za-z0-9._-]*`, ≤ 64. */
  id: string;
  /** The peer strut's base URL (`https://swarm.example:3355/lab`), no trailing slash. */
  baseUrl: string;
  /** The BOX's bearer, for everyone here — the peer's `STRUT_PEER_KEY`, or a
   *  person token there. Missing on a record only people hold tokens for. */
  token?: string;
  label?: string;
  /** What the peer's workspace is, in a sentence — so a model can tell
   *  which peer holds what before it guesses an id. */
  description?: string;
  /** The repositories the peer's workspace holds (URLs). */
  repos?: string[];
  /** A CA certificate (PEM) the peer's TLS certificate chains to, for a
   *  peer behind a proxy with its own CA (a home box's `tls internal`):
   *  for this peer's requests, the only CA trusted. */
  ca?: string;
  /** The name the peer's certificate is issued for, when it is not the
   *  URL's host (a home box's certificate names a fixed name, so it stays
   *  valid while its address changes): checked in place of the host. Only
   *  with `ca`. */
  servername?: string;
  /** A step put it on file (`ctx.services.peers.set`: a package that manages
   *  peers), not the host or the person: nobody's own link (`personOn`), and
   *  people's own tokens never go to it, since a package may point an id on
   *  file anywhere. Set by that door alone; a record that comes in says
   *  nothing of it. */
  byStep?: true;
}

/** A peer as listed: no token, only whether the box has one, and only
 *  whether it has a CA. */
export type PeerInfo = Omit<Peer, "token" | "ca" | "byStep"> & { token?: true; ca?: true };

/** A peer as one person reaches it: the record, `token` the one their
 *  requests carry — their own, else the box's. */
export type ReachedPeer = Peer & { token: string };

/** This strut's OWN workspace: what a host says it holds. No baseUrl or
 *  token — nothing is dispatched to self. */
export interface SelfInfo {
  id?: string;
  label?: string;
  description?: string;
  repos?: string[];
}

export interface PeerStore {
  /** The record, with the box's token — never a person's. */
  get(id: string): Promise<Peer | undefined>;
  /** Replaces the record and the box's token; the people's are kept.
   *  `by.step`: a step puts it (`Peer.byStep`). */
  set(peer: Peer, by?: { step?: boolean }): Promise<void>;
  /** The record and every person's token on it. True if the record existed. */
  delete(id: string): Promise<boolean>;
  /** Every record, sorted by id — never a token. */
  list(): Promise<PeerInfo[]>;
  /** A person's own token for a peer on file. False when no record is, or a
   *  step put it (`Peer.byStep`): the host puts its own first. */
  setPerson(id: string, actor: string, token: string): Promise<boolean>;
  /** True if they had one. */
  deletePerson(id: string, actor: string): Promise<boolean>;
  /** Whether the person has a token of their own for a peer on file: a
   *  request of theirs to it carries theirs, never the box's. */
  hasPerson(id: string, actor: string): Promise<boolean>;
  /** The peer as `principal` reaches it (their token, else the box's), or
   *  undefined: no record, or neither token. No principal: the box's. */
  reach(id: string, principal?: string): Promise<ReachedPeer | undefined>;
  /** The records `principal` reaches, sorted by id — never a token. */
  reachable(principal?: string): Promise<PeerInfo[]>;
  /** This strut's own record, kept apart from the peers (never in `list`). */
  getSelf(): Promise<SelfInfo | undefined>;
  setSelf(info: SelfInfo): Promise<void>;
  /** Returns true if it existed. */
  deleteSelf(): Promise<boolean>;
}

// ── the record ────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Why an id is not a peer id, or null when it is. */
export function peerIdProblem(id: unknown): string | null {
  if (typeof id !== "string" || !id) return "is empty";
  if (!ID_RE.test(id)) return `"${id}" is not a peer id (letters, digits, ". _ -" inside, a letter or digit first, at most 64)`;
  return null;
}

/** Why an actor id can't hold a person's token, or null when it can. */
export function personProblem(actor: unknown): string | null {
  if (typeof actor !== "string" || !actor) return "is empty";
  // eslint-disable-next-line no-control-regex
  if (actor.length > 256 || /[\u0000-\u001f\u007f]/.test(actor)) return "must be at most 256 characters, none of them control characters";
  return null;
}

/** An http(s) URL with trailing slashes removed; throws otherwise. */
export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !/^https?:\/\/\S+$/.test(raw.trim())) {
    throw new Error("baseUrl must be an http(s) URL");
  }
  return raw.trim().replace(/\/+$/, "");
}

/** Validate a record as it arrives (a PUT body, an env entry). */
export function checkPeer(raw: unknown): Peer {
  const p = (raw ?? {}) as Record<string, unknown>;
  const idProblem = peerIdProblem(p["id"]);
  if (idProblem) throw new Error(`peer id ${idProblem}`);
  const baseUrl = normalizeBaseUrl(p["baseUrl"]);
  // No token: a record only people hold their own tokens for.
  if (p["token"] !== undefined && (typeof p["token"] !== "string" || !p["token"])) throw new Error("token must be a non-empty string");
  if (p["label"] !== undefined && typeof p["label"] !== "string") throw new Error("label must be a string");
  if (p["description"] !== undefined && typeof p["description"] !== "string") throw new Error("description must be a string");
  const repos = p["repos"];
  if (repos !== undefined && !(Array.isArray(repos) && repos.every((r) => typeof r === "string"))) {
    throw new Error("repos must be an array of strings");
  }
  const ca = p["ca"];
  if (ca !== undefined && !(typeof ca === "string" && /-----BEGIN CERTIFICATE-----/.test(ca))) throw new Error("ca must be a PEM certificate");
  const servername = p["servername"];
  if (servername !== undefined && !(typeof servername === "string" && /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(servername))) {
    throw new Error("servername must be a host name");
  }
  if (servername && !ca) throw new Error("servername needs ca: it names the certificate that CA issued");
  return {
    id: p["id"] as string,
    baseUrl,
    ...(p["token"] ? { token: p["token"] as string } : {}),
    ...(p["label"] ? { label: p["label"] } : {}),
    ...(p["description"] ? { description: p["description"] } : {}),
    ...(repos?.length ? { repos: repos as string[] } : {}),
    ...(ca ? { ca: ca as string } : {}),
    ...(servername ? { servername: servername as string } : {}),
  };
}

/** Validate this strut's own record (a PUT body, the env, the option). */
export function checkSelf(raw: unknown): SelfInfo {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("self must be an object");
  const p = raw as Record<string, unknown>;
  if (p["id"] !== undefined) {
    const problem = peerIdProblem(p["id"]);
    if (problem) throw new Error(`self id ${problem}`);
  }
  if (p["label"] !== undefined && typeof p["label"] !== "string") throw new Error("label must be a string");
  if (p["description"] !== undefined && typeof p["description"] !== "string") throw new Error("description must be a string");
  const repos = p["repos"];
  if (repos !== undefined && !(Array.isArray(repos) && repos.every((r) => typeof r === "string"))) {
    throw new Error("repos must be an array of strings");
  }
  return {
    ...(p["id"] ? { id: p["id"] as string } : {}),
    ...(p["label"] ? { label: p["label"] as string } : {}),
    ...(p["description"] ? { description: p["description"] as string } : {}),
    ...((repos as string[] | undefined)?.length ? { repos: repos as string[] } : {}),
  };
}

/** `STRUT_SELF`: a JSON object, this strut's own record. */
export function parseSelfEnv(raw: string | undefined): SelfInfo | undefined {
  if (!raw || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`STRUT_SELF is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return checkSelf(parsed);
  } catch (err) {
    throw new Error(`STRUT_SELF ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A record as anything may see it: everything but the token. */
export function peerInfo({ token, ca, byStep: _byStep, ...info }: Peer): PeerInfo {
  return { ...info, ...(token ? { token: true } : {}), ...(ca ? { ca: true } : {}) };
}

/** `STRUT_PEERS`: a JSON array of records, for a strut nobody pushes to. */
export function parsePeersEnv(raw: string | undefined): Peer[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`STRUT_PEERS is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) throw new Error("STRUT_PEERS must be a JSON array of { id, baseUrl, token?, label?, description?, repos? }");
  return parsed.map((entry, i) => {
    try {
      return checkPeer(entry);
    } catch (err) {
      throw new Error(`STRUT_PEERS[${i}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

const PREFIX = "P_";
/** A person's own token: `T_<hex(id)>_<hex(actor)>`. Hex has no `_`, so a
 *  peer's prefix never takes in another peer's entries. */
const PERSON_PREFIX = "T_";
/** Not a peer key: peer keys start `P_`, so `list()` never sees it. */
const SELF_KEY = "S_self";
const hex = (s: string): string => Buffer.from(s, "utf8").toString("hex");
const keyFor = (id: string): string => `${PREFIX}${hex(id)}`;
const idOf = (key: string): string => Buffer.from(key.slice(PREFIX.length), "hex").toString("utf8");
const peopleOf = (id: string): string => `${PERSON_PREFIX}${hex(id)}_`;
const personKey = (id: string, actor: string): string => `${peopleOf(id)}${hex(actor)}`;

/** A peer store over any `SecretStore` (one encrypted file, or memory). */
export function peerStore(secrets: SecretStore): PeerStore {
  /** A record stored under another `STRUT_SECRET_KEY` counts as not there:
   *  its token is lost either way, and one such record must not fail the
   *  list of all, which a host reads before it puts the record again. */
  const read = async (id: string): Promise<Peer | undefined> => {
    const raw = await secrets.get(keyFor(id)).catch((err) => {
      if (!(err instanceof UnreadableSecretError)) throw err;
      console.warn(`[strut] peer "${id}" was stored with another STRUT_SECRET_KEY; put it again`);
      return undefined;
    });
    if (!raw) return undefined;
    const v = JSON.parse(raw) as Omit<Peer, "id">;
    return { id, ...v };
  };
  const names = async (): Promise<string[]> => (await secrets.list()).map((s) => s.name);
  /** The records `keep` keeps, sorted by id — never a token. */
  const records = async (keep: (p: Peer, names: Set<string>) => boolean): Promise<PeerInfo[]> => {
    const all = new Set(await names());
    const peers = await Promise.all([...all].filter((n) => n.startsWith(PREFIX)).map((n) => read(idOf(n))));
    return peers
      .filter((p): p is Peer => p !== undefined && keep(p, all))
      .map(peerInfo)
      .sort((a, b) => a.id.localeCompare(b.id));
  };
  return {
    get: read,
    async set(peer, by) {
      const { id, ...rest } = checkPeer(peer);
      await secrets.set(keyFor(id), JSON.stringify({ ...rest, ...(by?.step ? { byStep: true } : {}) }));
    },
    async delete(id) {
      if (peerIdProblem(id)) return false;
      // A token one box minted never reaches another: an id put again for a
      // different box must not carry the old people's tokens there.
      const people = (await names()).filter((n) => n.startsWith(peopleOf(id)));
      for (const n of people) await secrets.delete(n);
      return secrets.delete(keyFor(id));
    },
    async setPerson(id, actor, token) {
      if (peerIdProblem(id) || personProblem(actor) || typeof token !== "string" || !token) return false;
      const peer = await read(id);
      if (!peer || peer.byStep) return false;
      await secrets.set(personKey(id, actor), token);
      return true;
    },
    async deletePerson(id, actor) {
      if (peerIdProblem(id) || personProblem(actor)) return false;
      return secrets.delete(personKey(id, actor));
    },
    async hasPerson(id, actor) {
      if (peerIdProblem(id) || personProblem(actor)) return false;
      const peer = await read(id);
      return !!peer && !peer.byStep && !!(await secrets.get(personKey(id, actor)));
    },
    async reach(id, principal) {
      if (peerIdProblem(id)) return undefined;
      const peer = await read(id);
      if (!peer) return undefined;
      const own = principal && !peer.byStep && !personProblem(principal) ? await secrets.get(personKey(id, principal)) : undefined;
      const token = own ?? peer.token;
      return token ? { ...peer, token } : undefined;
    },
    reachable: (principal) => records((p, all) => !!p.token || (!!principal && !p.byStep && all.has(personKey(p.id, principal)))),
    async getSelf() {
      const raw = await secrets.get(SELF_KEY);
      return raw ? (JSON.parse(raw) as SelfInfo) : undefined;
    },
    async setSelf(info) {
      await secrets.set(SELF_KEY, JSON.stringify(checkSelf(info)));
    },
    async deleteSelf() {
      return secrets.delete(SELF_KEY);
    },
    list: () => records(() => true),
  };
}

// ── the capability ────────────────────────────────────────────────────────

export interface PeerFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
}

export type PeerFetch = (url: string, init?: PeerFetchInit) => Promise<Response>;

/** Input to `ctx.services.peers.mintAppToken`: mint a person token for one
 *  or more named non-admin apps, or for every app that is not an admin's. */
export interface MintAppTokenInput {
  /** The person or peer identity the token stands for (≤ 120 chars, no newlines). */
  actor: string;
  /** Non-empty list of non-admin app names, or `true`: every one, as
   *  `POST /peers/tokens { apps: true }`. On a package step, every app named
   *  must belong to the calling package, and `true` is for its publisher's
   *  own account alone (src/packages/fence.ts). */
  apps: true | readonly string[];
  /** Lifetime in days (default `PERSON_TOKEN_DAYS`, at most 365). */
  days?: number;
}

/** What `ctx.services.peers.mintAppToken` returns. */
export interface MintedAppToken {
  token: string;
  actor: string;
  exp: number;
  apps: true | string[];
}

export interface PeersCapabilityOpts {
  /** Mint a person token for the named non-admin apps, or for all of them. */
  mintAppToken?: (input: MintAppTokenInput) => Promise<MintedAppToken>;
  /** This box's configured public base URL (`STRUT_PUBLIC_URL` or last
   *  external request base), without a trailing slash. */
  publicUrl?: () => string | undefined;
}

/** `ctx.services.peers`: name a peer, make a request; the token stays inside. */
export interface PeersCapability {
  /** The peers this view reaches: bound to a person, the box's and their own. */
  list(): Promise<PeerInfo[]>;
  /** This strut's own workspace, when the host said what it is. */
  self(): Promise<SelfInfo | undefined>;
  /** `path` is relative to the peer's base URL (`/workflows/x/run`). Throws
   *  `peer_unknown:` for an id this view does not reach. The response is the
   *  peer's, unread — a stream for the SSE tail, JSON for the rest. */
  fetch(id: string, path: string, init?: PeerFetchInit): Promise<Response>;
  /** Who this view's requests are on the peer, when its token there is a
   *  PERSON's (a server someone linked). Undefined on a strut's own key. */
  personOn?(id: string): Promise<string | undefined>;
  /** The view a run gets (runner.ts `bindPrincipal`): the person's own token
   *  for a peer if they have one, else the box's. Re-binding replaces the
   *  person. Unbound, a view is the box's alone. */
  forPrincipal?(principal: string): PeersCapability;
  /** Mint a person token for the named non-admin apps, or for all of them.
   *  On a package step, gated to `requires.peers: true` or an admin's call
   *  from one of the package's own apps, and restricted to that package's
   *  own non-admin apps; all of the box's (`apps: true`) only with
   *  `requires.peers: true`, for the package's publisher (`acme` of
   *  `acme/link`). */
  mintAppToken?(input: MintAppTokenInput): Promise<MintedAppToken>;
  /** Write or update a box peer record in `peers.json`. On a package step,
   *  gated to `requires.peers: true` or an admin's call from one of the
   *  package's own apps. */
  set?(peer: Peer): Promise<PeerInfo>;
  /** Remove a box peer record (and its per-person tokens) from `peers.json`.
   *  Same gate as `set`. Returns true if the record existed. */
  delete?(id: string): Promise<boolean>;
  /** This box's configured public base URL (`STRUT_PUBLIC_URL`, or the last
   *  external request's base URL), without a trailing slash. */
  publicUrl?(): string | undefined;
}

/** One agent per CA and name: the CA the only one trusted, the name (when
 *  given) the one the certificate must be issued for. */
const agents = new Map<string, Agent>();
function agentFor(ca: string, servername?: string): Agent {
  const key = `${servername ?? ""}\0${ca}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new Agent({ connect: { ca, ...(servername ? { servername } : {}) } });
    agents.set(key, agent);
  }
  return agent;
}

export function peersCapability(
  store: PeerStore,
  fetchImpl: PeerFetch = (u, i) => fetch(u, i),
  opts: PeersCapabilityOpts = {},
): PeersCapability {
  const view = (principal?: string): PeersCapability => ({
    // Which token a request carries is nobody's business here.
    list: async () => (await store.reachable(principal)).map(({ token: _box, ...info }) => info),
    self: () => store.getSelf(),
    async fetch(id, path, init) {
      const peer = await store.reach(id, principal);
      if (!peer) {
        const ids = (await store.reachable(principal)).map((p) => p.id);
        throw new Error(
          `peer_unknown: no peer "${id}" — ${ids.length ? `the peers on file: ${ids.join(", ")}` : "no peers are on file"}`,
        );
      }
      const request = { ...init, headers: { ...(init?.headers ?? {}), authorization: `Bearer ${peer.token}` } };
      // A peer with a CA of its own goes through undici's fetch with an agent
      // that trusts it: Node's global fetch takes no CA per request.
      if (peer.ca) return (await undiciFetch(`${peer.baseUrl}${path}`, { ...request, dispatcher: agentFor(peer.ca, peer.servername) })) as unknown as Response;
      return fetchImpl(`${peer.baseUrl}${path}`, request);
    },
    async personOn(id) {
      const peer = await store.reach(id, principal);
      return peer && !peer.byStep ? personNamedBy(peer.token) : undefined;
    },
    forPrincipal: (p) => view(p),
    ...(opts.mintAppToken ? { mintAppToken: opts.mintAppToken } : {}),
    async set(peer) {
      const checked = checkPeer(peer);
      await store.set(checked, { step: true });
      return peerInfo(checked);
    },
    async delete(id) {
      const problem = peerIdProblem(id);
      if (problem) throw new Error(`peer id ${problem}`);
      return store.delete(id);
    },
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
  });
  return view();
}

// ── the client: launch, tail, cancel ──────────────────────────────────────

export interface PeerRunHandle {
  peer: string;
  workflow: string;
  runId: string;
}

export interface PeerLaunch {
  peer: string;
  workflow: string;
  version?: string;
  input?: unknown;
  params?: Record<string, unknown>;
  /** The job on the PEER to launch under — the caller names it; never the
   *  caller's own job (no shared directory across struts, §2.2). */
  job?: string;
  /** Forwarded as `x-strut-actor`: who the peer bills and binds secrets to. */
  actor?: string;
  /** Ask the peer to deliver the run's callbacks, and its jobs', to the
   *  person's ROOM there (`callback` / `jobCallback` `{ room: true }`,
   *  plans/chained-orchestrators.md §3). A URL of this strut's would mean
   *  nothing there; a room is the peer's own. */
  room?: boolean;
}

/** What a peer's run came back as — the step's output shape. */
export interface PeerRunResult extends PeerRunHandle {
  status: RunResult["status"] | "running";
  output?: unknown;
  error?: { message: string };
  durationMs?: number;
}

const runPath = (h: { workflow: string; runId: string }): string =>
  `/workflows/${encodeURIComponent(h.workflow)}/runs/${encodeURIComponent(h.runId)}`;

export async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as { error?: unknown };
    if (typeof j.error === "string") return j.error;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 500);
}

/** `POST {peer}/workflows/:name[/:version]/run` → the handle. A refusal
 *  (4xx/5xx) throws with the peer's message, so `job_busy:` reads the same
 *  here as there. */
export async function launchOnPeer(peers: PeersCapability, launch: PeerLaunch): Promise<PeerRunHandle> {
  const path =
    `/workflows/${encodeURIComponent(launch.workflow)}` +
    (launch.version ? `/${encodeURIComponent(launch.version)}` : "") +
    "/run";
  const res = await peers.fetch(launch.peer, path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(launch.actor ? { "x-strut-actor": launch.actor } : {}),
    },
    body: JSON.stringify({
      // A model calling strut/run-workflow as a tool may hand the input as a
      // JSON string; the peer's input schema would refuse it.
      input: coerceJsonArg(launch.input) ?? {},
      ...(launch.params ? { params: coerceJsonArg(launch.params) } : {}),
      ...(launch.job ? { job: launch.job } : {}),
      ...(launch.room ? { callback: { room: true }, jobCallback: { room: true } } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`peer "${launch.peer}" refused POST ${path} (${res.status}): ${await errorText(res)}`);
  }
  const body = (await res.json()) as { runId?: unknown };
  if (typeof body.runId !== "string" || !body.runId) {
    throw new Error(`peer "${launch.peer}" answered POST ${path} without a runId`);
  }
  return { peer: launch.peer, workflow: launch.workflow, runId: body.runId };
}

/** `POST …/cancel` on the peer. Best effort: false when it could not be
 *  delivered (the run may already be over, or the peer unreachable). */
export async function cancelOnPeer(peers: PeersCapability, h: PeerRunHandle): Promise<boolean> {
  try {
    const res = await peers.fetch(h.peer, `${runPath(h)}/cancel`, { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

export interface TailPeerOpts {
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  /** Consecutive failed attempts to (re)open the stream before giving up.
   *  Backoff doubles from 1 s to 30 s between them. */
  maxAttempts?: number;
  /** For tests: the sleeper between attempts. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const TERMINAL = new Set<string>(["success", "error", "cancelled"]);

/** The stream's `done` frame as the peer sends it: a `RunResult` once the
 *  run has a summary, else its live state — `stale`, `running`, … */
interface DoneFrame {
  runId: string;
  status: string;
  output?: unknown;
  error?: { message: string };
}

/**
 * Follow a peer's run to its end over `GET …/stream`, reattaching after a
 * dropped connection with `?skip=<events read>`, and resolve with the
 * `done` frame's `RunResult`. Aborting `signal` rejects with an AbortError.
 *
 * A `done` that is not terminal is not an answer: `stale` means the peer's
 * run has no live process (cut off by a crash and not resumed) — retried
 * with the same backoff, since a peer mid-boot resumes its runs after it
 * starts serving, then `peer_run_stale:`; any other live state is the
 * summary not yet written behind the terminal event — reattached at once.
 */
export async function tailPeerRun(peers: PeersCapability, h: PeerRunHandle, opts: TailPeerOpts = {}): Promise<RunResult> {
  const { signal, onEvent } = opts;
  const maxAttempts = opts.maxAttempts ?? 20;
  const sleep = opts.sleep ?? defaultSleep;
  let seen = 0;
  let failures = 0; // consecutive failed opens — reset by one that succeeds
  let staleChecks = 0; // `done { status: "stale" }` answers — never reset: each is a successful open
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError();
  };
  for (;;) {
    throwIfAborted();
    let res: Response;
    try {
      res = await peers.fetch(h.peer, `${runPath(h)}/stream?skip=${seen}`, {
        headers: { accept: "text/event-stream" },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      throwIfAborted();
      // `peer_unknown:` is not a connection fault.
      if (err instanceof Error && err.message.startsWith("peer_unknown:")) throw err;
      failures += 1;
      if (failures >= maxAttempts) {
        throw new Error(
          `peer_unreachable: could not reach peer "${h.peer}" for run ${h.runId} after ${failures} attempts: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await sleep(backoffMs(failures));
      continue;
    }
    if (!res.ok) {
      // A refusal, not a drop: an unknown run, a revoked token. A 5xx is
      // a peer (or its proxy) mid-restart — retried like a drop.
      if (res.status < 500) {
        throw new Error(`peer "${h.peer}" refused GET ${runPath(h)}/stream (${res.status}): ${await errorText(res)}`);
      }
      await res.body?.cancel().catch(() => undefined);
      failures += 1;
      if (failures >= maxAttempts) throw new Error(`peer_unreachable: peer "${h.peer}" answered ${res.status} to the tail of run ${h.runId}, ${failures} times`);
      await sleep(backoffMs(failures));
      continue;
    }
    failures = 0;
    let result: DoneFrame | null;
    try {
      result = await readSse(res, (event) => {
        seen += 1;
        onEvent?.(event);
      });
    } catch (err) {
      throwIfAborted();
      // Dropped mid-stream: reattach from what was read.
      await sleep(backoffMs(1));
      continue;
    }
    if (result && TERMINAL.has(result.status)) return result as RunResult;
    throwIfAborted();
    if (result?.status === "stale") {
      staleChecks += 1;
      if (staleChecks >= maxAttempts) {
        throw new Error(
          `peer_run_stale: run ${h.runId} on peer "${h.peer}" has no live process there and was not resumed (${staleChecks} checks) — resume it on the peer, or launch again`,
        );
      }
      await sleep(backoffMs(staleChecks));
      continue;
    }
    // Closed cleanly without `done` (a proxy's idle timeout), or a `done`
    // whose summary was not written yet: reattach.
    await sleep(backoffMs(1));
  }
}

/** Launch on the peer and wait for the result — what the step and the
 *  chat tool return. */
export async function runOnPeer(peers: PeersCapability, launch: PeerLaunch, opts: TailPeerOpts = {}): Promise<PeerRunResult> {
  const startedAt = Date.now();
  const handle = await launchOnPeer(peers, launch);
  const result = await tailPeerRun(peers, handle, opts);
  return {
    ...handle,
    status: result.status,
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.error ? { error: { message: result.error.message } } : {}),
    durationMs: Date.now() - startedAt,
  };
}

function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
}

function abortError(): Error {
  const e = new Error("the tail was aborted");
  e.name = "AbortError";
  return e;
}

/** Read one SSE response: every unnamed `data:` frame is an event; the
 *  `done` frame is the result. Null when the stream ended without one. */
async function readSse(res: Response, onEvent: (event: RunEvent) => void): Promise<DoneFrame | null> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("the tail has no body");
  const decoder = new TextDecoder();
  let buffer = "";
  let eventType = "message";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith("event:")) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const data = JSON.parse(line.slice(5).trim()) as unknown;
        if (eventType === "done") {
          await reader.cancel().catch(() => undefined);
          return data as DoneFrame;
        }
        onEvent(data as RunEvent);
        eventType = "message";
      }
    }
  }
}

// ── reads the builder's `peer`-taking tools make ──────────────────────────

/** `GET {peer}/workflows?q=` in the shape of the builder's list_workflows. */
export async function listPeerWorkflows(peers: PeersCapability, peer: string, query = "", limit = 100) {
  const res = await peers.fetch(peer, `/workflows${query ? `?q=${encodeURIComponent(query)}` : ""}`);
  if (!res.ok) throw new Error(`peer "${peer}" refused GET /workflows (${res.status}): ${await errorText(res)}`);
  const all = (await res.json()) as Array<{
    name: string;
    activeVersion?: string;
    description?: string;
    category?: string;
    publisher?: string;
  }>;
  const workflows = all.slice(0, limit).map((w) => ({
    name: w.name,
    activeVersion: w.activeVersion,
    ...(w.description ? { description: w.description } : {}),
    ...(w.category ? { category: w.category } : {}),
    ...(w.publisher ? { publisher: w.publisher } : {}),
  }));
  const total = all.length;
  return {
    peer,
    workflows,
    total,
    ...(total > workflows.length
      ? { hint: `Showing ${workflows.length} of ${total} workflows on peer "${peer}" — pass query (keywords) or raise limit.` }
      : {}),
  };
}

/** `GET {peer}/workflows/:name` + `/:version` in the shape of get_workflow. */
export async function readPeerWorkflow(peers: PeersCapability, peer: string, name: string, version?: string) {
  const metaRes = await peers.fetch(peer, `/workflows/${encodeURIComponent(name)}`);
  if (metaRes.status === 404) return { peer, error: `Workflow "${name}" not found on peer "${peer}"` };
  if (!metaRes.ok) throw new Error(`peer "${peer}" refused GET /workflows/${name} (${metaRes.status}): ${await errorText(metaRes)}`);
  const meta = (await metaRes.json()) as {
    active: string;
    versions: Record<string, { description?: string }>;
    publisher?: string;
  };
  const versions = Object.keys(meta.versions);
  const resolved = version ?? meta.active;
  const srcRes = await peers.fetch(peer, `/workflows/${encodeURIComponent(name)}/${encodeURIComponent(resolved)}`);
  if (!srcRes.ok) {
    return { peer, error: `Version "${resolved}" not found for "${name}" on peer "${peer}". Available: ${versions.join(", ")}` };
  }
  return {
    peer,
    name,
    version: resolved,
    activeVersion: meta.active,
    versions,
    description: meta.versions[meta.active]?.description,
    ...(meta.publisher ? { publisher: meta.publisher } : {}),
    yaml: await srcRes.text(),
  };
}
