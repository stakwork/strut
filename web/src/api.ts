import type { ConnectionRequest } from "@strut/kit/wallet";
import { fileScopeOf, isPeerPath, type AccessedNode, type RunApp, type TokenUsage, type WorkersView } from "@strut/kit/folds";
import { hostSignIn } from "./host-signin";
import { takeTicket } from "./ticket";
import { vouchedEmbedOrigin } from "./embed";
import { claimAnswerOf, type ClaimAnswer } from "./visitor-pay";
import { setVisitorSession, signInWithKey, visitorSession } from "./visitor-signin";

// Mount-path-agnostic API base. Derived at runtime from the app's own
// script URL so the UI works whether strut is served at the root (`/`) or
// under any sub-path (`/lab`, `/foo/bar`, …) — no build-time base needed.
// In a production build the bundle loads from `<mount>/assets/...`, so the
// prefix is everything before `/assets/`. In dev (vite) there is no
// `/assets/` segment, so the base is empty and the dev proxy handles it.
function deriveBase(): string {
  try {
    const path = new URL(import.meta.url).pathname;
    const m = path.match(/^(.*)\/assets\//);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

const BASE = deriveBase();
/** The API's base path ("" at the root, "/lab" under a host's mount) — for
 *  a caller that builds its own request, such as the app host's MCP client. */
export const API_BASE = BASE;

// Which strings are served-file paths, and which listing each reads from:
// with the viewer's other pure helpers.
export { isArtifactPath, fileScopeOf } from "@strut/kit/folds";

/** Browser URL for an artifact path. Mount-path aware (works under `/lab`).
 *  An `<a href>` / `<img src>` cannot set a header, so the read token for
 *  the run's (or job's) files rides as `?t=` — not the key: a page an agent
 *  wrote can read its own URL. `useArtifactUrl` fetches the token. When the
 *  server minted none (a strut with no secret to sign one, behind a host's
 *  gate that takes the key as `?key=`) the key rides as it used to, and the
 *  server serves such a page with no script. A PEER's file (`isPeerPath`)
 *  gets the bare path: no token minted here opens the read-through, the
 *  listing's is the peer's, and the key never rides there — the viewer
 *  shows such a file from its bytes (`useFileBlob`). */
export function artifactUrl(path: string, token = "", bust?: string | number): string {
  if (isPeerPath(path)) return `${BASE}${path}`;
  const key = token ? "" : getApiKey();
  const params: string[] = [];
  if (token) params.push(`t=${encodeURIComponent(token)}`);
  else if (key) params.push(`key=${encodeURIComponent(key)}`);
  if (bust !== undefined && bust !== "") params.push(`_r=${encodeURIComponent(String(bust))}`);
  return params.length ? `${BASE}${path}?${params.join("&")}` : `${BASE}${path}`;
}

/** A scope's listing: the files under it, as the listing route spells them
 *  (paths within the scope), and the read token for them. */
export interface FileScope { files: string[]; token: string }

// One listing per scope, fetched once (`GET /artifacts/:runId`, `GET
// /jobs/:id/files`) and kept for the page's life; dropped when the key
// changes, since the token is derived from it. The viewer reads the files
// (a directory, where a link leads), every link reads the token.
const fileScopes = new Map<string, Promise<FileScope>>();

/** The listing of the scope a served-file path (or the scope itself)
 *  belongs to. Rejects for a path that is not a served file, and when the
 *  listing cannot be read — on an open server the bare URL still works, on
 *  a gated one the 401 opens Settings. Pass `{ fresh: true }` to bypass the
 *  in-memory and HTTP caches (e.g. when the viewer reloads). */
export function fileScope(path: string, opts?: { fresh?: boolean }): Promise<FileScope> {
  const scope = fileScopeOf(path);
  if (!scope) return Promise.reject(new Error(`not a served file: ${path}`));
  let p = opts?.fresh ? undefined : fileScopes.get(scope);
  if (!p) {
    p = apiFetch(scope, opts?.fresh ? { cache: "no-store" } : undefined).then(async (res) => {
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const body = (await res.json()) as { files?: unknown; token?: unknown };
      return {
        files: Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : [],
        token: typeof body.token === "string" ? body.token : "",
      };
    });
    p.catch(() => { if (fileScopes.get(scope) === p) fileScopes.delete(scope); });
    fileScopes.set(scope, p);
  }
  return p;
}

/** The read token for the files `path` belongs to; "" when the server
 *  minted none, the listing could not be read, or the path is not a served
 *  file. */
export function fileToken(path: string): Promise<string> {
  return fileScope(path).then((s) => s.token, () => "");
}

/** The text of an artifact, for the inline viewer (markdown / text files).
 *  `init` as `fetch` takes it: a recording's manifest is read again with
 *  `cache: "no-store"`, since it is rewritten after each frame. */
export async function fetchArtifactText(path: string, init?: RequestInit): Promise<string> {
  const res = await apiFetch(path, init);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

/** An artifact's bytes, read with the UI's own credential — for a peer's
 *  file (`isPeerPath`), which no `?t=` link opens. `type`, when given, is
 *  the type they are kept as: a PDF a frame renders must be one. */
export async function fetchArtifactBlob(path: string, type?: string, init?: RequestInit): Promise<Blob> {
  const res = await apiFetch(path, init);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const blob = await res.blob();
  return type ? new Blob([blob], { type }) : blob;
}

/** Save an artifact as a file named after it. This server's own file is a
 *  LINK the browser follows (`artifactUrl`, the scope's read token on it):
 *  the browser writes it to disk as it arrives and shows how far it is,
 *  whatever its size. A PEER's file opens no such link (`isPeerPath`): its
 *  bytes are read with the UI's credential, so all of it is held in memory
 *  before the browser is handed it. */
export async function downloadArtifact(path: string): Promise<void> {
  const peer = isPeerPath(path);
  const url = peer ? URL.createObjectURL(await fetchArtifactBlob(path)) : artifactUrl(path, await fileToken(path));
  const a = document.createElement("a");
  a.href = url;
  try { a.download = decodeURIComponent(path.split("/").pop() || "file"); } catch { a.download = "file"; }
  a.click();
  if (peer) setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ── API key ────────────────────────────────────────────────────────────────
// When the server sets STRUT_API_KEY, every route needs `Authorization:
// Bearer`. A host that spawns strut (desktop app) hands the per-launch key to
// the UI as `?key=` on first load; we stash it in sessionStorage and strip
// it from the URL. A user can also paste one in Settings (localStorage),
// for a server deployment. sessionStorage (this launch) wins. Beside the key
// the host may name the person the UI is shown to (`&actor=`): sent with the
// key as `x-strut-actor`, which strut honors from a request that carries it.
const KEY_STORAGE = "strut/apiKey";
const ACTOR_STORAGE = "strut/actor";

function captureKeyFromUrl(): void {
  try {
    const url = new URL(location.href);
    const key = url.searchParams.get("key");
    if (!key) return;
    sessionStorage.setItem(KEY_STORAGE, key);
    const actor = url.searchParams.get("actor")?.trim();
    if (actor) sessionStorage.setItem(ACTOR_STORAGE, actor);
    else sessionStorage.removeItem(ACTOR_STORAGE);
    url.searchParams.delete("key");
    url.searchParams.delete("actor");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  } catch {
    // no storage / no history API — the key just isn't remembered
  }
}
captureKeyFromUrl();

export function getApiKey(): string {
  try {
    return sessionStorage.getItem(KEY_STORAGE) || localStorage.getItem(KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

/** Save a user-entered key (Settings). Empty clears it. */
export function setApiKey(key: string): void {
  refused = false;
  fileScopes.clear();
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key);
    else {
      localStorage.removeItem(KEY_STORAGE);
      sessionStorage.removeItem(KEY_STORAGE);
    }
  } catch {}
}

/** Where the active key came from, for the Settings hint. */
export function apiKeySource(): "url" | "settings" | null {
  try {
    if (sessionStorage.getItem(KEY_STORAGE)) return "url";
    if (localStorage.getItem(KEY_STORAGE)) return "settings";
  } catch {}
  return null;
}

// ── Session ────────────────────────────────────────────────────────────────
// The other way in, for a strut facing the internet with no host in front:
// `signIn` posts the key ONCE to `POST /auth/session` and gets back an
// HttpOnly cookie the page cannot read — the browser sends it by itself
// from then on, and nothing here holds the key. What is kept is a marker of
// the session (who, until when) so the UI knows it is signed in: the
// credential is the cookie, and a 401 while the marker is set means it ran
// out. Every request carries `x-strut-ui: 1`, the header the server's
// CSRF rule wants beside the cookie on anything but a read (auth.ts).
const SESSION_STORAGE = "strut/session";

export interface SessionInfo {
  actor?: string;
  /** When the session ends (ms since the epoch). */
  exp: number;
  /** What a host's ticket signed the person in as (plans/member-rights.md):
   *  an admin gets the shell, a member their apps — a visitor
   *  (plans/app-repos.md §5) neither: it uses the public apps alone. None
   *  for the key login. */
  role?: "admin" | "member" | "visitor";
}

/** The marker kept for a session the server answered with. */
function markerOf(s: SessionInfo): SessionInfo {
  return { ...(s.actor ? { actor: s.actor } : {}), exp: s.exp, ...(s.role === "admin" || s.role === "member" ? { role: s.role } : {}) };
}

/** The session this browser signed into, if it has not run out. */
export function getSession(): SessionInfo | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE);
    if (!raw) return null;
    const s = JSON.parse(raw) as SessionInfo;
    if (typeof s?.exp !== "number" || s.exp <= Date.now()) {
      localStorage.removeItem(SESSION_STORAGE);
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

function setSession(s: SessionInfo | null): void {
  try {
    if (s) localStorage.setItem(SESSION_STORAGE, JSON.stringify(s));
    else localStorage.removeItem(SESSION_STORAGE);
  } catch {}
}

/** Trade the key for a session: the cookie is set by the response, any key
 *  this browser kept is forgotten, and the marker is stored. Rejects with
 *  the server's message on a wrong key. */
export async function signIn(key: string, actor?: string): Promise<SessionInfo> {
  const res = await fetch(`${BASE}/auth/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-strut-ui": "1" },
    body: JSON.stringify({ key, ...(actor ? { actor } : {}) }),
  });
  const body = (await res.json().catch(() => null)) as (SessionInfo & { error?: string }) | null;
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  setApiKey("");
  setSignedInByHost(false);
  setSession(markerOf(body!));
  return getSession()!;
}

/** End the session: the cookie is cleared by the response. */
export async function signOut(): Promise<void> {
  await fetch(`${BASE}/auth/session`, { method: "DELETE", headers: { "x-strut-ui": "1" } }).catch(() => {});
  setSession(null);
  setSignedInByHost(false);
  refused = false;
  fileScopes.clear();
}

function authHeaders(): Record<string, string> {
  const key = getSession() ? "" : getApiKey();
  return { "x-strut-ui": "1", ...(key ? { Authorization: `Bearer ${key}`, ...hostActor() } : {}) };
}

/** The person the host named beside the key it handed over, as the header strut reads. */
function hostActor(): Record<string, string> {
  try {
    const actor = sessionStorage.getItem(KEY_STORAGE) ? sessionStorage.getItem(ACTOR_STORAGE) : null;
    return actor ? { "x-strut-actor": actor } : {};
  } catch {
    return {};
  }
}

/** The headers every UI request carries — the UI marker (the server's CSRF
 *  rule beside the session cookie) and the key, when this browser holds one
 *  rather than a session. For a request made outside `apiFetch`: the app
 *  host's MCP client (./app-host). */
export function apiHeaders(): Record<string, string> {
  return authHeaders();
}

// The server refused the key (or the lack of one). The app is told once per
// key — every poll would say it again — and opens Settings → Connection.
let refused = false;
/** No session answered for this page when it loaded, and it came with no ticket. */
let openedSignedOut = false;
let onRefused: (() => void) | null = null;
export function onUnauthorized(fn: (() => void) | null): void {
  onRefused = fn;
}

/** `fetch` against the API base with the key attached — or, signed in,
 *  nothing but the UI header: the session cookie rides by itself. Every
 *  call goes through here so a gated deployment works without per-call
 *  plumbing. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  for (const [k, v] of Object.entries(authHeaders())) if (!headers.has(k)) headers.set(k, v);
  return noteRefusal(await fetch(`${BASE}${path}`, { ...init, headers }));
}

/** A 401 tells the page, once, that its credential was refused. */
function noteRefusal(res: Response): Response {
  if (res.status === 401 && !refused) {
    refused = true;
    setSession(null); // a session the server refused has run out
    // The shell, opened with no session (or a key that no longer works): the
    // host signs the person in and sends them back (./host-signin). Not a
    // page whose session ran out while it was open, which may hold unsaved
    // work, nor one that just came back with a ticket: asking would loop.
    const away = openedSignedOut && onRefused ? hostSignIn() : null;
    if (away) {
      location.replace(away);
      return res;
    }
    // A person a host signed in has no key to paste: their host signs them in again.
    if (signedInByHost()) onHostSignInEnded?.();
    else onRefused?.();
  }
  return res;
}

/** `fetch` for a request to this server made outside `apiFetch`, under
 *  `apiHeaders` — the app host's MCP client (./app-host), whose calls are
 *  an app's own: a 401 there tells the page as `apiFetch`'s does. An app
 *  left open past its session's end makes no other request. */
export async function watchedFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  return noteRefusal(await fetch(url, init));
}

export async function fetchJSON<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await apiFetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new Error(`${path}: ${msg}`);
  }
  return res.json() as Promise<T>;
}

/** `GET /people`: these actors' names (plans/people-and-hosts.md §1), each
 *  actor asked with `name` when one is kept; null when the server would not
 *  answer (a member's session: names are an admin's read). At most 200. */
export async function getPeople(actors: string[]): Promise<Record<string, { name?: string }> | null> {
  const q = new URLSearchParams();
  for (const a of actors) q.append("actor", a);
  const res = await apiFetch(`/people?${q}`);
  if (!res.ok) return null;
  return ((await res.json()) as { people: Record<string, { name?: string }> }).people;
}

// ── Sign-in ticket ─────────────────────────────────────────────────────────
// A host that frames the UI for ONE person (stadeum) loads it as
// `?ticket=<a ticket it minted with the key>` (./ticket). The ticket is
// taken off the address bar as this module loads and traded at `POST
// /auth/session { ticket }` — the first request the page makes; main.tsx
// renders nothing until it is answered. It wins over whatever this browser
// held: a key and an earlier session are dropped either way, so a refused
// ticket never carries on as someone else. The tab is then the host's
// (`signedInByHost`): when its session ends, the page says to reload from
// the host, never asks for a key.
const HOST_SIGN_IN = "strut/hostSignIn";

/** What the ticket on the URL came to: none was there, its session is set,
 *  or the server refused it (expired, already used, not this strut's). */
export type TicketSignIn = "none" | "signed-in" | "refused";

/** Was this tab signed in by a host's ticket? */
function signedInByHost(): boolean {
  try {
    return sessionStorage.getItem(HOST_SIGN_IN) === "1";
  } catch {
    return false;
  }
}

function setSignedInByHost(on: boolean): void {
  try {
    if (on) sessionStorage.setItem(HOST_SIGN_IN, "1");
    else sessionStorage.removeItem(HOST_SIGN_IN);
  } catch {}
}

let onHostSignInEnded: (() => void) | null = null;
/** Told when a host-signed session is refused later (it ran out). */
export function onHostSignInEnd(fn: (() => void) | null): void {
  onHostSignInEnded = fn;
}

async function tradeTicket(ticket: string): Promise<TicketSignIn> {
  const embedOrigin = vouchedEmbedOrigin();
  setApiKey("");
  setSignedInByHost(true);
  try {
    const res = await fetch(`${BASE}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-strut-ui": "1" },
      // The host origin the server saw beside this ticket (./embed): the
      // session keeps it as the host that frames this page, for a reload.
      body: JSON.stringify({ ticket, ...(embedOrigin ? { embed_origin: embedOrigin } : {}) }),
    });
    const body = (await res.json().catch(() => null)) as (SessionInfo & { token?: string }) | null;
    // A VISITOR's ticket (plans/app-repos.md §5.3, `ticket`): its own
    // cookie, and the token this page keeps for a frame that drops it.
    if (res.ok && body?.role === "visitor" && body.actor && body.token) {
      setSignedInByHost(false);
      setVisitorSession({ actor: body.actor, token: body.token, exp: body.exp });
      return "signed-in";
    }
    if (res.ok && typeof body?.exp === "number") {
      setSession(markerOf(body));
      return "signed-in";
    }
  } catch {}
  setSession(null);
  await fetch(`${BASE}/auth/session`, { method: "DELETE", headers: { "x-strut-ui": "1" } }).catch(() => {});
  return "refused";
}

function takeTicketFromUrl(): string | null {
  try {
    const taken = takeTicket(location.href);
    if (taken) history.replaceState(history.state, "", taken.url);
    return taken?.ticket ?? null;
  } catch {
    return null;
  }
}

const hostTicket = takeTicketFromUrl();

// A NO-PEEL invite's short link (src/payments/invites.ts) lands on a public
// app with `invite_code=<its short code>`. This browser keeps the code for
// that app and signs in automatically with its own P-256 key
// (`POST /visitors/session { method: "key", inviteCode }`). The link is the
// person's key: every browser signs in as the invite's one person (the
// invited name, task type grants, balance, withdrawals), and signs in again
// from the stored code whenever its 30-day session ends. The code stays in
// the address bar, so the page a person bookmarks or copies is their key too;
// while it is there, every load signs in by it.
const INVITE_CODE_KEY = "strut.inviteCode:";
async function signInByInvite(): Promise<TicketSignIn> {
  let app: string | null = null;
  try {
    const params = new URLSearchParams(location.search);
    app = params.get("app");
    if (!app || params.get("public") !== "1") return "none";
    const inUrl = params.get("invite_code");
    if (inUrl) localStorage.setItem(INVITE_CODE_KEY + app, inUrl);
    const code = inUrl ?? localStorage.getItem(INVITE_CODE_KEY + app);
    if (!code || (!inUrl && visitorSession())) return "none";
    await signInWithKey(undefined, code);
    return "signed-in";
  } catch {
    try {
      if (app) localStorage.removeItem(INVITE_CODE_KEY + app);
    } catch {}
    return "none";
  }
}

/** The host's sign-in (or a no-Peel invite's browser-key sign-in), started as this module loads. */
export const ticketSignIn: Promise<TicketSignIn> = hostTicket !== null ? tradeTicket(hostTicket) : signInByInvite();

/** A served box's page that is not `?shell=1` (./page `pickPage`): its app
 *  as a visitor's whatever the session, so there is none to ask about. */
function servedVisit(): boolean {
  try {
    return !!document.querySelector('meta[name="strut-serve"]') && new URLSearchParams(location.search).get("shell") !== "1";
  } catch {
    return false;
  }
}

/**
 * The session this page runs under, asked of the server once the ticket
 * (if any) is traded: `GET /auth/session` — the cookie is HttpOnly, so the
 * server is the one that knows whether it is a member's (./page
 * `pickPage`). Null for a browser that holds the key (the operator's), or
 * with no session; the marker follows the answer. Peel's web view holds its
 * link's token instead: a member's page.
 */
export const pageSession: Promise<SessionInfo | null> = ticketSignIn.then(async (signedIn) => {
  const session = await askSession(signedIn);
  openedSignedOut = !session && signedIn === "none";
  return session;
});

/** Who this page's viewer is, as far as the page knows: their session, the
 *  person Peel's token is for, or the one a host named beside the key. */
export async function pageActor(): Promise<string | undefined> {
  const session = getSession() ?? (await pageSession);
  if (session) return session.actor;
  try {
    return sessionStorage.getItem(ACTOR_STORAGE) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `pageSession`, once the ticket is settled. Exported for tests. */
export async function askSession(signedIn: TicketSignIn): Promise<SessionInfo | null> {
  if (signedIn === "refused" || servedVisit()) return null;
  // Peel opens this page with its link's token in the key's place: the
  // server says whose it is. The token stays the credential, so no marker.
  const linked = !getSession() && getApiKey().startsWith("strut-person.");
  if (!linked && !getSession() && getApiKey()) return null;
  try {
    const res = await fetch(`${BASE}/auth/session`, { headers: authHeaders() });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as SessionInfo | null;
    // A visitor's session is the public apps' (./visitor-signin), never this page's.
    if (typeof body?.exp !== "number" || body.role === "visitor") return null;
    if (linked) return markerOf(body);
    setSession(markerOf(body));
    return getSession();
  } catch {
    return null;
  }
}

// ── Speech-to-text (src/audio) ─────────────────────────────────────────────

export interface SttModelStatus {
  id: string;
  bytes: number;
  language: string;
  /** How often partials change (ms). */
  chunkMs: number;
  /** Accepts a hotwords list. */
  hotwords: boolean;
  cased: boolean;
  description: string;
  installed: boolean;
  /** Which entry the server's env/default resolution picks. */
  default: "model" | "partialModel" | null;
}

export interface SttModelsResponse {
  /** Whether the sherpa addon loads on the server. */
  available: boolean;
  modelDir: string;
  models: SttModelStatus[];
}

export const listSttModels = () => fetchJSON<SttModelsResponse>("/audio/models");

export type SttDownloadProgress =
  | { phase: "download"; received: number; total: number }
  | { phase: "extract" }
  | { phase: "done" };

/** Download + verify + extract a catalog model on the server; SSE progress. */
export async function downloadSttModel(
  id: string,
  onProgress: (p: SttDownloadProgress) => void,
): Promise<void> {
  const res = await apiFetch(`/audio/models/${encodeURIComponent(id)}/download`, { method: "POST" });
  if (!res.ok || !res.body) throw new Error(`download ${id}: ${res.status} ${res.statusText}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let event = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        const data = JSON.parse(line.slice(5));
        if (event === "error") throw new Error(data.error ?? "download failed");
        onProgress(data as SttDownloadProgress);
      }
    }
  }
}

/** WebSocket URL for `/audio/stream` on the same origin + mount path. A
 *  browser WebSocket can't set headers, so the key rides as `?key=` —
 *  signed in, the session cookie rides on the upgrade instead. */
export function sttStreamUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${proto}//${location.host}${BASE}/audio/stream`);
  const key = getSession() ? "" : getApiKey();
  if (key) url.searchParams.set("key", key);
  return url.toString();
}

// ── Workflows ──────────────────────────────────────────────────────────────

export interface WorkflowEntry {
  name: string;
  activeVersion: string;
  versions: string[];
  description?: string;
  /** Sidebar grouping label, if set. */
  category?: string;
  /** The service that published it, if any (`ai`: the builder's authoring). */
  publisher?: string;
  /** Where the active version came from, when recorded: `seed` is strut's or
   *  the host's own. */
  activeSource?: string;
  /** The LLM model ID that built the active version, or `"unknown"` for
   *  retroactively backfilled workflows. */
  builderModel?: string;
  /** The thinking/reasoning effort used to build the active version. */
  builderReasoning?: string;
  /** LLM spend (USD) for building the active version. */
  builderCostUsd?: number;
  /** Detailed LLM token usage for building the active version. */
  builderUsage?: TokenUsage;
  /** The owning actor and per-run LLM spend cap, if set
   *  (plans/mothership-cost-control.md). */
  owner?: string;
  maxRunCostUsd?: number;
  /** The cap its package ships: the cap when `maxRunCostUsd` is unset. */
  packageMaxRunCostUsd?: number;
  /** Disabled: refuses every run until re-enabled. */
  disabled?: boolean;
  /** The workflow's schedules, if any — the sidebar's clock badge. */
  automations?: Automation[];
  /** Start time (epoch ms) of the most recent run, if any. */
  lastRunAt?: number;
}

export interface WorkflowMeta {
  active: string;
  versions: Record<string, {
    createdAt: string;
    description?: string;
    source?: string;
    actor?: string;
    /** The job and the run that made it. */
    job?: string;
    runId?: string;
    /** The LLM model ID that built it, or `"unknown"` when backfilled. */
    builderModel?: string;
    /** The thinking/reasoning effort used to build it. */
    builderReasoning?: string;
    /** LLM spend (USD) for building it. */
    builderCostUsd?: number;
    /** Detailed LLM token usage for building it. */
    builderUsage?: TokenUsage;
    /** The package this version came from — or, on a fork, derives from. */
    upstream?: Upstream;
  }>;
}

/** Where an installed version came from (plans/marketplace.md §3). */
export interface Upstream {
  package: string;
  version: string;
  digest: string;
  source: { ref: string };
  secrets: string[];
}

export const listWorkflows = () => fetchJSON<WorkflowEntry[]>("/workflows");

/** `/workflows/<name>`, the name ENCODED: a slashed name (`acme/linear/sync`)
 *  travels as one segment, `acme%2Flinear%2Fsync` (plans/marketplace.md). */
const workflowPath = (name: string) => `/workflows/${encodeURIComponent(name)}`;

export const getWorkflowMeta = (name: string) =>
  fetchJSON<WorkflowMeta>(workflowPath(name));

export const getWorkflowCode = async (name: string, version: string) => {
  const res = await apiFetch(`${workflowPath(name)}/${version}`);
  return res.text();
};

export interface PromoteSpec {
  from: string;
  to: string;
  label?: string;
}

/** One field of a workflow's declared `input:` block, as written. */
export interface InputFieldDef {
  type: "string" | "number" | "boolean" | "json";
  /** Required unless it has a `default` or says `required: false`. */
  required?: boolean;
  default?: unknown;
  description?: string;
  /** Allowed string values (only valid when `type` is `"string"`). */
  enum?: string[];
}

export interface FlowDef {
  name: string;
  steps: { id: string; type: string; config: Record<string, any>; options?: any }[];
  /** The declared `input:` block. Absent = any object is accepted. */
  input?: Record<string, InputFieldDef>;
  /** Tunable default knobs (prompts, thresholds, …), overridable per run. */
  params?: Record<string, unknown>;
  /** Declared "promote a run output → a target param default" mappings. */
  promotes?: PromoteSpec[];
  /** Open to other workspaces: `true`, or `"person"` (a person's credential only). */
  peer?: true | "person";
  /** The workflow's own `retain:` as text (`1h`, `runs:20`), and the fleet
   *  default (`STRUT_RETENTION`, or its first name `STRUT_RUN_RETENTION`;
   *  `fleetRetentionEnv` says which) that applies when it sets none. */
  retain?: string;
  fleetRetention?: string;
  fleetRetentionEnv?: string;
}

/** Parsed flow of a workflow — the active version, or a pinned historical
 *  one when `version` is given (the version picker's data source). */
export const getWorkflowFlow = (name: string, version?: string) =>
  fetchJSON<FlowDef>(
    `${workflowPath(name)}/flow${version ? `?version=${encodeURIComponent(version)}` : ""}`,
  );

/** A workflow and its subflows as one downloadable bundle (`GET …/export`). */
export const exportWorkflowBundle = (name: string) =>
  fetchJSON<{ root: string; workflows: { name: string }[]; missing?: string[] }>(`${workflowPath(name)}/export`);

export interface ImportResult {
  name: string;
  status: "created" | "versioned" | "unchanged" | "skipped" | "error";
  version?: string;
  error?: string;
}

/** Import a bundle; `mode` says what happens to a name already here. */
export const importWorkflowBundle = (bundle: unknown, mode: "skip" | "version") =>
  fetchJSON<{ results: ImportResult[] }>(`/workflows/import`, {
    method: "POST",
    body: JSON.stringify({ bundle, mode }),
  });

export interface CreateWorkflowResponse {
  ok: true;
  /** Final workflow name (may differ from `requested` if auto-suffixed). */
  workflow: string;
  version: string;
  active: string;
  renamed: boolean;
  requested: string;
}

/** Create a brand-new workflow at v1. Auto-suffixes the name on collision. */
export const createWorkflowYaml = (
  name: string,
  yamlStr: string,
  description?: string,
  category?: string,
) =>
  fetchJSON<CreateWorkflowResponse>(`/workflows`, {
    method: "POST",
    body: JSON.stringify({ name, yaml: yamlStr, description, category, source: "ui" }),
  });

export interface WorkflowVersionStats {
  version: string;
  createdAt: string;
  description?: string;
  /** Which door wrote it — seed / ui / api / builder / agent / promote.
   *  Absent on versions published before it was recorded. */
  source?: string;
  /** Who published it, when known. */
  actor?: string;
  /** The job and the run that made it. */
  job?: string;
  runId?: string;
  /** The LLM model ID that built this version, or `"unknown"` when backfilled. */
  builderModel?: string;
  /** The thinking/reasoning effort used to build this version. */
  builderReasoning?: string;
  /** LLM spend (USD) for building this version. */
  builderCostUsd?: number;
  /** Detailed LLM token usage for building this version. */
  builderUsage?: TokenUsage;
  /** Finished runs that executed this version's content, by status. */
  runs: number;
  success: number;
  error: number;
  lastRunAt?: string;
}

/** Every version, newest first, with its run counts (the Versions tab).
 *  `unattributed` = finished runs that recorded no version hash. Counted
 *  over the newest `scanned` runs; `more` = older runs were not read. */
export const getWorkflowVersions = (name: string) =>
  fetchJSON<{ active: string; versions: WorkflowVersionStats[]; unattributed: number; scanned: number; more?: true }>(`${workflowPath(name)}/versions`);

/** Make a stored version the active one — what Run, schedules and the
 *  canvas use. A rollback publishes nothing. */
export const setActiveWorkflowVersion = (name: string, version: string) =>
  fetchJSON<{ ok: boolean }>(`${workflowPath(name)}/active`, {
    method: "PUT",
    body: JSON.stringify({ version }),
  });

/** Set or clear a workflow's sidebar category (metadata-only, no new version). */
export const setWorkflowCategory = (name: string, category: string | null) =>
  fetchJSON<{ ok: boolean }>(`${workflowPath(name)}/category`, {
    method: "PUT",
    body: JSON.stringify({ category }),
  });

/** Set or clear a workflow's per-run LLM spend cap (metadata-only, no new
 *  version). Enforced only where spend routes through the Mothership. */
export const setWorkflowRunCap = (name: string, maxRunCostUsd: number | null) =>
  fetchJSON<{ ok: boolean }>(`${workflowPath(name)}/run-cap`, {
    method: "PUT",
    body: JSON.stringify({ maxRunCostUsd }),
  });

/** Disable or re-enable a workflow (metadata-only, no new version). */
export const setWorkflowDisabled = (name: string, disabled: boolean) =>
  fetchJSON<{ ok: boolean }>(`${workflowPath(name)}/disabled`, {
    method: "PUT",
    body: JSON.stringify({ disabled }),
  });

/** Every version, its metadata and its runs. 409 while a run is in flight. */
export const deleteWorkflow = (name: string) =>
  fetchJSON<{ ok: boolean; workflow: string }>(workflowPath(name), { method: "DELETE" });

/** Claim ownerless workflows for whoever this request is from (all of them
 *  when `workflows` is omitted). Never takes one someone else owns. */
export const claimWorkflows = (workflows?: string[]) =>
  fetchJSON<{ actor: string; claimed: string[]; skipped: Array<{ workflow: string; owner?: string; reason: string }> }>("/actor/claim", {
    method: "POST",
    body: JSON.stringify(workflows ? { workflows } : {}),
  });

/** Does this deployment route LLM spend through the Mothership? The run-cap
 *  chip is only shown then — without it nothing enforces the number. */
export const getMothership = () =>
  fetchJSON<{ enabled?: boolean }>("/llm/mothership").then((r) => !!r.enabled).catch(() => false);

/** Publish a new version of an existing workflow. */
export const publishWorkflow = (
  name: string,
  version: string,
  steps: any[],
  description?: string,
) =>
  fetchJSON<any>(workflowPath(name), {
    method: "POST",
    body: JSON.stringify({ version, steps, description, source: "ui" }),
  });

/** Publish a new version of an existing workflow (raw YAML). */
export const publishWorkflowYaml = (
  name: string,
  version: string,
  yamlStr: string,
  description?: string,
) =>
  fetchJSON<any>(workflowPath(name), {
    method: "POST",
    body: JSON.stringify({ version, yaml: yamlStr, description, source: "ui" }),
  });

/** One version's YAML as published (`GET /workflows/:name/:version`). */
export const getWorkflowYaml = async (name: string, version: string) => {
  const res = await apiFetch(`${workflowPath(name)}/${version}`);
  if (!res.ok) throw new Error(`Failed to load ${version}: ${res.status}`);
  return res.text();
};

/**
 * Run a workflow. The launch is **detached** (§8): `POST …/run` starts the
 * run server-side and returns `{ runId }` immediately, then we **reattach**
 * to its event log via `GET …/runs/:runId/stream` (SSE tail). `onEvent` fires
 * for each event (replayed history + live appends); the returned RunResult
 * arrives on the terminal `done` event. The two-step launch+reattach is
 * invisible to callers — same signature as a single streamed request.
 */
export async function runWorkflow(
  name: string,
  input: unknown,
  onEvent?: (event: RunEvent) => void,
  params?: Record<string, unknown>,
): Promise<any> {
  const { runId } = await launchWorkflow(name, input, params);
  return streamRun(name, runId, onEvent);
}

/**
 * Launch a run **detached** (§8) and return its `runId` immediately — the run
 * keeps executing server-side regardless of this connection. Callers that want
 * to surface the run *before* it finishes (e.g. show it as "running" in a list)
 * launch first, then `streamRun(name, runId)` to follow its events.
 */
export async function launchWorkflow(
  name: string,
  input: unknown,
  params?: Record<string, unknown>,
): Promise<{ runId: string }> {
  const res = await apiFetch(`${workflowPath(name)}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      input,
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    }),
  });
  const body = (await res.json().catch(() => null)) as { runId?: string; error?: string } | null;
  // A refused launch (a disabled workflow, a bad input, nobody to bill) has
  // no run: say why, rather than follow `runs/undefined`.
  if (!res.ok || !body?.runId) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return { runId: body.runId };
}

/**
 * Reattach to a run (live or completed) and stream its events. Tails the
 * server's append-only log from the start, so callers see full history even
 * when they attach late. Resolves to the final RunResult on `done`.
 *
 * `skip`: how many events the caller already has (from `getRunEvents`) — the
 * tail starts after them. The log is append-only, so the count is a
 * race-free cursor.
 */
export async function streamRun(
  name: string,
  runId: string,
  onEvent?: (event: RunEvent) => void,
  opts: { signal?: AbortSignal; skip?: number } = {},
): Promise<any> {
  const { signal, skip } = opts;
  let res: Response;
  try {
    res = await apiFetch(`${workflowPath(name)}/runs/${runId}/stream${skip ? `?skip=${skip}` : ""}`, { signal });
  } catch (e) {
    if ((e as Error)?.name === "AbortError") return null;
    throw e;
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("No response body");

  const decoder = new TextDecoder();
  let buffer = "";
  let result: any = null;
  // Persists across read chunks: an `event:` line and its `data:` line can
  // arrive in different chunks (e.g. the multi-MB `done` result frame).
  let eventType = "message";

  while (true) {
    let done: boolean, value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch (e) {
      // Aborted mid-read (caller navigated away): return quietly.
      if ((e as Error)?.name === "AbortError") return null;
      throw e;
    }
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // Parse SSE lines
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.startsWith("event: ")) {
        eventType = line.slice(7).trim();
      } else if (line.startsWith("data: ")) {
        const data = JSON.parse(line.slice(6));
        if (eventType === "done") {
          result = data;
        } else {
          onEvent?.(data as RunEvent);
        }
        eventType = "message";
      }
    }
  }

  return result;
}

// ── MCP servers (registered; src/mcp-registry.ts) ─────────────────────────

export interface McpRegistration {
  name: string;
  url: string;
  tokenSecret?: string;
  headerSecrets?: Record<string, string>;
  toolFilter?: string[];
  ungated?: string[];
}

export const listMcpServers = () => fetchJSON<{ servers: McpRegistration[] }>("/mcp-servers");
export const putMcpServer = (reg: McpRegistration) => {
  const { name, ...body } = reg;
  return fetchJSON<McpRegistration>(`/mcp-servers/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(body) });
};
export const deleteMcpServer = (name: string) => fetchJSON<{ ok: boolean; name: string }>(`/mcp-servers/${encodeURIComponent(name)}`, { method: "DELETE" });
export const testMcpServer = (name: string) =>
  fetchJSON<{ ok: true; tools: { name: string; description?: string; readOnly: boolean; gated: boolean }[] } | { ok: false; error: string }>(
    `/mcp-servers/${encodeURIComponent(name)}/test`,
    { method: "POST" },
  );

// ── Steps ──────────────────────────────────────────────────────────────────

export interface StepsResponse {
  core: { type: string; source: string; description?: string; secrets?: string[]; effect?: "read" | "write" }[];
  workspace: { type: string; description?: string }[];
}

export const listSteps = () => fetchJSON<StepsResponse>("/steps");

export interface FieldDesc {
  name: string;
  /** `multi` (a checkbox list over `enumValues`) is the UI's own — the
   *  builder's multi-select questions (./elicitation); zodToFields never
   *  emits it. */
  kind: "string" | "number" | "boolean" | "enum" | "multi" | "json";
  required: boolean;
  default?: unknown;
  enumValues?: string[];
  /** Display text per enum value (a question's `oneOf` titles). */
  enumLabels?: Record<string, string>;
  /** The select also takes the user's own text — an "Other…" choice that
   *  opens a text box. The builder's questions only: a step's Zod enum is
   *  a constraint, a question's options are what the model offered. */
  other?: boolean;
  /** Overrides the humanized `name` as the field's label. */
  label?: string;
  /** The field's `.describe()` text — shown as a hint. */
  description?: string;
  /** Free-text field with a suggestion catalog ("llm-models" → listLlmModels). */
  suggest?: "llm-models";
  /** From a step's schema: the value is a graph node's NAME and the sibling
   *  field `typeField` holds its type (graph/graph-get's `name`). */
  lookup?: { typeField: string };
  /** Resolved for a run input (run-inputs.ts): the value names a node of
   *  this type — ConfigField offers a typeahead over graph-search. */
  nodeType?: string;
}

export interface StepSchemaResponse {
  type: string;
  fields: FieldDesc[];
}

/** A custom step's version labels + the active one (404 for core/lib steps,
 *  which have no versions) — the step editor's version pin picker. */
export const getStepVersions = (type: string) =>
  fetchJSON<{ type: string; active: string; versions: string[] }>(`/steps/${encodeURIComponent(type)}/versions`);

export const getStepSchema = (type: string) =>
  fetchJSON<StepSchemaResponse>(`/steps/${encodeURIComponent(type)}/schema`);

export interface StepSourceResponse {
  type: string;
  source: string | null;
  origin: "registry" | "core" | "lib" | "custom" | null;
}

export const getStepSource = (type: string) =>
  fetchJSON<StepSourceResponse>(`/steps/${encodeURIComponent(type)}/source`);

export interface StepStatsResponse {
  type: string;
  /** Workflows whose active version can run the step; `direct` = named in its
   *  own YAML, otherwise reached through a subflow. */
  workflows: Array<{ name: string; direct: boolean }>;
  runs: { total: number; success: number; error: number; lastAt: string | null };
  /** The runs `runs` counts: the newest, at most 1,000. */
  scanned: number;
  /** Older runs were not read. */
  more?: true;
}

export const getStepStats = (type: string) =>
  fetchJSON<StepStatsResponse>(`/steps/${encodeURIComponent(type)}/stats`);

/** A custom step and every version of it (404 for core/lib steps). Workflows
 *  that use it are left as they are — they fail when a run reaches it. */
export const deleteStep = (type: string) =>
  fetchJSON<{ ok: boolean; type: string }>(`/steps/${encodeURIComponent(type)}`, { method: "DELETE" });

// ── Runs ───────────────────────────────────────────────────────────────────

export interface RunSummary {
  runId: string;
  workflow: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  /** `waiting`: the run parked (src/park.ts) — out of memory until a wake
   *  resumes it; `waitingOn` says on what. */
  status: string;
  waitingOn?: string[];
  /** Where retention moved the run's parts (plans/retention.md): `log`
   *  today. `evictedAt`: not on the server's disk; with `archive` (`bytes`
   *  of log as a `size`-byte object, uploaded `at`) it is in the bucket and
   *  opening the run restores it, without it the log is gone. `restoredAt`:
   *  when a read last brought it back. */
  parts?: {
    log?: {
      archive?: { key: string; bytes: number; size: number; at: string };
      evictedAt?: string;
      restoredAt?: string;
    };
  };
  /** The run died with its process (no summary of its own). */
  crashed?: boolean;
  input?: unknown;
  output?: unknown;
  error?: { message: string };
  /** Set when an automation fired this run (plans/automations.md). */
  automation?: { id: string };
  /** The job the run was launched under (plans/jobs.md), when one was given. */
  job?: string;
  /** A run still in flight: the launch's title for its job, if it gave one.
   *  A finished run's summary has none — the jobs listing names the job. */
  jobTitle?: string;
  /** Who launched the run when it was not a person or an API call:
   *  `schedule`, `peer`, `app` (plans/apps.md §11). */
  origin?: string;
  /** The app the run was launched for, with `origin: "app"`: a workspace
   *  app at a version. */
  app?: RunApp;
  /** What the run's model calls spent (absent when none did). */
  totals?: { modelCalls: number; usage: TokenUsage; cost: number };
}

export interface RunEvent {
  /** On `step.parked` / `run.waiting`: what it waits for (src/park.ts). */
  on?: string[];
  ts: string;
  runId: string;
  path: string;
  type: string;
  stepType?: string;
  input?: unknown;
  output?: unknown;
  error?: { message: string };
  durationMs?: number;
  iteration?: number;
  /** Graph nodes the step named — read, expanded, written (never a search
   *  hit). On a `step.end`; an agent's are on its tool calls'. */
  nodes?: AccessedNode[];
  /** On `run.start`: who launched the run, and the job it was launched under. */
  actor?: string;
  job?: string;
  /** On `run.start`: the files the launch attached, saved under the run's
   *  artifacts at `path` (src/ai/attachments.ts). */
  attachments?: { name: string; mediaType: string; size: number; path: string }[];
  /** On a `step.end` whose step called a model (or waited on a run that
   *  did): what it spent (`withUsage`, src/core.ts). */
  modelCalls?: number;
  usage?: TokenUsage;
  cost?: number;
}

/** One graph node as the graph holds it now (`GET /graph/nodes/:ref_id`). */
export interface GraphNode {
  ref_id: string;
  node_type: string | null;
  name: string | null;
  properties: Record<string, unknown>;
}

export const getGraphNode = (refId: string) => fetchJSON<GraphNode>(`/graph/nodes/${encodeURIComponent(refId)}`);

/** How many runs the sidebar reads at a time. */
export const RUNS_PAGE = 50;

/** A page of a workflow's runs, newest first: `limit` of them after `before`
 *  (the last run of the page before). One more is asked for than kept, so
 *  `more` says whether older runs remain. */
export async function listRuns(workflow: string, opts: { limit?: number; before?: string } = {}): Promise<{ runs: RunSummary[]; more: boolean }> {
  const limit = opts.limit ?? RUNS_PAGE;
  const q = new URLSearchParams({ limit: String(limit + 1) });
  if (opts.before) q.set("before", opts.before);
  const rows = await fetchJSON<RunSummary[]>(`${workflowPath(workflow)}/runs?${q}`);
  return { runs: rows.slice(0, limit), more: rows.length > limit };
}

/** The deliverables a finished run's output declared, resolved to links
 *  (404 until the run has a summary). */
export const getRunArtifacts = (workflow: string, runId: string) =>
  fetchJSON<{ artifacts: ArtifactRef[] }>(`${workflowPath(workflow)}/runs/${runId}/artifacts`);

/** A run executing right now in the server process (`GET /runs/active`). */
export interface ActiveRun {
  workflow: string;
  runId: string;
  state: "running" | "pausing" | "paused" | "cancelling";
  /** Set for a nested run launched by another run. */
  parentRunId?: string;
  /** The job the run was launched under, and the launch's title for it. */
  job?: string;
  jobTitle?: string;
}

export const listActiveRuns = () => fetchJSON<ActiveRun[]>("/runs/active");

// ── Jobs (plans/jobs-sidebar.md) ───────────────────────────────────────────
// The shapes mirror the server's (`JobView` in src/job-index.ts, `JobThread`
// / `JobTurn` in src/job-threads.ts); written out here because those modules
// pull node types the web build has no business resolving.

export type { TokenUsage } from "@strut/kit/folds";

/** One resolved deliverable (`src/artifact-refs.ts`). */
export interface ArtifactRef {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  url?: string;
  content?: unknown;
  error?: string;
  /** Another strut's deliverable (a run on a peer): `path` is relative to
   *  `job`'s directory THERE — opened through the peer's read-through
   *  (`peerArtifactPath`) — and a strut-relative `url` is the peer's, which
   *  this strut does not open. */
  peer?: string;
  /** With `peer`, two hops away: the strut that holds it, as `peer` names it. */
  via?: string;
  job?: string;
  path?: string;
  /** An APP (`kind: "app"`): a workspace app by name and version (what
   *  the builder hands over) and the build its document is: a new `hash` is
   *  a new page. On a peer's entry the name as given, unresolved. */
  app?: WorkspaceAppRef;
}

/** A published app at a version. */
export interface WorkspaceAppRef {
  name: string;
  /** Absent only on a peer's entry (nothing resolved here). */
  version?: string;
  hash?: string;
  builtAt?: string;
}

/** An app deliverable this strut can host: a workspace app whose version resolved. */
export function hostableApp(app: WorkspaceAppRef | undefined): { name: string; version: string } | null {
  return app?.version ? { name: app.name, version: app.version } : null;
}

/** A current deliverable of a job: the ref and the run that last reported it. */
export interface JobArtifact extends ArtifactRef {
  runId: string;
  path?: string;
}

export type TurnStatus = "success" | "error" | "cancelled" | "running" | "stale";

/** One agent execution of a job — or a peer run, or a run with no agent. */
export interface JobTurn {
  runId: string;
  workflow: string;
  path: string;
  stepType: string;
  label: string;
  at: string;
  durationMs?: number;
  status: TurnStatus;
  turn?: number;
  offset?: number;
  session?: string;
  usage?: TokenUsage;
  cost?: number;
  context?: { used: number; limit: number };
  toolCalls: number;
  transcript?: string;
  artifacts?: ArtifactRef[];
  nodeCount: number;
  nodes?: AccessedNode[];
  spawned: JobThread[];
  peer?: { id: string; workflow: string; runId: string; status: string; session?: string };
}

export interface JobTotals {
  turns: number;
  usage: TokenUsage;
  cost: number;
  toolCalls: number;
  context?: { used: number; limit: number };
}

/** A thread: one session's turns, or one cold execution. */
export interface JobThread {
  id: string;
  session: boolean;
  label: string;
  startedAt: string;
  updatedAt: string;
  turns: JobTurn[];
  totals: JobTotals;
}

/** One row of `GET /jobs`. */
export interface JobListing {
  job: string;
  title?: string;
  createdBy?: string;
  /** Everyone who launched a run under the job, first seen first. */
  actors?: string[];
  createdAt?: string;
  usedAt: string;
  busy?: string;
  runs: number;
  holds: number;
  /** What the job's model calls cost so far, in dollars. */
  spentUsd?: number;
  /** The job's budget: its cap in dollars, what it spent, what is left. */
  budget?: JobBudget;
}

/** A job's budget (`GET /jobs/:id`'s `budget`, `PUT /jobs/:id/budget`). */
export interface JobBudget {
  usd: number;
  spentUsd: number;
  leftUsd: number;
}

/** Set a job's budget in dollars, or remove it with null. */
export function setJobBudget(id: string, usd: number | null): Promise<{ job: string; budget: JobBudget | null }> {
  return fetchJSON(`/jobs/${encodeURIComponent(id)}/budget`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usd }),
  });
}

export interface JobRunView {
  workflow: string;
  runId: string;
  at: string;
  parentRunId?: string;
  status: "running" | "success" | "error" | "cancelled" | "waiting" | "stale";
  durationMs?: number;
  error?: string;
  sealed?: true;
}

/** `GET /jobs/:id`. */
export interface JobView extends Omit<JobListing, "runs" | "holds"> {
  holds: Array<{ id: string; kind: string; since: string; note?: string; url?: string }>;
  /** The first hold of each kind that has a url: `{ pod: "https://…" }`. */
  urls: Record<string, string>;
  repos: string[];
  files: string[];
  runs: JobRunView[];
  sessions: Array<{ id: string; turns: number; updatedAt: string; busy?: true }>;
  artifacts: JobArtifact[];
  text?: string;
  threads?: JobThread[];
  omittedRuns?: number;
  /** The job's ledger, where the claims layer is on (absent otherwise). */
  claims?: LedgerClaim[];
}

/** Every turn under `threads`, spawned ones included, each counted once. */
export function jobTotals(threads: JobThread[]): JobTotals {
  const usage: TokenUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 };
  const totals: JobTotals = { turns: 0, usage, cost: 0, toolCalls: 0 };
  const walk = (ts: JobThread[]) => {
    for (const th of ts) for (const t of th.turns) {
      totals.turns++;
      totals.toolCalls += t.toolCalls;
      if (typeof t.cost === "number") totals.cost += t.cost;
      if (t.usage) for (const k of Object.keys(usage) as (keyof TokenUsage)[]) usage[k] += Number(t.usage[k]) || 0;
      walk(t.spawned);
    }
  };
  walk(threads);
  return totals;
}

/** Every job, newest-used first; `q` is the sidebar's matcher
 *  (`src/search.ts`), `workflow` keeps the jobs that ran that workflow,
 *  `mine` the jobs the request's actor launched a run of. `actor` is who
 *  the server took the request to be from — absent, `mine` lists nothing. */
export const listJobs = (opts: { q?: string; workflow?: string | null; mine?: boolean; limit?: number } = {}) => {
  const p = new URLSearchParams();
  if (opts.q?.trim()) p.set("q", opts.q.trim());
  if (opts.workflow) p.set("workflow", opts.workflow);
  if (opts.mine) p.set("mine", "1");
  if (opts.limit) p.set("limit", String(opts.limit));
  const qs = p.toString();
  return fetchJSON<{ jobs: JobListing[]; actor?: string }>(`/jobs${qs ? `?${qs}` : ""}`);
};

/** One job with its threads; `nodes` adds each turn's touched graph nodes. */
export const getJob = (id: string, opts: { nodes?: boolean; limit?: number } = {}) => {
  const p = new URLSearchParams();
  if (opts.nodes) p.set("nodes", "1");
  if (opts.limit) p.set("limit", String(opts.limit));
  const qs = p.toString();
  return fetchJSON<JobView>(`/jobs/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`);
};

/** `GET /jobs/:id/urls`: what the job holds at an address, by kind
 *  (`{ pod: "https://…" }`) — what the side panel beside an app frames. */
export const getJobUrls = (id: string) =>
  fetchJSON<{ job: string; urls: Record<string, string> }>(`/jobs/${encodeURIComponent(id)}/urls`);

export type ArtifactEditStatus = "pending" | "in_progress" | "applied" | "failed";
export type ArtifactEditTargetKind = "text" | "element";

export interface ArtifactEditRecord {
  editId: string;
  refId: string;
  jobId: string;
  artifactId: string;
  path: string;
  seq: number;
  targetKind: ArtifactEditTargetKind;
  targetQuote?: string;
  targetSelector?: string;
  comment: string;
  authorActor: string;
  authorName: string;
  status: ArtifactEditStatus;
  createdAt: string;
  appliedAt?: string;
  conversationId?: string;
  runId?: string;
  summary?: string;
}

export interface CreateArtifactEditRequest {
  path: string;
  artifactId?: string;
  title?: string;
  targetKind: ArtifactEditTargetKind;
  targetQuote?: string;
  targetSelector?: string;
  comment: string;
  conversationId?: string;
}

/** `GET /jobs/:id/artifact-edits`: chronological sequenced edit history for a job's artifact. */
export const listArtifactEdits = (
  jobId: string,
  query: { path?: string; artifactId?: string; status?: ArtifactEditStatus } = {},
) => {
  const p = new URLSearchParams();
  if (query.path) p.set("path", query.path);
  if (query.artifactId) p.set("artifactId", query.artifactId);
  if (query.status) p.set("status", query.status);
  const qs = p.toString();
  return fetchJSON<{ edits: ArtifactEditRecord[] }>(
    `/jobs/${encodeURIComponent(jobId)}/artifact-edits${qs ? `?${qs}` : ""}`,
  );
};

/** `POST /jobs/:id/artifact-edits`: append a sequenced live-edit request for a job's artifact. */
export const createArtifactEdit = (jobId: string, body: CreateArtifactEditRequest) =>
  fetchJSON<{ edit: ArtifactEditRecord; runId?: string; queued?: boolean }>(`/jobs/${encodeURIComponent(jobId)}/artifact-edits`, {
    method: "POST",
    body: JSON.stringify(body),
  });

/** `GET /link-preview`: safe metadata and frameability for a web URL opened in
 *  the app side panel. */
export interface LinkPreviewResponse {
  url: string;
  host: string;
  title: string | null;
  description: string | null;
  favicon: string | null;
  frameable: boolean;
}

export const getLinkPreview = (url: string) =>
  fetchJSON<LinkPreviewResponse>(`/link-preview?url=${encodeURIComponent(url)}`);

/** A stored model message, as a transcript endpoint serves it. */
export interface StoredMessage {
  role: string;
  content: unknown;
}

/** An agent session read back from a run: the `transcript` link a turn
 *  carries (`/workflows/…/transcripts/<path>`, `?full=1` for the thread). */
export const getTranscript = (link: string, signal?: AbortSignal) => fetchJSON<StoredMessage[]>(link, { signal });

export const getRun = (workflow: string, runId: string) =>
  fetchJSON<RunSummary>(`${workflowPath(workflow)}/runs/${runId}`);

export const getRunEvents = (workflow: string, runId: string, signal?: AbortSignal) =>
  fetchJSON<RunEvent[]>(`${workflowPath(workflow)}/runs/${runId}/events`, { signal });

// ── Run control (RUN_CONTROL_SPEC) ─────────────────────────────────────────
// Cancel/pause act on the live run tree (nested runs included). Resume is
// dual-purpose: releases a paused run, or durably resumes a dead one
// ("stale"/error/cancelled) by replaying its journal — optionally forcing
// re-execution from a step path (`from`, the "re-run from here" gesture),
// and on another version (`version`: "active" carries a fix to the run —
// the steps that changed re-run, §5.4).

export const cancelRun = (workflow: string, runId: string, force = false) =>
  fetchJSON<{ ok: boolean; state: string }>(
    `${workflowPath(workflow)}/runs/${runId}/cancel`,
    force
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) }
      : { method: "POST" },
  );

export const pauseRun = (workflow: string, runId: string) =>
  fetchJSON<{ ok: boolean; state: string; quiesced: boolean }>(
    `${workflowPath(workflow)}/runs/${runId}/pause`,
    { method: "POST" },
  );

export const resumeRun = (workflow: string, runId: string, opts: { from?: string; version?: string } = {}) =>
  fetchJSON<{ ok: boolean; resumed: string; version?: string; changed?: string[] }>(
    `${workflowPath(workflow)}/runs/${runId}/resume`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    },
  );

// ── Promotions (promote a run output → a target workflow's param) ───────────

/** A declared promotion resolved against a specific run's output. `value` is
 *  what would be written; `current` is the target param's existing default. */
export interface Promotion {
  from: string;
  to: string;
  target: { workflow: string; param: string };
  label: string;
  value: unknown;
  current: unknown;
  resolved: boolean;
}

export interface PromoteResult {
  ok: true;
  workflow: string;
  param: string;
  version: string;
  before: unknown;
  after: unknown;
}

/** Resolve a run's declared promotions (pure read — nothing is written). */
export const getPromotions = (workflow: string, runId: string) =>
  fetchJSON<Promotion[]>(`${workflowPath(workflow)}/runs/${runId}/promotions`);

/** Apply one promotion (human-approved): writes the target param + publishes
 *  a new version. `to` identifies which declared spec to apply. */
export const promote = (workflow: string, runId: string, to: string) =>
  fetchJSON<PromoteResult>(`${workflowPath(workflow)}/runs/${runId}/promote`, {
    method: "POST",
    body: JSON.stringify({ to }),
  });

// ── LLM models (chat picker + step editor `model` suggestions) ─────────────

export interface LlmModelOption {
  provider: string;
  /** The friendly name (`sonnet`), when the model has one. */
  alias?: string;
  modelId: string;
  /** Canonical "provider/modelId" — the value to submit. */
  name: string;
  default: boolean;
  /** People may pick it: listed in STRUT_MODELS when the deployment sets
   *  it, else the provider has a key configured (secret store or env). */
  available: boolean;
  /** The context window, tokens. */
  contextLimit?: number;
  /** USD per million tokens, only where the model's own rate is known. */
  pricing?: { inputTokenPrice: number; outputTokenPrice: number; cacheReadPrice?: number; cacheWritePrice?: number };
}

export interface LlmModelsResponse {
  /** The deployment's default chat model, canonical. */
  default: string;
  models: LlmModelOption[];
  /** The deployment's STRUT_MODELS says which models are available: show
   *  only those (a person can do nothing about the rest). */
  listed?: boolean;
  /** provider → the env var / secret name that holds its key. */
  keyNames: Record<string, string>;
  /** Active internal model for opt-in Workflow Builder routing
   *  (`STRUT_WORKFLOW_BUILDER_MODEL`), when configured on the server. */
  workflowBuilderModel?: string;
}

export const listLlmModels = () => fetchJSON<LlmModelsResponse>("/llm/models");

/** One hit of GET /graph/names (the fields the typeahead shows). */
export interface NodeHit {
  ref_id: string;
  name: string;
  node_type: string;
  description?: string;
}

/** Nodes of `type` whose name contains `q`, names starting with it first —
 *  the Run popover's typeahead for an input that graph/graph-get resolves by
 *  name (`FieldDesc.nodeType`). A read route of the server's own, never a
 *  step the workflow names. `[]` when the deployment has no graph (501) or
 *  the call fails. */
/** `GET /graph/types`: the graph's node types, for a typeahead; `[]` without a graph. */
export interface GraphType {
  type: string;
  parent?: string;
  domain?: string;
  description?: string;
}
export async function listGraphTypes(): Promise<GraphType[]> {
  try {
    const r = await fetchJSON<{ types?: GraphType[] }>("/graph/types");
    return Array.isArray(r.types) ? r.types : [];
  } catch {
    return [];
  }
}

export async function searchNodes(type: string, q: string, limit = 8): Promise<NodeHit[]> {
  try {
    const r = await fetchJSON<{ nodes?: NodeHit[] }>(
      `/graph/names?type=${encodeURIComponent(type)}&q=${encodeURIComponent(q)}&limit=${limit}`,
    );
    return Array.isArray(r.nodes) ? r.nodes.filter((h) => h && typeof h.name === "string" && h.name.length > 0) : [];
  } catch {
    return [];
  }
}

// ── Chat (AI workflow builder) ─────────────────────────────────────────────
//
// A chat is a DETACHED background job: `POST /chat` launches a turn
// server-side and returns `{ chatId, turn }`; we reattach via
// `GET /chat/:id/stream` (SSE tail). Close the tab and the agent keeps
// running — reopen, load the transcript (`getChat`), and reattach to the
// live turn. Mirrors the workflow-run launch+reattach model above.

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ToolCallInfo {
  name: string;
  input: any;
  toolCallId?: string;
}

export interface ToolResultInfo {
  name: string;
  input: any;
  output: any;
  toolCallId?: string;
  /** The tool threw; `output` is the error message. */
  isError?: boolean;
}

export interface ChatCallbacks {
  onTextDelta: (delta: string) => void;
  onToolCall: (tc: ToolCallInfo) => void;
  onToolResult?: (tr: ToolResultInfo) => void;
  /** A streaming tool's intermediate yield (graph_walk's hop events). */
  onToolProgress?: (p: { name: string; toolCallId?: string; output: any }) => void;
  /** A model call ended; `context` is how full the window is now. */
  onStepFinish: (context?: ChatContext) => void;
  onFinish: (status: string) => void;
}

export type ChatStatus = "live" | "done" | "error";

// The builder's open question (plans/elicitation.md) — the server's
// ElicitationRecord as `meta.elicitation`. ACP's shapes: `mode`, `message`,
// a flat `requestedSchema` for a form; for a secret, the NAME and the
// relative link (this app is the page it opens). Never a value.
export interface ElicitationOption {
  const: string;
  title?: string;
  description?: string;
}
export interface ElicitationProperty {
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  oneOf?: ElicitationOption[];
  items?: { type?: "string"; enum?: string[]; anyOf?: ElicitationOption[] };
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: "email" | "uri" | "date" | "date-time";
  minimum?: number;
  maximum?: number;
}
export interface ElicitationSchema {
  type: "object";
  properties: Record<string, ElicitationProperty>;
  required?: string[];
}
export type Elicitation = { elicitationId: string; toolCallId: string; turn: number; createdAt: string; message: string } & (
  | { mode: "form"; requestedSchema: ElicitationSchema }
  | { mode: "url"; name: string; url: string; exists: boolean }
);
export type ElicitationAction = "accept" | "decline" | "cancel";

export interface ChatMeta {
  id: string;
  title?: string;
  status: ChatStatus;
  model?: string;
  createdAt: string;
  updatedAt: string;
  currentTurn: number;
  /** Who started the chat (the first speaker with an actor) and who spoke
   *  last. Whole actor ids — `Who` (components/Who.tsx) names them for the UI. */
  createdBy?: string;
  actor?: string;
  /** The builder is waiting on this question; the flyout shows its form. */
  elicitation?: Elicitation;
  /** How full the model's context window is, as of the last model call. */
  context?: ChatContext;
}

/** Tokens the conversation occupies after a model call, against the model's
 *  context window (the server's `ChatContext`). */
export interface ChatContext {
  used: number;
  limit: number;
}

/** A normalized fine-grained chat event (matches the server's `ChatEvent`). */
export interface ChatEvent {
  ts: string;
  chatId: string;
  turn: number;
  type: "text-delta" | "tool-input" | "tool-output" | "tool-progress" | "step.finish" | "chat.compact" | "chat.end" | "chat.error";
  delta?: string;
  toolName?: string;
  toolCallId?: string;
  input?: any;
  output?: any;
  /** tool-output: the tool threw (output is the error message). */
  isError?: boolean;
  error?: { message: string };
  /** step.finish: the context after this step. chat.compact: the floor the
   *  compaction left (the summary's size; the next call corrects it). */
  context?: ChatContext;
  /** chat.compact: what was folded into the summary (plans/compaction.md). */
  compact?: { messages: number; tokens: number };
}

export interface ChatTranscript {
  meta: ChatMeta;
  /** Stored AI SDK ModelMessage objects (opaque — rendered by the flyout). */
  messages: { role: string; content: unknown }[];
}

/** Launch a chat turn (detached). Pass `chatId` to continue an existing
 *  session, or omit it to start a new one. `model` (canonical name from
 *  listLlmModels, or any aieo name) is validated server-side and recorded
 *  on the chat; omit it to keep the chat's model. `attachments` are files
 *  (`data` a data URL) the server saves and shows the model. Returns the
 *  ids to reattach with. */
export async function sendChat(
  message: string,
  chatId?: string,
  model?: string,
  attachments?: { name: string; mediaType: string; data: string }[],
  opts?: { useWorkflowBuilderModel?: boolean },
): Promise<{ chatId: string; turn: number }> {
  const res = await apiFetch(`/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      ...(chatId ? { chatId } : {}),
      ...(model ? { model } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(opts?.useWorkflowBuilderModel ? { useWorkflowBuilderModel: true } : {}),
    }),
  });
  if (!res.ok) {
    // 409 = the chat already has a turn in progress (reattach instead).
    // 400 = the message or model pick was rejected; `error` says why.
    let msg = `chat: ${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return (await res.json()) as { chatId: string; turn: number };
}

/** Load a chat's full transcript + meta (for reload / reattach). */
export const getChat = (chatId: string) =>
  fetchJSON<ChatTranscript>(`/chat/${chatId}`);

/** A chat's meta alone — the idle poll's request, so a long transcript is
 *  not re-sent every few seconds. */
export const getChatMeta = (chatId: string) =>
  fetchJSON<ChatMeta>(`/chat/${chatId}/meta`);

/** A finished tool call's progress outputs (`tool-progress` events), in
 *  order — for a streaming tool (graph_walk) loaded from history, whose
 *  stored message holds only the final result. */
export const getToolProgress = (chatId: string, toolCallId: string) =>
  fetchJSON<{ outputs: any[] }>(`/chat/${chatId}/progress/${encodeURIComponent(toolCallId)}`);

/** List chat sessions (newest first): the newest `limit` (the server's
 *  default 100, at most 500). */
export const listChats = (limit?: number) => fetchJSON<ChatMeta[]>(`/chats${limit ? `?limit=${limit}` : ""}`);

/** Stop a chat's live turn (409 when nothing is running). The turn ends
 *  with `chat.end`, so an attached stream finishes as usual. */
export const cancelChat = (chatId: string) =>
  fetchJSON<{ ok: boolean }>(`/chat/${chatId}/cancel`, { method: "POST" });

/** Answer the builder's open question: a form's content with `accept`, or
 *  `decline` / `cancel` for either kind. The server validates, records who
 *  answered, and starts the next turn — `queued` when one is live (it
 *  follows that turn; the idle poll notices). 404 once the question is
 *  closed. A secret is never accepted here: see storeElicitedSecret. */
export const answerElicitation = (
  chatId: string,
  elicitationId: string,
  body: { action: ElicitationAction; content?: Record<string, unknown> },
) =>
  fetchJSON<{ chatId: string; turn?: number; queued?: true }>(`/chat/${chatId}/elicitations/${encodeURIComponent(elicitationId)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

/** URL mode's completion: the value goes straight into the secret store
 *  under the NAME the server recorded; the chat hears "stored". */
export const storeElicitedSecret = (chatId: string, elicitationId: string, value: string) =>
  fetchJSON<{ chatId: string; turn?: number; queued?: true }>(`/chat/${chatId}/elicitations/${encodeURIComponent(elicitationId)}/secret`, {
    method: "POST",
    body: JSON.stringify({ value }),
  });

/**
 * Reattach to a chat turn (live or completed) and stream its events. Tails
 * the server's append-only log from the start of the turn, so callers see
 * full history even when they attach late. Resolves once the turn ends.
 */
export async function streamChat(
  chatId: string,
  turn: number,
  callbacks: ChatCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  // Aborting detaches this client from the turn — the turn itself keeps
  // running server-side. Resolves silently (no onFinish) when aborted.
  let res: Response;
  try {
    res = await apiFetch(`/chat/${chatId}/stream?turn=${turn}`, { signal });
  } catch (err) {
    if (signal?.aborted) return;
    throw err;
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("No response body");

  const decoder = new TextDecoder();
  let buf = "";
  let status = "done";
  // Persists across read chunks: an `event:` line and its `data:` line can
  // arrive in different chunks.
  let eventType = "message";

  while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (err) {
      if (signal?.aborted) return;
      throw err;
    }
    const { done, value } = chunk;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";

    for (const line of lines) {
      if (line.startsWith("event: ")) {
        eventType = line.slice(7).trim();
      } else if (line.startsWith("data: ")) {
        const data = line.slice(6);
        try {
          const msg = JSON.parse(data);
          if (eventType === "done") {
            status = msg.status ?? status;
          } else {
            dispatchChatEvent(msg as ChatEvent, callbacks);
          }
        } catch {
          // skip unparseable lines
        }
        eventType = "message";
      }
    }
  }

  if (signal?.aborted) return;
  callbacks.onFinish(status);
}

function dispatchChatEvent(e: ChatEvent, cb: ChatCallbacks): void {
  switch (e.type) {
    case "text-delta":
      if (e.delta) cb.onTextDelta(e.delta);
      break;
    case "tool-input":
      cb.onToolCall({ name: e.toolName ?? "", input: e.input, toolCallId: e.toolCallId });
      break;
    case "tool-output":
      cb.onToolResult?.({
        name: e.toolName ?? "",
        input: e.input,
        output: e.output,
        toolCallId: e.toolCallId,
        isError: e.isError,
      });
      break;
    case "tool-progress":
      cb.onToolProgress?.({ name: e.toolName ?? "", toolCallId: e.toolCallId, output: e.output });
      break;
    case "step.finish":
    case "chat.compact":
      // A compaction resets the meter to its floor, like a step's end sets it.
      cb.onStepFinish(e.context);
      break;
    case "chat.error":
      cb.onTextDelta(`\n\n⚠️ ${e.error?.message ?? "chat error"}`);
      break;
    case "chat.end":
      break;
  }
}

// ── Secrets ────────────────────────────────────────────────────────────────
// Deployment-scoped credentials. Values are write-only over the API — the
// list endpoint returns NAMES + metadata only, never the secret value.

export interface SecretInfo {
  name: string;
  createdAt: string;
  updatedAt: string;
}

export const listSecrets = () =>
  fetchJSON<{ secrets: SecretInfo[] }>("/secrets").then((r) => r.secrets);

export const setSecret = (name: string, value: string) =>
  fetchJSON<{ ok: true; name: string }>(`/secrets/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });

export const deleteSecret = (name: string) =>
  fetchJSON<{ ok: true; name: string }>(`/secrets/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });

// ── Claims (plans/claims.md) ───────────────────────────────────────────────
// A subject's contract: how it should behave, the checks that test it, and
// what the evidence says. Graph-backed workspaces only — `enabled: false`
// otherwise, and the panel hides itself.

export interface ClaimSubject {
  kind: "step" | "workflow" | "job" | "concept";
  /** Workflow name, custom step type, job id, or Concept name. */
  name: string;
}

export type ClaimStatusValue = "supported" | "refuted" | "stale" | "unknown";

export interface ClaimRunRef {
  /** Run-store key: a workflow name, or `step:<type>`. */
  name?: string;
  runId?: string;
  path?: string;
}

/** A check as the panel edits it: a STEP check names a registry step
 *  (`type` + `config`); an EXTERNAL check has only a `description`. */
export interface ClaimCheckSpec {
  type?: string;
  config?: Record<string, unknown>;
  name?: string;
  description?: string;
  when?: "run" | "publish";
  policy?: "always" | "on_change" | "sample" | "manual";
  freshnessDays?: number;
  sampleRate?: number;
}

export interface ClaimCheck extends ClaimCheckSpec {
  id: string;
  name: string;
  external: boolean;
  publisher?: string;
}

export interface ClaimEntry {
  id: string;
  text: string;
  /** Who wrote it: `ai`, `person`, a seeder. */
  speaker?: string;
  status: ClaimStatusValue;
  /** The verdict rests on a model's or a person's word — nothing observed. */
  assertedOnly: boolean;
  /** Active checks with no evidence about the active version. */
  unverified: number;
  openSlot: boolean;
  latest?: {
    content?: string;
    observedAt?: number;
    mode?: string;
    check?: string;
    checkVersion?: string;
    by?: string;
    run?: ClaimRunRef;
    /** The version it observed: a hash, or a job turn's run id. */
    about?: string;
    /** Where to look: a job file's url (a screenshot), the file itself. */
    locator?: { url?: string; file?: string };
  };
  /** Questions an external check is waiting on — the panel's to-dos. */
  slots: Array<{ evidence: string; check?: string; question?: string; run?: ClaimRunRef }>;
  checks: ClaimCheck[];
}

export interface ClaimsResponse {
  enabled: boolean;
  subject?: ClaimSubject;
  claims: ClaimEntry[];
  /** Why there is no contract here (e.g. a built-in step). */
  note?: string;
  /** What this subject's paid checks have cost so far. */
  verifyCostUsd?: number;
}

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

export const getClaims = (subject: ClaimSubject) =>
  fetchJSON<ClaimsResponse>(`/claims?kind=${subject.kind}&name=${encodeURIComponent(subject.name)}`);
export const addClaim = (subject: ClaimSubject, text: string, checks: ClaimCheckSpec[]) =>
  fetchJSON<{ id: string; checks: string[] }>("/claims", json("POST", { subjects: [subject], text, checks }));
/** Rewording creates a SUCCESSOR (claims are immutable); returns its id. */
export const editClaim = (id: string, text: string) => fetchJSON<{ id: string; superseded?: string }>(`/claims/${id}`, json("PATCH", { text }));
export const retireClaim = (id: string) => fetchJSON<{ id: string }>(`/claims/${id}`, json("DELETE"));
export const addCheck = (claimId: string, check: ClaimCheckSpec) => fetchJSON<{ id: string }>(`/claims/${claimId}/checks`, json("POST", { check }));
export const editCheck = (id: string, patch: ClaimCheckSpec) => fetchJSON<{ id: string }>(`/checks/${id}`, json("PATCH", { patch }));
export const retireCheck = (id: string) => fetchJSON<{ id: string }>(`/checks/${id}`, json("DELETE"));
/** A person's observation on a run; with `slot`, the answer to an open
 *  question. A job's turn is named by `job` (`name` is then optional). */
export const addClaimEvidence = (claimId: string, body: { name?: string; job?: string; runId: string; supports: boolean; content: string; slot?: string }) =>
  fetchJSON<{ evidence: string; filled: boolean }>(`/claims/${claimId}/evidence`, json("POST", body));

// ── A job's ledger (plans/job-claims.md §6) ────────────────────────────────
// What the work must deliver and whether it does, as of the job's newest
// turn. The mirror of `LedgerClaim` in src/ledger.ts — NOT `ClaimEntry`,
// the `/claims` listing the panel edits: no speaker, slots or check config,
// but each check's `lastVerify` from the latest pass.

export type SkipReason = "policy" | "budget" | "cannot-launch" | "unknown-version" | "denied" | "superseded";
export type LastVerify = { pending: true } | { ran: true } | { skipped: SkipReason; reason?: string } | { planned: string };

export interface LedgerCheck {
  id: string;
  name: string;
  external?: true;
  lastVerify?: LastVerify;
}

export interface LedgerClaim {
  id: string;
  text: string;
  status: ClaimStatusValue;
  assertedOnly: boolean;
  unverified: number;
  latest?: {
    content?: string;
    observed_at?: number;
    mode?: string;
    check?: string;
    checkVersion?: string;
    /** The turn the verdict is about (a run id). */
    about?: string;
    /** What the check pointed at: a job file's url (a screenshot), an endpoint. */
    locator?: { url?: string; file?: string };
  };
  checks: LedgerCheck[];
}

/** `POST /jobs/:id/verify`: the pass over the newest turn, and the ledger after it. */
export interface JobVerifyResult {
  job: string;
  key: string;
  /** The turn verified. */
  runId: string;
  skipped?: "verify-origin" | "unknown-run" | "unfinished" | "unknown-job" | "log-unreadable";
  reason?: string;
  checks: Array<{ path: string; claimId: string; checkId: string; lastVerify: LastVerify }>;
  evidence: number;
  slots: number;
  costUsd: number;
  claims: LedgerClaim[];
}

export const getJobClaims = (id: string) =>
  fetchJSON<{ enabled: boolean; job: string; claims: LedgerClaim[] }>(`/jobs/${encodeURIComponent(id)}/claims`);
/** Verify the job NOW against its newest turn — every check fires, `manual`
 *  ones included; `claims` narrows to ids. */
export const verifyJob = (id: string, claims?: string[]) =>
  fetchJSON<JobVerifyResult>(`/jobs/${encodeURIComponent(id)}/verify`, json("POST", claims ? { claims } : {}));

/** One check's verdict on one run (`RunEvidence`, src/claims-authoring.ts). */
export interface RunEvidence {
  claim: { id: string; text: string };
  /** The workflow, a step it executed, its job, or a Concept whose page it opened — and the version observed. */
  subject?: { kind: "step" | "workflow" | "job" | "concept"; name: string; version: string };
  /** `open` = an external check's question, still waiting on someone. */
  verdict: "supports" | "refutes" | "open";
  content?: string;
  question?: string;
  observedAt?: number;
  mode?: string;
  check?: string;
  checkVersion?: string;
  by?: string;
  run: ClaimRunRef;
}

export interface RunEvidenceResponse {
  enabled: boolean;
  workflow?: string;
  /** Newest run first; by step path within a run. */
  evidence: RunEvidence[];
  /** Set when the page is full: pass as `before` for older runs. */
  next?: string;
}

/** What the checks said about a workflow's runs. `limit` counts runs. */
export const getRunEvidence = (workflow: string, opts: { runId?: string; before?: string; limit?: number } = {}) => {
  const q = new URLSearchParams(Object.entries(opts).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])));
  return fetchJSON<RunEvidenceResponse>(`${workflowPath(workflow)}/evidence${q.size ? `?${q}` : ""}`);
};

// ── Automations (plans/automations.md) ─────────────────────────────────────
//
// A schedule that launches a workflow. Workflow-level metadata: creating,
// editing or pausing one never publishes a version. The trigger is a closed
// grammar (no cron); the SERVER owns the calendar math — the form asks
// `previewAutomation` for the sentence and the next fires.

export type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export type MonthDay = number | "last" | { nth: 1 | 2 | 3 | 4 | "last"; weekday: Day };

/** What the form sends. The server fills `tz` / `anchor` when omitted. */
export type TriggerDraft =
  | { every: "interval"; minutes: number; anchor?: string; on?: Day[]; between?: [string, string]; tz?: string }
  | { every: "day"; at: string[]; tz?: string }
  | { every: "week"; on: Day[]; at: string[]; tz?: string }
  | { every: "month"; day: MonthDay; at: string[]; tz?: string }
  | { every: "once"; at: string; tz?: string };
/** As stored: zone always present. */
export type Trigger = TriggerDraft & { type: "schedule"; tz: string };

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  input: Record<string, unknown>;
  /** The package that ships it (`schedules:` in its strut.yaml): when it
   *  runs, its name and its input are the package's, so an admin pauses or
   *  resumes it and nothing else. */
  package?: string;
  /** A secret's name: each fire runs once for each person who holds it as
   *  their own, as that person. */
  each?: string;
}

/** An automation plus what the server derives for display. */
export interface AutomationView extends Automation {
  workflow: string;
  /** The trigger as one plain sentence. */
  summary: string;
  /** ISO instant; null when paused or never again. */
  nextRunAt: string | null;
  lastRun: { runId: string; status: "running" | "success" | "error" | "cancelled" | "waiting"; startedAt: string } | null;
  /** Its previous run is still going — a fire now would be skipped. */
  running: boolean;
  /** Why the latest fire launched nothing. */
  lastFireError?: string;
  /** The person its fires run as: its workflow's owner, whose secrets they
   *  read and who pays. Absent when it has none. */
  runsAs?: string;
  /** Why a fire would launch nothing, said before one does: nobody to run as. */
  nobodyToRunAs?: string;
  /** With `each`: how many people hold the secret now. */
  people?: number;
}

export interface AutomationDraft {
  name: string;
  trigger: TriggerDraft;
  input?: Record<string, unknown>;
  enabled?: boolean;
}
export interface AutomationSaved {
  automation: AutomationView;
  next: string[];
}

const automationsPath = (workflow: string) => `${workflowPath(workflow)}/automations`;

export const listAutomations = (workflow?: string) =>
  fetchJSON<{ automations: AutomationView[] }>(`/automations${workflow ? `?workflow=${encodeURIComponent(workflow)}` : ""}`).then((r) => r.automations);
/** The trigger as a sentence + its next five fires. Writes nothing. */
export const previewAutomation = (trigger: TriggerDraft) =>
  fetchJSON<{ summary: string; next: string[] }>("/automations/preview", json("POST", { trigger }));
export const createAutomation = (workflow: string, draft: AutomationDraft) =>
  fetchJSON<AutomationSaved>(automationsPath(workflow), json("POST", draft));
export const updateAutomation = (workflow: string, id: string, patch: Partial<AutomationDraft>) =>
  fetchJSON<AutomationSaved>(`${automationsPath(workflow)}/${id}`, json("PATCH", patch));
export const deleteAutomation = (workflow: string, id: string) =>
  fetchJSON<{ id: string }>(`${automationsPath(workflow)}/${id}`, json("DELETE"));
/** Run now, off-schedule. */
export const fireAutomation = (workflow: string, id: string) =>
  fetchJSON<{ runId: string } | { runIds: string[] }>(`${automationsPath(workflow)}/${id}/fire`, json("POST"));

// ── Proposals (plans/proposals.md) ──────────────────────────────────────────
// A tool call a person approves before it runs: the record a gated agent
// tool wrote, and the decision that applies the step in code.

export type ProposalStatus = "pending" | "accepted" | "rejected" | "applied" | "failed";

export interface CardField {
  label: string;
  value: string;
  kind?: "text" | "code" | "markdown" | "ref" | "diff";
  danger?: boolean;
  /** Folded under "Details": a setting most people need not read. */
  detail?: boolean;
}

/** What a person decides on (src/proposal-card.ts, specs/API.md §12). */
export interface ProposalCard {
  v: 1;
  title: string;
  summary?: string;
  fields: CardField[];
  actions: { accept: string; reject: string };
  full: boolean;
}

export interface ProposalBrief {
  id: string;
  step: string;
  title: string;
  summary?: string;
  card?: ProposalCard;
  status: ProposalStatus;
  url: string;
  rationale?: string;
  createdAt: string;
  decidedAt?: string;
}

export interface Proposal extends Omit<ProposalBrief, "url" | "decidedAt"> {
  input: unknown;
  by: { workflow: string; runId: string; path: string; job?: string; session?: string; actor?: string; principal?: string };
  decision?: { action: "accept" | "reject"; by?: string; at: string; input?: unknown; reason?: string };
  result?: { output?: unknown; error?: string; cost?: number; at: string };
}

export const getRunProposals = (workflow: string, runId: string) =>
  fetchJSON<{ proposals: ProposalBrief[] }>(`${workflowPath(workflow)}/runs/${runId}/proposals`);

export const getProposals = (filter: { job?: string; session?: string; runId?: string; status?: ProposalStatus } = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(filter)) if (v !== undefined) q.set(k, v);
  const qs = q.toString();
  return fetchJSON<{ proposals: Proposal[] }>(`/proposals${qs ? `?${qs}` : ""}`);
};

export const getProposal = (id: string) => fetchJSON<Proposal>(`/proposals/${encodeURIComponent(id)}`);

/** Accept (the step runs now) or reject a proposal; the record after. */
export const decideProposal = (id: string, action: "accept" | "reject", reason?: string) =>
  fetchJSON<Proposal>(`/proposals/${encodeURIComponent(id)}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...(reason ? { reason } : {}) }),
  });

// ── Apps (plans/apps.md §7.2, §7.3) ────────────────────────────────────────
// A workspace APP: a front-end project over workflows, published as a
// versioned directory, rendered by strut's own UI as an MCP Apps host
// (components/AppHost.tsx over ./app-host). The document is a FILE of the
// version — `dist/index.html` under `/apps/:name/:version/files`, served
// like a run's artifacts: the listing mints the token, the file opens on it.

export interface AppGrants {
  workflows: string[];
  steps: string[];
  sqlite: boolean;
  automations: string[];
}

export interface AppManifest {
  title: string;
  description?: string;
  icon?: string;
  entry?: string;
  grants: AppGrants;
  data?: { graph?: { types: Record<string, unknown>; edges: unknown[] } };
}

/** `GET /apps`: one row per app. */
export interface AppListEntry {
  name: string;
  activeVersion: string;
  versions: string[];
  title: string;
  description?: string;
  icon?: string;
  grants: AppGrants;
  publisher?: string;
  owner?: string;
  /** Shown as a tab by a host that lists this workspace's apps (true only when set). */
  pinned?: boolean;
  /** The live release's id, only while the app is held (plans/app-releases.md). */
  live?: string;
  /** The live version's warnings in the last day (src/apps/monitor.ts): its
   *  pages cost the server too much. Absent when none. */
  warnings?: number;
  /** The peer the app lives on, for one listed through the read-through
   *  (`listPeerApps`; never on the wire). */
  peer?: string;
  /** The box's Workers app (src/apps/workers-app.ts), listed to an admin:
   *  what a waiting run's task opens in. */
  workers?: true;
}

/** A page version made live with the versions it locks (plans/app-releases.md). */
export interface AppRelease {
  id: string;
  version: string;
  createdAt: string;
  by?: string;
  lock: {
    workflows: Record<string, { version: string; hash?: string }>;
    steps: Record<string, { version: string; hash: string }>;
    floating?: string[];
  };
}

/** What the live release's lock names that has moved on since. */
export interface AppLockDrift {
  kind: "workflow" | "step";
  name: string;
  locked: string;
  current: string | null;
}

/** One client-side error the app's page reported (`app/report-error`). */
export interface AppError {
  at: string;
  version: string;
  message: string;
  stack?: string;
  componentStack?: string;
  actor?: string;
  runId: string;
}

/** `GET /apps/:name[?version=]`. */
export interface AppView {
  name: string;
  version: string;
  hash: string;
  manifest: AppManifest;
  active: string;
  versions: Record<string, { createdAt: string; hash: string }>;
  publisher?: string;
  owner?: string;
  dir: string;
  missing: boolean;
  files: string[];
  stale: boolean;
  inertGrants: string[];
  errors?: AppError[];
  /** What visitors' pages said went wrong, yesterday and today: for the
   *  app's owner and an admin. */
  visitorErrors?: string[];
}

// ── What an app's pages cost the server (src/apps/monitor.ts) ───────────────

export interface AppUsageTotals {
  calls: number;
  errors: number;
  bytes: number;
  ms: number;
}

/** One pattern the monitor caught, on the version that caused it. */
export interface AppWarning {
  kind: "fanout" | "repeat" | "volume" | "bytes" | "failing";
  version: string;
  type?: string;
  window: "10s" | "1m" | "1h";
  peak: number;
  distinct?: number;
  times: number;
  firstAt: string;
  lastAt: string;
  message: string;
  fix: string;
  example?: string;
  error?: string;
}

/** `GET /apps/:name/usage`: the last day, kept on disk across restarts. */
export interface AppUsage {
  app: string;
  /** The oldest minute the report holds; absent before the first call. */
  since?: string;
  lastCallAt?: string;
  hour: AppUsageTotals;
  day: AppUsageTotals;
  minutes: Array<{ at: string; calls: number; errors: number; bytes: number }>;
  types: Array<AppUsageTotals & { type: string }>;
  warnings: AppWarning[];
}

/** An app's usage, here or (`peer`) where it runs, through the read-through. */
export const getAppUsage = (name: string, peer?: string) =>
  fetchJSON<AppUsage>(`${peer ? peerBase(peer) : ""}/apps/${encodeURIComponent(name)}/usage`);

export const listApps = () => fetchJSON<{ apps: AppListEntry[] }>("/apps").then((r) => r.apps);

export const getApp = (name: string, version?: string) =>
  fetchJSON<AppView>(`/apps/${encodeURIComponent(name)}${version ? `?version=${encodeURIComponent(version)}` : ""}`);

/** `GET /apps/:name/versions`. */
export interface AppVersionsResponse {
  name: string;
  active: string;
  /** `source: "seed"`: strut makes this version live at every start (it cannot be held). */
  versions: Record<string, { createdAt: string; hash: string; source?: string; actor?: string; job?: string; runId?: string; publisher?: string; summary?: string }>;
  /** The live release's id, or `latest` while following. */
  live: string;
  releases: AppRelease[];
  behind: AppLockDrift[];
}

export const getAppVersions = (name: string) => fetchJSON<AppVersionsResponse>(`/apps/${encodeURIComponent(name)}/versions`);

/** What people open (`PUT /apps/:name/active`): `{ version: "vN" }` makes a
 *  release of it and holds the app there, `{ release: "rN" }` makes an
 *  earlier release live again, `{ version: "latest" }` follows the newest
 *  publish. Publishes nothing. */
export const setAppLive = (name: string, target: { version: string } | { release: string }) =>
  fetchJSON<{ ok: true; name: string; active: string; live: string }>(`/apps/${encodeURIComponent(name)}/active`, {
    method: "PUT",
    body: JSON.stringify(target),
  });

/** Show the app as a tab where this workspace's apps are listed, or stop (`PUT /apps/:name/pin`). */
export const setAppPinned = (name: string, pinned: boolean) =>
  fetchJSON<{ ok: true; name: string; pinned: boolean; live: string; release?: AppRelease }>(`/apps/${encodeURIComponent(name)}/pin`, {
    method: "PUT",
    body: JSON.stringify({ pinned }),
  });

/** One screenshot an app's `app.yaml` names (`GET /apps/:name/screenshots`). */
export interface AppScreenshotEntry {
  file: string;
  caption?: string;
}

/** A version's screenshots: the live one's unless `version` names another. */
export const getAppScreenshots = (name: string, version?: string) =>
  fetchJSON<{ name: string; version: string; screenshots: AppScreenshotEntry[] }>(
    `/apps/${encodeURIComponent(name)}/screenshots${version ? `?version=${encodeURIComponent(version)}` : ""}`,
  );

/** Save a new list (`PUT /apps/:name/screenshots`): a file the version has,
 *  or a new image's base64 bytes. Published as a new version on `version` —
 *  a draft when the app is held. */
export const saveAppScreenshots = (
  name: string,
  version: string,
  screenshots: Array<{ file: string; caption?: string } | { data: string; type: string; caption?: string }>,
) =>
  fetchJSON<{ ok: true; name: string; version: string; changed: boolean; live: boolean; liveVersion?: string }>(`/apps/${encodeURIComponent(name)}/screenshots`, {
    method: "PUT",
    body: JSON.stringify({ version, screenshots }),
  });

/** Look at a version as a person opening it sees it, and hand back the shot (`POST /apps/:name/screenshots/take`). */
export const takeAppScreenshot = (name: string, opts: { version?: string; viewport?: { width: number; height: number } }) =>
  fetchJSON<{ type: string; data: string; bytes: number; width: number; height: number }>(`/apps/${encodeURIComponent(name)}/screenshots/take`, {
    method: "POST",
    body: JSON.stringify(opts),
  });

export const deleteApp = (name: string) =>
  fetchJSON<{ ok: true; name: string }>(`/apps/${encodeURIComponent(name)}`, { method: "DELETE" });

/** A ticket for an app's channel socket (`POST /apps/:name/channel-ticket`,
 *  plans/app-channels.md §2): what this host opens `GET /channels` with,
 *  for the signed-in viewer and the version on screen. A peer's app names
 *  its peer: this strut relays the socket there (§4). */
export const channelTicket = (name: string, version: string, peer?: string) =>
  fetchJSON<{ ticket: string; exp: number }>(`/apps/${encodeURIComponent(name)}/channel-ticket`, {
    method: "POST",
    body: JSON.stringify({ version, ...(peer ? { peer } : {}) }),
  });

/** The channel socket's URL on this origin and mount, with a ticket — never
 *  the key, which a URL must not carry — and, coming back after a drop, the
 *  client id the last socket had. */
export function channelSocketUrl(ticket: string, client?: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${proto}//${location.host}${BASE}/channels`);
  url.searchParams.set("ticket", ticket);
  if (client) url.searchParams.set("client", client);
  return url.toString();
}

// ── A peer's apps (plans/apps.md §7.4) ──────────────────────────────────────
// An app that lives on a PEER, hosted here: this strut's read-through reads
// its list, files and document with the token on file for the peer (a
// person's), and relays its page's tools/call to the peer's `/mcp`. A peer
// is a path prefix; everything else is the same as for an app here.

/** `GET /peers`: the struts this one may call, never a token. */
export interface PeerEntry {
  id: string;
  baseUrl: string;
  label?: string;
  description?: string;
}

export const listPeers = () => fetchJSON<{ peers: PeerEntry[] }>("/peers").then((r) => r.peers);

/** The path prefix that reaches a peer through this strut's read-through. */
export const peerBase = (peer: string) => `/peers/${encodeURIComponent(peer)}`;

/** A peer's apps, through the read-through, each tagged with the peer. */
export const listPeerApps = (peer: string) =>
  fetchJSON<{ apps: AppListEntry[] }>(`${peerBase(peer)}/apps`).then((r) => r.apps.map((a) => ({ ...a, peer })));

/** The scope a version's files are listed and read under — what
 *  `useFileScope` takes, and what `appDocumentPath` is inside — here, or on
 *  `peer` through the read-through. */
export function appFilesScope(name: string, version: string, peer?: string): string {
  return `${peer ? peerBase(peer) : ""}/apps/${encodeURIComponent(name)}/${version}/files`;
}

/** The version's document, inside its scope. */
export function appDocumentPath(name: string, version: string, peer?: string): string {
  return `${appFilesScope(name, version, peer)}/dist/index.html`;
}

/** What a version's `dist/build.json` tells a host (src/apps/build.ts
 *  `BuildInfo`): its title, the wallet connection it requests
 *  (specs/WALLET.md §5.1) and the browser features its frame is granted
 *  (`permissions`, ./frame-permissions). Read with the scope's token, here
 *  and through a peer's read-through; null when the version has none or it
 *  cannot be read — a frame then gets what every app gets. */
export interface AppBuildInfo {
  title?: string;
  builtAt?: string;
  hash?: string;
  imports?: Array<{ name: string; version: string; hash: string }>;
  wallet?: ConnectionRequest;
  account?: { corner?: string; style?: string };
  permissions?: string[];
  /** The hosts its pictures may come from (`csp.resourceDomains`): this
   *  page loads one for it when asked (./host-images). */
  resourceDomains?: string[];
}
export async function fetchAppBuildInfo(
  name: string, version: string, token: string, peer?: string,
): Promise<AppBuildInfo | null> {
  try {
    const res = await apiFetch(`${appFilesScope(name, version, peer)}/dist/build.json${token ? `?t=${encodeURIComponent(token)}` : ""}`, { cache: "no-cache" });
    return res.ok ? ((await res.json()) as AppBuildInfo) : null;
  } catch {
    return null;
  }
}

/** The document's bytes, read with the scope's token (`?t=`) — the server
 *  writes the app's identity into the page as it serves it under the token
 *  — else with the UI's own credential. The caller frames the TEXT as a
 *  sandboxed frame's srcdoc: the page runs in an opaque origin, never on
 *  this one. */
export async function fetchAppDocument(name: string, version: string, token: string, peer?: string): Promise<string> {
  const path = appDocumentPath(name, version, peer);
  // `no-cache`: the browser's copy, once the server says it is current (a
  // 304 against its ETag) — reopening an app downloads nothing.
  const res = await apiFetch(`${path}${token ? `?t=${encodeURIComponent(token)}` : ""}`, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

/** The style variables strut's brand sets for each theme (`GET /brand`,
 *  src/brand.ts): MCP Apps standard names, handed to every hosted page; and
 *  `scheme`, the one theme every page is shown in when the brand holds it. */
export type BrandStyles = Record<"light" | "dark", { variables: Record<string, string> }> & { scheme?: "light" | "dark" };

const brandOnce = new Map<string, Promise<BrandStyles | null>>();

function baseAppName(app?: string): string {
  if (!app) return "";
  const at = app.indexOf("@");
  return (at === -1 ? app : app.slice(0, at)).trim();
}

/** The brand a hosted app is shown in, read once per app on this page: it
 *  changes rarely, and the next load picks a change up. A visitor's page
 *  reads the look alone, with no credential (`GET /public/brand?app=`).
 *  Null when none is set, the app opted out, or it cannot be read: an app
 *  is shown unbranded, never held up. */
export function getBrandStyles(visitor = false, app?: string): Promise<BrandStyles | null> {
  const base = baseAppName(app);
  const key = `${visitor ? "visitor" : "member"}:${base}`;
  let pending = brandOnce.get(key);
  if (!pending) {
    const path = visitor ? "/public/brand" : "/brand";
    const query = base ? `?app=${encodeURIComponent(base)}` : "";
    pending = apiFetch(`${path}${query}`)
      .then(async (res) => (res.ok ? ((await res.json()) as { styles: BrandStyles | null }).styles : null))
      .catch(() => null);
    brandOnce.set(key, pending);
  }
  return pending;
}

// ── Packages (plans/marketplace.md §12.1, §13; specs/API.md §16) ────────────
// Publishing is a person's act: the builder edits, a person releases. A
// package's name rides in a body, never a path; a channel is one segment.

/** What a package needs of the strut that installs it, as its strut.yaml says. */
export interface PackageRequires {
  secrets?: string[];
  optional?: string[];
  /** Its steps read the person's token for a repository's host themselves. */
  git?: true;
  /** Its steps record what people earn here (`ctx.services.pay`). */
  pay?: true;
  /** Its steps invite people to its pages (`ctx.services.invites`). */
  invites?: true;
  /** Its steps send messages as Support. */
  sphinx?: true;
  binaries?: string[];
  runtimes?: Array<{ name: string; image?: string; binaries?: string[] }>;
  packages?: Array<{ package: string; digest: string; source: string }>;
}

export interface CatalogRelease {
  version: string;
  digest: string;
  urls?: string[];
  license?: string;
  requires?: PackageRequires;
  /** Withdrawn, with the reason. */
  yanked?: string;
}

/** `GET /packages/catalog`: the sealed card of what this strut publishes. */
export interface Catalog {
  v: number;
  key: string;
  /** Microseconds at signing. */
  seq: number;
  /** Each package's releases, newest first. */
  packages: Record<string, { description?: string; releases: CatalogRelease[] }>;
  /** Channel → package → the digest that channel holds. */
  channels?: Record<string, Record<string, string>>;
  /** On the fleet catalog: the publisher's PUBLIC key (§13, "One publisher, two keys"). */
  public?: string;
  sig: string;
}

/** This strut's catalog; null before its first publish (a 404). */
export async function getCatalog(): Promise<Catalog | null> {
  const res = await apiFetch("/packages/catalog", { cache: "no-cache" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<Catalog>;
}

/** `GET /publisher`: the key subscribers follow, and the publisher's NAME —
 *  the first segment of every package published here (plans/packages-ux.md
 *  §2); null before a key is minted. */
export interface PublisherInfo {
  /** The FLEET key: what a subscribing strut follows. */
  key: string;
  name?: string;
  host: "self";
  createdAt: string;
  /** The PUBLIC key, once a channel was made public or this server asked an
   *  index to list it: what the world will follow. */
  public?: string;
  /** The channels in the public catalog; every other channel is the fleet's alone. */
  publicChannels: string[];
}

/** A load test on this box (src/tests.ts `TestRecord`, specs/API.md §8.4). */
export interface LoadTest {
  id: string;
  by: string;
  address?: string;
  /** ISO time it ends. */
  until: string;
  createdAt: string;
  people: string[];
}

/** `GET /tests`: the load tests on this box, live or ended; null when it is
 *  refused (an admin's read). Any other failure throws. */
export async function listTests(): Promise<LoadTest[] | null> {
  const res = await apiFetch("/tests");
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`GET /tests: ${res.status}`);
  return ((await res.json()) as { tests: LoadTest[] }).tests;
}

export async function getPublisher(): Promise<PublisherInfo | null> {
  const res = await apiFetch("/publisher");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<PublisherInfo>;
}

/** `PUT /publisher { name }`: set the publisher's name, `[a-z][a-z0-9-]*`.
 *  Mints the key first when there is none. */
export const setPublisherName = (name: string) =>
  fetchJSON<PublisherInfo>("/publisher", { method: "PUT", body: JSON.stringify({ name }) });

export interface PublishRequest {
  package: string;
  version: string;
  description?: string;
  /** By the names they have here (bare), each with everything it can
   *  execute (plans/packages-ux.md §3). */
  workflows: string[];
  apps?: string[];
  /** Concept pages, each with the pages under it. */
  concepts?: string[];
  /** Concept pages alone, without the pages under them. */
  conceptsAlone?: string[];
  /** Graph types, each with its parents and the edges among them. */
  types?: string[];
  channel?: string;
  /** With a channel: mark it public first (private → public only). */
  public?: boolean;
}

/** `POST /packages/build { …, dryRun: true }`: what a build of these picks
 *  would carry, refused the way a publish would be, nothing kept. */
export interface BuildPreview {
  package: string;
  version: string;
  digest: string;
  files: string[];
  requires: PackageRequires;
  warnings: string[];
  /** What the closure reaches that the installing strut must already
   *  have: a seed of this strut's host, a service's item (never strut's
   *  own). Each is also a warning. */
  leftToInstaller?: Array<{ kind: "workflow" | "step" | "app"; name: string; publisher?: string }>;
  /** Graph types and Concept roots the workflows' runs wrote and read, not
   *  in the package yet: what the page offers to add. */
  suggested?: { types: string[]; concepts: string[] };
}
export const previewPackage = (req: Omit<PublishRequest, "channel">) =>
  fetchJSON<BuildPreview>("/packages/build", { method: "POST", body: JSON.stringify({ ...req, dryRun: true }) });

/** A request that never got an answer — the connection dropped, a proxy cut
 *  it — says so, in place of the browser's bare "Failed to fetch". */
const reachable = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (err) {
    if (err instanceof TypeError) throw new Error(`${what}: the server did not answer (${err.message}). A long build keeps going on the server; try again in a moment.`);
    throw err;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `POST /packages/export` answers at once with a record, `GET
 *  /packages/export/:id` follows the build, and the file is the archive
 *  route's `format=zip`: a big app's build takes minutes, and no request
 *  waits that long. The browser saves the zip. `onWait` hears the seconds
 *  gone by. */
export interface PackageExport {
  id: string;
  status: "running" | "done" | "failed";
  package?: string;
  version?: string;
  digest?: string;
  warnings?: number;
  error?: string;
}
export async function exportPackage(req: Omit<PublishRequest, "channel" | "public">, onWait?: (seconds: number) => void): Promise<void> {
  const started = Date.now();
  let rec = await reachable("export", () => fetchJSON<{ export: PackageExport }>("/packages/export", { method: "POST", body: JSON.stringify(req) })).then((r) => r.export);
  while (rec.status === "running") {
    await sleep(1500);
    onWait?.(Math.round((Date.now() - started) / 1000));
    // A poll that fails is one request lost, not the build: ask again.
    rec = await fetchJSON<{ export: PackageExport }>(`/packages/export/${encodeURIComponent(rec.id)}`).then((r) => r.export, (err) => (err instanceof TypeError ? rec : Promise.reject(err)));
  }
  if (rec.status === "failed" || !rec.digest) throw new Error(rec.error ?? "the export failed");
  const res = await reachable("download", () => apiFetch(`/packages/${req.package}/archive?digest=${encodeURIComponent(rec.digest!)}&format=zip`));
  if (!res.ok) throw new Error(`download: ${res.status} ${res.statusText}`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `${req.package.replace("/", "-")}-${req.version}.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** `POST /packages/import`: an exported .zip read as a package, and what it
 *  holds said back — nothing installed. */
export interface ImportPreview {
  package: string;
  version: string;
  digest: string;
  description: string | null;
  items: Array<{ kind: "workflow" | "step" | "app" | "concept" | "type"; name: string }>;
  requires: PackageRequires;
}
const importZip = async (file: Blob, query: string) => {
  const res = await reachable("import", () => apiFetch(`/packages/import${query}`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: file }));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`);
  return body;
};
export const previewImport = (file: Blob) => importZip(file, "") as Promise<ImportPreview>;
/** The same file installed (`?install=true`): the install's record at once,
 *  to follow with `getPackageInstall`. */
export const installImport = (file: Blob) => importZip(file, "?install=true").then((r: { install: PackageInstallState }) => r.install);

/** `GET /packages/:publisher/:name/items?digest=`: what a release holds,
 *  each item by its name inside the package. */
export interface PackageItems {
  package: string;
  version: string;
  digest: string;
  /** `alone`: a Concept page the release carried without the pages it has here. */
  items: Array<{ kind: "workflow" | "step" | "app" | "concept" | "type"; name: string; alone?: true }>;
}
export const getPackageItems = (pkg: string, digest: string) =>
  fetchJSON<PackageItems>(`/packages/${pkg.split("/").map(encodeURIComponent).join("/")}/items?digest=${encodeURIComponent(digest)}`);

export interface PublishResult {
  package: string;
  version: string;
  digest: string;
  files: string[];
  requires: PackageRequires;
  warnings: string[];
  channel?: string;
  catalog: { key: string; seq: number; digest: string };
}

/** Build a package from this workspace, add it to the catalog and move the
 *  channel to it; every peer on file is pinged. A refusal is the server's
 *  `package_build_refused: …`, naming every problem. */
export const publishPackage = (req: PublishRequest) =>
  fetchJSON<PublishResult>("/packages/publish", { method: "POST", body: JSON.stringify(req) });

// ── Repos (plans/app-repos.md §3; src/packages/repos.ts) ──────────────────

/** An item of a repo's package: a workflow, step or app by its name here, a Concept by its page's name. */
export interface RepoItem {
  kind: "workflow" | "step" | "app" | "concept";
  name: string;
}

/** `GET /packages/repos`: a package this strut works on as a git checkout. */
export interface RepoInfo {
  package: string;
  url: string;
  /** The branch it follows: what Pull merges, and a straight Commit pushes to. */
  branch: string;
  path?: string;
  ref: string;
  /** The commit last installed. */
  commit: string;
  digest: string;
  openedAt: string;
  by?: string;
  /** The repository this one is a GitHub fork of (`owner/name`): where a Commit's pull request goes. */
  forkOf?: string;
  /** Create repo's bare originals, offered for retirement. */
  originals?: RepoItem[];
  /** A pull's merge waits on a conflict (the commit holding the edits). */
  merge?: string;
  /** The commit message the agents who made the edits saved: Commit starts from it. */
  message?: string;
  workdir: string;
  /** `commit` is on the followed branch, as this strut last fetched it; absent when git cannot tell. */
  onBranch?: boolean;
  /** When not: a branch of the remote that holds it (a Commit's new branch). */
  pushedTo?: string;
  /** New here: added under the package's prefix, not in the commit yet. */
  added: RepoItem[];
  /** Edited here since the commit installed. */
  forked: RepoItem[];
  /** Deleted here since the commit installed. */
  deleted: RepoItem[];
  /** Files a pull's merge left in conflict. */
  conflict?: string[];
}

export interface RepoDiff {
  files: Array<{ path: string; status: "added" | "modified" | "deleted" }>;
  stat: string;
  patch: string;
  truncated?: boolean;
}

export interface RepoCommitResult {
  package: string;
  committed: boolean;
  commit: string;
  branch?: string;
  pushed?: boolean;
  pr?: { url: string; number: number; created: boolean };
  prSkipped?: string;
  diff: RepoDiff;
  stamped: RepoItem[];
}

export interface RepoPullResult {
  package: string;
  commit: string;
  local?: string;
  conflict?: string[];
  error?: string;
}

const repoPath = (pkg: string) => `/packages/repos/${pkg.split("/").map(encodeURIComponent).join("/")}`;

export const listRepos = () => fetchJSON<{ repos: RepoInfo[] }>("/packages/repos").then((r) => r.repos);

export const openRepo = (req: { url: string; ref?: string; path?: string }) =>
  fetchJSON<RepoInfo>("/packages/repos", { method: "POST", body: JSON.stringify(req) });

/** `POST /packages/repos/create`: the picks built and pushed as the first
 *  commit of an EMPTY remote, then opened. */
export const createRepo = (req: Omit<PublishRequest, "channel" | "public"> & { url: string; branch?: string; path?: string }) =>
  fetchJSON<RepoInfo & { originals: RepoItem[] }>("/packages/repos/create", { method: "POST", body: JSON.stringify(req) });

/** What a Commit would push: the workspace's edits written into the working copy, staged. */
export const repoDiff = (pkg: string) => fetchJSON<RepoDiff>(`${repoPath(pkg)}/diff`);

export const commitRepo = (pkg: string, req: { message: string; branch?: string; pr?: boolean }) =>
  fetchJSON<RepoCommitResult>(`${repoPath(pkg)}/commit`, { method: "POST", body: JSON.stringify(req) });

/** `POST …/pull`: a conflict is an answer too (409, with the files). */
export async function pullRepo(pkg: string): Promise<RepoPullResult> {
  const res = await apiFetch(`${repoPath(pkg)}/pull`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const body = (await res.json().catch(() => ({}))) as RepoPullResult & { error?: string };
  if (res.ok || (res.status === 409 && body.conflict)) return body;
  throw new Error(body.error ?? `${res.status} ${res.statusText}`);
}

export const retireRepoOriginals = (pkg: string, items: RepoItem[]) =>
  fetchJSON<{ retired: RepoItem[]; failed: Array<RepoItem & { error: string }> }>(`${repoPath(pkg)}/retire`, { method: "POST", body: JSON.stringify({ items }) });

export const closeRepo = (pkg: string) => fetchJSON<{ ok: true }>(repoPath(pkg), { method: "DELETE" });

/** A GitHub fork of a repository that the person's token can push to. */
export interface RepoFork {
  name: string;
  url: string;
  path?: string;
}

/** `GET /packages/repos/forks`: the forks of a repository (or of the `git+`
 *  ref a package is installed from) the person can push to. */
export const listRepoForks = (url: string) => fetchJSON<{ forks: RepoFork[] }>(`/packages/repos/forks?url=${encodeURIComponent(url)}`).then((r) => r.forks);

/** `POST /packages/repos/adopt`: MOVE TO A REPO — an installed package opened
 *  in place in a repository (its own, a fork of it, or an empty one), its
 *  edits here kept as the repo's pending edits. */
export const moveToRepo = (req: { package: string; url: string; ref?: string; path?: string }) =>
  fetchJSON<RepoInfo & { seeded: boolean }>("/packages/repos/adopt", { method: "POST", body: JSON.stringify(req) });

/** Point `channel` at one of a package's releases (a rollback is moving it
 *  back), or with `digest: null` take the package out — every strut that
 *  follows the channel then uninstalls it. `public: true` marks the channel
 *  public first — **Make public** is this on the channel `public` — and the
 *  release is listed in the public catalog, sealed by the public key, for
 *  anyone; a public channel never goes private. */
export const moveChannel = (channel: string, pkg: string, digest: string | null, opts: { public?: boolean } = {}) =>
  fetchJSON<{ channel: string; package: string; digest: string | null; public: boolean }>(`/packages/channels/${encodeURIComponent(channel)}`, {
    method: "PUT",
    body: JSON.stringify({ package: pkg, digest, ...(opts.public !== undefined ? { public: opts.public } : {}) }),
  });

/** The channel **Make public** puts a release on. */
export const PUBLIC_CHANNEL = "public";

/** `GET /packages`: what is installed here, folded from the workspace. */
export interface InstalledPackage {
  package: string;
  version?: string;
  digest?: string;
  source?: { ref: string };
  secrets?: string[];
  /** What it requires that this server lacks: secrets with no value,
   *  binaries not on PATH, runtimes. `binaries` and `runtimes` are absent
   *  when the cache no longer holds its strut.yaml. */
  missing?: { secrets: string[]; binaries?: string[]; runtimes?: string[] };
  /** A person's install, or the distro's (a subscription). */
  door?: "install" | "distro" | "repo";
  items: Array<{
    kind: "workflow" | "step" | "app" | "concept";
    name: string;
    helper?: true;
    installed?: string;
    active?: string;
    /** A fork: the active version is not the installed one. */
    modified?: boolean;
  }>;
  /** A team's package: followed from another server's `main`, which its
   *  people push to. `changes`: what is edited, made and set aside here. */
  team?: { peer: string; subscription: string };
  changes?: PackageChange[];
}

/** One change here to a team's package (src/packages/pushes.ts). */
export interface PackageChange {
  kind: "workflow" | "step" | "app" | "concept";
  name: string;
  /** `set-aside`: the team changed the item, and the edit here is in its history. */
  change: "edited" | "new" | "set-aside";
  /** The edit stays when the team changes the item. */
  locked?: true;
  /** A locked edit the team has since changed: pushing it replaces theirs. */
  replaces?: true;
  /** `set-aside`: the edit's version in the item's history. */
  version?: string;
  at?: string;
}

/** Lock an edit of a team's package here, or unlock it. */
export const lockPackageItem = (pkg: string, item: { kind: string; name: string }, locked: boolean) =>
  fetchJSON<{ package: string; items: PackageChange[] }>(`/packages/${pkg.split("/").map(encodeURIComponent).join("/")}/lock`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...item, locked }),
  });

export const listInstalledPackages = () =>
  fetchJSON<{ packages: InstalledPackage[] }>("/packages").then((r) => r.packages);

/** `POST /packages/install`: `ref` is `file:`, `pk:` (with `url`), or a bare
 *  name (`acme/linear`) looked up in the indexes this strut follows — the
 *  first whose card lists its publisher, or the one `index` names. */
export const installPackage = (ref: string, opts: { index?: string; digest?: string; url?: string } = {}) =>
  fetchJSON<{ package: string; digest: string; missing: { secrets: string[]; binaries: string[]; runtimes: string[] }; warnings: string[] }>("/packages/install", {
    method: "POST",
    body: JSON.stringify({ ref, ...opts }),
  });

/** An install as it goes (`GET /packages/installs/:id`, src/packages/progress.ts). */
export interface PackageInstallState {
  id: string;
  ref: string;
  door: "install" | "distro" | "repo";
  actor?: string;
  status: "queued" | "running" | "done" | "failed";
  phase: string;
  package?: string;
  done?: number;
  total?: number;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  result?: Awaited<ReturnType<typeof installPackage>>;
  error?: string;
}

/** `POST /packages/install { wait: false }`: the install's record at once,
 *  to follow with `getPackageInstall`. */
export const startPackageInstall = (ref: string, opts: { index?: string; digest?: string; url?: string } = {}) =>
  fetchJSON<{ install: PackageInstallState }>("/packages/install", {
    method: "POST",
    body: JSON.stringify({ ref, ...opts, wait: false }),
  }).then((r) => r.install);

/** `GET /packages/installs/:id`. */
export const getPackageInstall = (id: string) => fetchJSON<PackageInstallState>(`/packages/installs/${encodeURIComponent(id)}`);

/** `GET /packages/installs`: every install as it goes, whichever door, and those that ended in the last hour. */
export const listPackageInstalls = () => fetchJSON<{ installs: PackageInstallState[] }>("/packages/installs").then((r) => r.installs);

/** `GET /packages/indexes`: the indexes this strut follows, each with its last read. */
export interface PackageIndexInfo {
  id: string;
  key: string;
  urls: string[];
  label?: string;
  read?: { seq: number; digest: string; at: string; url: string; publishers: number };
  error?: string;
}

export const listPackageIndexes = () =>
  fetchJSON<{ indexes: PackageIndexInfo[] }>("/packages/indexes").then((r) => r.indexes);

/** `GET /packages/search?q=`: the indexes' packages (unsigned — installing
 *  one goes by its name, through the index's card) and what each peer keeps
 *  on its latest (its catalog). */
export interface PackageSearch {
  packages: Array<{ package: string; publisher: string; key: string; version: string; digest: string; description?: string; license?: string; index: string; detail?: DetailSummary }>;
  peers: Array<{ peer: string; package: string; version: string; digest: string; description?: string }>;
  errors: Array<{ index?: string; peer?: string; error: string }>;
}

export const searchPackages = (q: string, limit = 30) =>
  fetchJSON<PackageSearch>(`/packages/search?q=${encodeURIComponent(q)}&limit=${limit}`);

/** `GET /packages/subscriptions`: the catalogs and git branches this strut
 *  follows. Never a token. */
export interface SubscriptionInfo {
  id: string;
  /** A catalog's: the publisher's key, the strut serving it (`url`, or the
   *  peer on file here whose record says where), the channel, and the one
   *  package it follows when it names one. */
  key?: string;
  url?: string;
  peer?: string;
  channel?: string;
  package?: string;
  token?: boolean;
  /** A git branch's: the `git+` ref and the NAME of the secret that serves
   *  its host, which it is read with (none: read with no token). */
  ref?: string;
  tokenSecret?: string;
  accepted?: { seq: number; digest: string; at: string };
  /** A catalog's `seq`, or a branch's ref and the commit it was last at;
   *  a bundle's name, version and the refs it lists (`bundle`). */
  applied?: {
    seq?: number;
    ref?: string;
    commit?: string;
    digest: string;
    at: string;
    packages: Array<{ package: string; version: string; digest: string }>;
    bundle?: { package: string; version: string; refs: string[] };
  };
  checkedAt?: string;
  /** What stopped the last sync: this strut stays on the release it applied last. */
  error?: string;
  /** The secrets a package of it waits for before it goes in. */
  waiting?: { secrets: string[] };
  /** What is left out for a package that is here: one another subscription
   *  holds (`by`: `subscription:<id>`), or that came from somewhere else.
   *  `for`: what needs another build of it. */
  held?: Array<{ package: string; by: string; for?: string }>;
  warnings?: string[];
  /** Each package it installed, and the items edited here since (a bundle's: every part's). */
  packages: Array<{ package: string; version?: string; digest?: string; diverged: string[] }>;
  /** A bundle's: each package it lists, reported as a subscription to that ref alone. */
  parts?: SubscriptionInfo[];
}

export const listSubscriptions = () =>
  fetchJSON<{ subscriptions: SubscriptionInfo[] }>("/packages/subscriptions").then((r) => r.subscriptions);

/** `PUT /packages/indexes/:id`: follow an index — from the store's link,
 *  or by hand. The first read happens at once; a wrong key or URL shows as
 *  `error` on the answer. */
export const followPackageIndex = (id: string, body: { key: string; urls: string[]; label?: string }) =>
  fetchJSON<PackageIndexInfo>(`/packages/indexes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) });

// ── Listing (plans/index-listing.md) ───────────────────────────────────────
//
// The publisher's side: this strut asks an index it follows to list its
// name, with a request sealed by its PUBLIC key (`/publisher/listings`).
// The index's side: the requests that wait for its operator
// (`/index/requests`, only on a strut with the index role) and its rows.

/** One followed index as the Packages tab draws its line. */
export interface ListingLine {
  index: string;
  label?: string;
  indexKey: string;
  /** Where requests go; absent when the card is a file no index strut serves. */
  requests?: string;
  /** Our name with our public key on the index's signed card, read now. */
  listed: boolean;
  row?: { key: string; urls: string[]; description?: string; url?: string };
  /** Another key holds our name there. */
  heldBy?: string;
  /** The live row under our name: the store shows this server's public view. */
  live?: { url: string; description?: string };
  cardError?: string;
  asked?: { status: "listed" | "pending" | "removed" | "refused" | "error"; reason?: string; base?: string; description?: string; url?: string; live?: boolean; at: string };
}

export const listListings = () => fetchJSON<{ listings: ListingLine[] }>("/publisher/listings").then((r) => r.listings);

/** `POST /publisher/listings`: ask a followed index for this strut's name.
 *  The answer: listed at once, or waiting for its operator (`reason`). */
export const askListing = (body: { index: string; base: string; description?: string; url?: string; live?: boolean }) =>
  fetchJSON<{ status: "listed" | "pending"; reason?: string }>("/publisher/listings", { method: "POST", body: JSON.stringify(body) });

/** `DELETE /publisher/listings/:index`: take this strut's row (or its waiting request) off the index. */
export const withdrawListing = (index: string) =>
  fetchJSON<{ status: "removed" }>(`/publisher/listings/${encodeURIComponent(index)}`, { method: "DELETE" });

/** A listing request waiting for this index's operator. */
export interface PendingListing {
  id: string;
  prefix: string;
  key: string;
  /** Where the server is, and its host: none for a kept listing. */
  base?: string;
  host?: string;
  /** A kept listing (plans/store-keeps-the-file.md): this index keeps what the publisher sends. */
  keep?: true;
  reason: "host" | "second name" | "same host" | "move" | "takeover" | "live row";
  description?: string;
  url?: string;
  live?: boolean;
  receivedAt: string;
  /** What the index read at the base; none for a kept listing. */
  catalog?: { seq: number; digest: string; packages: string[] };
  /** What the server's public view showed, when the name is used by the view alone. */
  view?: { apps: number; workflows: number; steps: number; concepts: number; runnable: number };
  heldBy?: string;
  from?: string;
}

export interface IndexRequests {
  pending: PendingListing[];
  refused: Array<{ prefix: string; key: string; host?: string; reason: string; at: string; by?: string }>;
  autoHosts: string[];
}

/** `GET /index/requests`; null when this strut is no index. */
export async function listIndexRequests(): Promise<IndexRequests | null> {
  const res = await apiFetch("/index/requests");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<IndexRequests>;
}

export const approveIndexRequest = (id: string) =>
  fetchJSON<unknown>(`/index/requests/${encodeURIComponent(id)}/approve`, { method: "POST", body: "{}" });

export const refuseIndexRequest = (id: string, reason: string) =>
  fetchJSON<unknown>(`/index/requests/${encodeURIComponent(id)}/refuse`, { method: "POST", body: JSON.stringify({ reason }) });

/** `GET /index`: the rows and their crawl; null before the first row mints the key. */
export interface IndexOperatorInfo {
  key: string;
  urls: string[];
  publishers: Record<string, { key: string; urls: string[]; description?: string; url?: string; repos?: Record<string, string> }>;
  crawled: Array<{ prefix: string; key: string; accepted?: { seq: number; digest: string; at: string; url: string }; checkedAt?: string; error?: string; packages?: number }>;
  live: Record<string, { url: string; description?: string }>;
  /** The kept store: a key's space, and the bytes each kept key's tars use. */
  kept?: { limit: number; used: Record<string, number> };
}

export async function getIndexInfo(): Promise<IndexOperatorInfo | null> {
  const res = await apiFetch("/index");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<IndexOperatorInfo>;
}

/** `PUT /index/:prefix`: list a publisher by hand (the first row mints the index key). */
export const setIndexRow = (prefix: string, row: { key: string; urls: string[]; description?: string; url?: string }) =>
  fetchJSON<IndexOperatorInfo>(`/index/${encodeURIComponent(prefix)}`, { method: "PUT", body: JSON.stringify(row) });

export const removeIndexRow = (prefix: string) => fetchJSON<unknown>(`/index/${encodeURIComponent(prefix)}`, { method: "DELETE" });

// ── Reports and takedowns (plans/store-keeps-the-file.md, item 2) ─────────

/** A report waiting for the store's owner: a package, the release seen, why. */
export interface IndexReport {
  id: string;
  package: string;
  key: string;
  digest?: string;
  reason: string;
  at: string;
}

/** What the owner took down: a publisher (its key alone), a package, or a release. */
export interface IndexTakedown {
  key: string;
  package?: string;
  digest?: string;
  reason: string;
  at: string;
  by?: string;
  /** When its kept files are deleted, and when they were. */
  until: string;
  deletedAt?: string;
}

export interface IndexReports {
  reports: IndexReport[];
  takedowns: IndexTakedown[];
  days: number;
}

/** `GET /index/reports`; null when this strut is no index. */
export async function listIndexReports(): Promise<IndexReports | null> {
  const res = await apiFetch("/index/reports");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<IndexReports>;
}

export const dismissIndexReport = (id: string) => fetchJSON<unknown>(`/index/reports/${encodeURIComponent(id)}`, { method: "DELETE" });

/** `POST /index/kept/:key/takedown`: no package for the whole publisher, a digest for one release. */
export const takeDownOnIndex = (key: string, body: { package?: string; digest?: string; reason: string }) =>
  fetchJSON<IndexTakedown>(`/index/kept/${encodeURIComponent(key)}/takedown`, { method: "POST", body: JSON.stringify(body) });

export const restoreOnIndex = (key: string, body: { package?: string; digest?: string }) =>
  fetchJSON<IndexTakedown>(`/index/kept/${encodeURIComponent(key)}/restore`, { method: "POST", body: JSON.stringify(body) });

// ── The store front (plans/marketplace.md §7; src/packages/index.ts) ───────
//
// What an INDEX strut serves to anyone, with no credential: its signed card,
// the packages across the publishers it lists — each with what its archive
// holds, read at the crawl (src/packages/detail.ts) — and the Concept pages
// across them. Derived and unsigned: a strut that installs re-verifies
// against the publisher. The shapes mirror the server's.

export interface PackageCan {
  spends: boolean;
  acts: boolean;
  code: boolean;
}
/** An app's screenshot in a package (app.yaml `screenshots`): its path in
 *  the package, served by `storeScreenshotUrl`. */
export interface AppScreenshot {
  path: string;
  caption?: string;
}
export interface AppDetail {
  name: string;
  title: string;
  description?: string;
  icon?: string;
  screenshots?: AppScreenshot[];
  grants: { workflows: string[]; steps: string[]; automations?: string[] };
  can: PackageCan;
  files: number;
}
export interface WorkflowDetail {
  name: string;
  description?: string;
  inputs: Array<{ name: string; type: string; required: boolean; description?: string; default?: unknown }>;
  steps: string[];
  grants: string[];
  can: PackageCan;
  secrets: string[];
  peer?: true | "person";
  sealed?: true;
  claims?: number;
  /** When strut runs it on its own: the package's `schedules:` on it, as sentences. */
  schedules?: string[];
  /** The most one run of it may spend, in dollars (`maxRunCostUsd:`). */
  maxRunCostUsd?: number;
  error?: string;
}
export interface StepDetail {
  name: string;
  helper?: true;
  description?: string;
  effect?: "read" | "write";
  secrets: string[];
  lint: string[];
  bytes: number;
  claims?: number;
}
export interface ConceptDetail {
  name: string;
  description?: string;
  /** Every parent, by name. */
  parents?: string[];
  docs?: string;
}
export interface PackageDetail {
  digest: string;
  version: string;
  derivedAt: string;
  readme?: string;
  apps: AppDetail[];
  workflows: WorkflowDetail[];
  steps: StepDetail[];
  concepts: ConceptDetail[];
  secrets: string[];
  /** Secrets its steps may read but can do without (`requires.optional`). */
  optional?: string[];
  /** The steps the manifest's `job:` gives the job agent, by their names
   *  inside the package, and the ones among them that ask first. */
  job?: JobDetail;
  can: PackageCan;
  files: number;
  bytes: number;
}
/** What a package gives the job agent: `tools` and `approve` by their names
 *  inside the package — strut's own steps by their type, each also in
 *  `strut` with what the index's strut says of it. */
export interface JobDetail {
  tools: string[];
  approve: string[];
  strut?: Array<{ name: string; effect?: "read" | "write"; secrets?: string[]; description?: string }>;
}
/** The short form a search hit carries. */
export interface DetailSummary {
  apps: Array<{ name: string; title: string; description?: string; icon?: string; screenshots?: AppScreenshot[]; can: PackageCan }>;
  workflows: number;
  steps: number;
  concepts: number;
  secrets: string[];
  job?: JobDetail;
  can: PackageCan;
  readme: boolean;
}
/** `GET /index/catalog`: the index card as served. */
export interface IndexCard {
  v: number;
  key: string;
  seq: number;
  publishers: Record<string, { key: string; urls: string[]; description?: string; url?: string }>;
  /** Where each publisher server's PUBLIC VIEW is served (plans/public-surface.md §8). */
  live?: Record<string, { url: string; description?: string }>;
  urls?: string[];
  sig: string;
}
/** `GET /index/packages?q=`: one hit, a package at its newest release not yanked. */
export interface StoreHit {
  package: string;
  publisher: string;
  key: string;
  urls: string[];
  version: string;
  digest: string;
  description?: string;
  license?: string;
  requires?: PackageRequires;
  detail?: DetailSummary;
  /** Kept in git: the `git+` ref a box installs it from, the commit the index read. */
  source?: string;
  commit?: string;
  /** A bundle: the packages it lists (followed, never installed). */
  bundle?: string[];
  /** Installs the index counted: all time, and the last 30 days. */
  installs?: { total: number; recent: number };
}
/** A package's installs as the index counted them (src/packages/index-installs.ts). */
export interface StoreInstalls {
  total: number;
  boxes: number;
  recent: { days: number; installs: number; boxes: number; daily: number[] };
}
/** `GET /index/packages/:publisher/:name`: the package's page. */
export interface StorePackage {
  package: string;
  publisher: string;
  key: string;
  urls: string[];
  description?: string;
  releases: CatalogRelease[];
  channels: Record<string, string>;
  readAt: string;
  detail?: PackageDetail;
  detailError?: string;
  source?: string;
  commit?: string;
  bundle?: string[];
  installs?: StoreInstalls;
}
export interface StoreConcept {
  name: string;
  description?: string;
  /** Every parent, by name. */
  parents?: string[];
  packages: Array<{ package: string; version: string }>;
  /** The publisher servers whose public view holds this page, live: its docs are read there. */
  live?: Array<{ publisher: string; url: string }>;
}
export interface StoreConceptPage extends Omit<StoreConcept, "parents"> {
  docs?: string;
  children: Array<{ name: string; description?: string }>;
  /** Its ancestors, nearest first, through each one's first parent. */
  parents: Array<{ name: string; description?: string }>;
}

/** The three open reads, plus the concept tree. A plain `fetch` with no
 *  credential: the store runs for anyone, and a 401 here means this strut
 *  is not an index — never a sign-in to open. */
async function storeJSON<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new Error(res.status === 401 ? "This strut is not an index: nothing is served here without a credential." : msg);
  }
  return res.json() as Promise<T>;
}
export const storeCatalog = () => storeJSON<IndexCard>("/index/catalog");
/** `POST /index/reports`: anyone's report of a package, for the store's owner. No credential. */
export async function reportPackage(pkg: string, reason: string, digest?: string): Promise<void> {
  const res = await fetch(`${BASE}/index/reports`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package: pkg, reason, ...(digest ? { digest } : {}) }) });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new Error(msg);
  }
}
export const storeSearch = (q = "", limit = 200) => storeJSON<{ packages: StoreHit[] }>(`/index/packages?q=${encodeURIComponent(q)}&limit=${limit}`).then((r) => r.packages);
/** A package's page, without its Concept pages' text (`docs=0`): the tree is
 *  drawn from names, and a page's docs are `storeConcept`'s. */
export const storePackage = (pkg: string) => storeJSON<StorePackage>(`/index/packages/${pkg.split("/").map(encodeURIComponent).join("/")}?docs=0`);
/** One of a package's app screenshots, at that release (so cached for good). */
export const storeScreenshotUrl = (pkg: string, path: string, digest: string) =>
  `${BASE}/index/packages/${pkg.split("/").map(encodeURIComponent).join("/")}/screenshot?path=${encodeURIComponent(path)}&digest=${encodeURIComponent(digest)}`;
/** An app's `icon` (a lucide name) drawn white by the index, from strut's own lucide. */
export const storeIconUrl = (name: string) => `${BASE}/index/icons/${encodeURIComponent(name)}`;
export const storeConcepts = (q = "") => storeJSON<{ concepts: StoreConcept[] }>(`/index/concepts?q=${encodeURIComponent(q)}`).then((r) => r.concepts);
export const storeConcept = (name: string) => storeJSON<StoreConceptPage>(`/index/concepts/${encodeURIComponent(name)}`);
/** Where this index's card is served, for the link into a strut: what the
 *  card itself says, else this page's own origin. */
export const storeCatalogUrl = (card: IndexCard | null) => card?.urls?.[0] ?? `${location.origin}${BASE}/index/catalog`;


// ── The public view (plans/public-surface.md) ──────────────────────────────
// What a person shows anyone on this server, live and read-only. The record
// is the person's (`/public-view`, behind the credential); a visitor reads
// it under `/public/*` with no credential at all. Never a "publish".

/** What anyone may run, and for how much (plans/paid-runs.md §2; dollars). */
export interface PublicRunnable {
  kind: "workflow" | "step";
  name: string;
  base?: number;
  markup?: number;
  capUsd?: number;
  dailyCapUsd?: number;
  results?: "output" | "run";
  /** A workflow's launch may carry files (`attachments`). */
  attachments?: boolean;
  /** A workflow's: the field of its input that is the launcher's budget in
   *  dollars, at most `capUsd` (plans/visitor-tasks.md §3). Set through the
   *  API; the Public view tab keeps it as it is. */
  budget?: string;
}
export interface PublicViewRecord {
  concepts: string[];
  workflows: Array<{ name: string; runs?: boolean }>;
  steps: string[];
  types: string[];
  apps: Array<{ name: string; reads?: string[]; domains?: string[] }>;
  runnable: PublicRunnable[];
  /** Who may sign in to the public apps (plans/app-repos.md §5); absent,
   *  every visitor is anonymous. */
  visitors?: PublicVisitors;
}
/** The record's sign-in: the methods, a key per domain, the daily limits. */
export interface PublicVisitors {
  signIn: Array<"key" | "ticket" | "lnurl" | "nostr" | "sphinx">;
  visitorKey?: "domain";
  limits?: { writesPerDay?: number; launchesPerDay?: number };
}
/** `GET /public-view/runnable`: what the "anyone can run it" box shows. */
export interface PublicRunInfo {
  kind: "workflow" | "step";
  name: string;
  can: PackageCan;
  /** What its runs here cost over the last `days`, from run summaries (dollars). */
  costs: { days: number; runs: number; measured: number; average: number; highest: number };
  /** A workflow declares an `input:` block. */
  input?: boolean;
  owner?: string;
  /** The host's principal for every public run. */
  principal?: string;
  wallet: boolean;
  /** Model calls go through the Mothership's gateway, which stops a run at its cap. */
  gateway: boolean;
}
export interface PublicViewAnswer {
  surface: PublicViewRecord;
  /** What the record names that this server does not hold. */
  missing: { workflows: string[]; steps: string[]; concepts: string[]; apps: string[] };
  /** Apps this save held at the version they show (a later publish is a draft). */
  held?: Array<{ app: string; version?: string; release?: string; error?: string }>;
}
/** One line of the dialog's cascade (src/public-view.ts). */
export interface PublicViewNeedLine {
  name: string;
  checked: boolean;
  note: string;
}
export interface PublicViewNeeds {
  /** `tables`: its own tables open to visitors, and the changes that check nobody. */
  app?: { name: string; version: string; title: string; summary?: string; tables?: { unowned: string[] } };
  workflow?: string;
  workflows: Array<PublicViewNeedLine & { runs: boolean }>;
  steps: PublicViewNeedLine[];
  reads: PublicViewNeedLine[];
  concepts: Array<PublicViewNeedLine & { pages: number; from: string[]; missing?: true }>;
  perRun: string[];
}
export const getPublicView = () => fetchJSON<PublicViewAnswer>("/public-view");
export const putPublicView = (surface: PublicViewRecord) =>
  fetchJSON<PublicViewAnswer>("/public-view", { method: "PUT", body: JSON.stringify(surface) });
export const publicRunInfo = (q: { workflow: string } | { step: string }) =>
  fetchJSON<PublicRunInfo>(`/public-view/runnable?${new URLSearchParams(q as Record<string, string>)}`);
export const publicViewNeeds = (q: { app?: string; workflow?: string }) =>
  fetchJSON<PublicViewNeeds>(`/public-view/needs?${new URLSearchParams(q as Record<string, string>)}`);

/** A public app as a visitor's host reads it. */
export interface PublicAppInfo {
  name: string;
  version: string;
  title: string;
  description?: string;
  icon?: string;
  /** The browser features its frame is granted (./frame-permissions). */
  permissions?: string[];
  /** The hosts its pictures may come from (./host-images). */
  resourceDomains?: string[];
  /** The wallet connection its version requests (its build's `wallet`):
   *  what a native host's sheet asks the visitor for (specs/WALLET.md §1.1).
   *  Another server's is checked before it is used (./native-pay
   *  `nativeWalletApp`). */
  wallet?: ConnectionRequest;
  /** Where its account widget sits by default (`app.yaml`'s `account:`). */
  account?: { corner?: string; style?: string };
}
/** A visitor's read: a plain `fetch`, no credential (`credentials: "omit"`). */
async function publicFetch(path: string): Promise<Response> {
  return fetch(`${BASE}${path}`, { credentials: "omit", cache: "no-cache" });
}
export async function getPublicApp(name: string): Promise<PublicAppInfo | null> {
  const res = await publicFetch(`/public/apps/${encodeURIComponent(name)}`);
  return res.ok ? ((await res.json()) as PublicAppInfo) : null;
}
/** `POST /public/credit/claim` with a challenge's macaroon (plans/paid-runs.md
 *  §4.4): pending, expired, or settled with the credential — how a visitor's
 *  host learns a QR code was paid from a phone (./visitor-pay). */
export async function claimPublicCredit(macaroon: string): Promise<ClaimAnswer> {
  const res = await fetch(`${BASE}/public/credit/claim`, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ macaroon }),
  });
  return claimAnswerOf(res.status, await res.json().catch(() => null), res.headers.get("retry-after"));
}
/** The public app's document, its visitor's identity written in. */
export async function fetchPublicAppDocument(name: string): Promise<string> {
  const res = await publicFetch(`/public/apps/${encodeURIComponent(name)}/document`);
  if (!res.ok) throw new Error(res.status === 404 ? `"${name}" is not in this server's public view` : `${res.status} ${res.statusText}`);
  return res.text();
}

// ── Another strut server's public app, hosted here (specs/API.md §17.9) ─────
// Read from that server in this browser, with no credential of anyone's:
// its `/public` answers anyone, CORS open. `from` is its base URL
// (./remote-app `remoteBase`).

const hostOf = (from: string) => {
  try {
    return new URL(from).host;
  } catch {
    return from;
  }
};
/** A public app on another strut server, as it lists it; null when it is
 *  not in that server's public view. */
export async function getRemotePublicApp(from: string, name: string): Promise<PublicAppInfo | null> {
  const res = await fetch(`${from}/public/apps/${encodeURIComponent(name)}`, { credentials: "omit", cache: "no-cache", headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${hostOf(from)} answered ${res.status} ${res.statusText}`);
  const info = (await res.json()) as PublicAppInfo;
  if (!info || typeof info.name !== "string" || typeof info.version !== "string") throw new Error(`${hostOf(from)} did not answer with an app`);
  return { ...info, title: typeof info.title === "string" ? info.title : info.name };
}
/** Whether that server's public apps may be hosted by another strut UI:
 *  its `GET /public` says `host.remote` (src/public-routes.ts
 *  `PUBLIC_HOST`). A strut from before it says nothing — its `/public/mcp`
 *  answers no page on another origin — and one that does not answer at all
 *  is an error naming it. */
export async function remoteHostable(from: string): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(`${from}/public`, { credentials: "omit", cache: "no-cache", headers: { accept: "application/json" } });
  } catch {
    throw new Error(`${hostOf(from)} did not answer`);
  }
  if (!res.ok) throw new Error(`${hostOf(from)} answered ${res.status} ${res.statusText}`);
  const body = (await res.json().catch(() => null)) as { host?: { remote?: unknown } } | null;
  return typeof body?.host?.remote === "number" && body.host.remote >= 1;
}

/** The sentence for a server whose public apps cannot be hosted here yet. */
export const notHostableYet = (from: string) => `${hostOf(from)} runs an older strut, whose public apps cannot be hosted from another strut yet`;

/** The rate THIS strut trusts (`GET /rate`): what a stranger's invoice is
 *  priced at in dollars. Read once per page; null with no credential here
 *  or no rate to be had — then the sheet shows sats alone. */
let trustedRateRead: Promise<{ usdPerBtc: number; source: string } | null> | undefined;
export function trustedRate(): Promise<{ usdPerBtc: number; source: string } | null> {
  // Not apiFetch: a visitor with no credential here is no session that ran
  // out, and must never be asked for the key.
  return (trustedRateRead ??= fetch(`${BASE}/rate`, { headers: authHeaders(), cache: "no-cache" })
    .then((res) => (res.ok ? (res.json() as Promise<{ usdPerBtc?: unknown; source?: unknown }>) : null))
    .then(
      (r) => (r && typeof r.usdPerBtc === "number" && r.usdPerBtc > 0 && typeof r.source === "string" ? { usdPerBtc: r.usdPerBtc, source: r.source } : null),
      () => null,
    ));
}

/** That app's document, its visitor's identity written in by its server. */
export async function fetchRemotePublicAppDocument(from: string, name: string): Promise<string> {
  const res = await fetch(`${from}/public/apps/${encodeURIComponent(name)}/document`, { credentials: "omit", cache: "no-cache" });
  if (!res.ok) throw new Error(res.status === 404 ? `"${name}" is not in ${hostOf(from)}'s public view` : `${hostOf(from)} answered ${res.status} ${res.statusText}`);
  return res.text();
}

// ── The store's LIVE items (plans/public-surface.md §8) ─────────────────────
// What the index's live rows show (`GET /index/live`), and the item itself,
// read from its publisher's server in the visitor's browser — the
// publisher's `/public` answers anyone, with CORS open. Never a credential.

export interface StoreLiveItem {
  publisher: string;
  /** The publisher server's base: `<url>/public/...` is where to read the item. */
  url: string;
  kind: "app" | "workflow" | "step" | "concept";
  name: string;
  title?: string;
  description?: string;
  /** An app's `icon`, a lucide name: drawn by `storeIconUrl`. */
  icon?: string;
  version?: string;
  runs?: boolean;
  pages?: number;
  /** Anyone may run it on its server (plans/paid-runs.md §10): its price as
   *  the index's crawl read it. */
  run?: { base: number; markup: number; capUsd: number | null; reserve: number; results: "output" | "run"; recent?: { days: number; runs: number; average: number; charged?: number; daily?: number[] }; total?: { runs: number; charged: number } };
  /** Runnable, its definition not public: its page reads `/public` alone. */
  definition?: false;
}
export const storeLive = (q = "") => storeJSON<{ items: StoreLiveItem[] }>(`/index/live?q=${encodeURIComponent(q)}`).then((r) => r.items);

/** One read of a publisher server's public view (`<base>/public/...`). */
export async function liveJSON<T>(base: string, path: string): Promise<T> {
  const res = await fetch(`${base}${path}`, { headers: { accept: "application/json" }, credentials: "omit" });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}
export interface LiveWorkflowFlow {
  name: string;
  steps: Array<{ id: string; type: string; depends?: string | string[] }>;
  input?: Record<string, { type?: string; required?: boolean; description?: string; default?: unknown }>;
}
export interface LiveRunRow {
  runId: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}
export interface LiveStepSchema {
  type: string;
  description?: string;
  effect?: string;
  secrets?: string[];
  fields: Array<{ name: string; type?: string; description?: string }>;
}
export interface LiveStepSource {
  type: string;
  source: string | null;
  helpers: Array<{ name: string; source: string }>;
}
export interface LiveConceptPage {
  name: string;
  properties: Record<string, unknown>;
  parent?: string;
  root: string;
  children: Array<{ name: string; description?: string }>;
}

// ── The store's Run form (plans/paid-runs.md §10 "The store") ───────────────
// A launch, a read and a call on the PUBLISHER's server, from the visitor's
// browser. No cookie, never the operator's key: a priced one presents the
// visitor's own credit credential as `Authorization: L402 …`, in a header
// alone — never in a URL. A run's reads present its run token (a receipt
// for that run alone) as a Bearer.

/** One answer of a publisher's public door: its status, body and
 *  `Retry-After`. A network failure throws. */
export interface LiveAnswer {
  status: number;
  body: unknown;
  retryAfter: string | null;
}
async function liveSend(url: string, init: RequestInit): Promise<LiveAnswer> {
  const res = await fetch(url, { ...init, credentials: "omit", cache: "no-store" });
  return { status: res.status, body: await res.json().catch(() => null), retryAfter: res.headers.get("retry-after") };
}
const l402 = (credential: string | undefined): Record<string, string> => (credential ? { authorization: `L402 ${credential}` } : {});
const enc2 = (s: string) => s.split("/").map(encodeURIComponent).join("/");

/** `GET <base>/public`: what the publisher's server shows and lets anyone run. */
export const liveListing = (base: string) => liveJSON<{ runnable?: import("./store-run").LiveRunnableItem[]; sales?: import("./store-run").LiveSales }>(base, "/public");
/** Launch a workflow anyone may run there: `{ input, key }`. */
export const liveLaunch = (base: string, name: string, body: { input: Record<string, unknown>; key: string }, credential?: string) =>
  liveSend(`${base}/public/workflows/${encodeURIComponent(name)}/run`, { method: "POST", headers: { "content-type": "application/json", ...l402(credential) }, body: JSON.stringify(body) });
/** Call a step anyone may call there: `{ config }`. */
export const liveCall = (base: string, type: string, config: Record<string, unknown>, credential?: string) =>
  liveSend(`${base}/public/steps/${enc2(type)}/run`, { method: "POST", headers: { "content-type": "application/json", ...l402(credential) }, body: JSON.stringify({ config }) });
/** The launcher's view of a run launched there, by its run token; `wait`
 *  holds while it is in flight. */
export const liveRun = (base: string, name: string, runId: string, token: string, wait = 0) =>
  liveSend(`${base}/public/workflows/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}${wait > 0 ? `?wait=${wait}` : ""}`, { headers: { accept: "application/json", authorization: `Bearer ${token}` } });
/** The visitor's credit there (`GET /public/credit`). */
export const liveCredit = (base: string, credential: string) => liveSend(`${base}/public/credit`, { headers: { accept: "application/json", ...l402(credential) } });
/** Claim an invoice paid without a preimage (`POST /public/credit/claim`). */
export async function liveClaim(base: string, macaroon: string): Promise<ClaimAnswer> {
  const a = await liveSend(`${base}/public/credit/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ macaroon }) });
  return claimAnswerOf(a.status, a.body, a.retryAfter);
}

// ── Earnings and Withdraw (plans/paid-runs.md §8) ──────────────────────────
// Full scope only: the key or an admin's session. Dollars for earned, cost
// and margin; msat for what the wallet holds and pays.

export type EarningsBy = "item" | "day" | "package" | "total";
export type { WorkersView };
export interface EarningsRow {
  /** `workflow:<name>`, `step:<type>`, `expired`, a day, a package, or `total`. */
  key: string;
  calls: number;
  failed: number;
  earned: number;
  cost: number;
  margin: number;
  price?: { base: number; markup: number; capUsd?: number; dailyCapUsd?: number };
}
export interface WalletInfo {
  provider: "sphinx" | "nwc" | null;
  receive: boolean;
  pay: boolean;
  /** A Sphinx daemon's message token is on file: Support can send (plans/people-and-hosts.md §4). */
  messages?: true;
  url?: string;
  relays?: string[];
  from?: "env" | "api";
  setAt?: string;
  /** The environment names the wallet: the deployment owns it, and `PUT` is refused. */
  env?: boolean;
  note?: string;
  check?: { ok: true; msat: number } | { ok: false; error: string };
}
export interface PendingWithdrawal {
  paymentHash: string;
  msat: number;
  maxFeeMsat: number;
  at: number;
  expiresAt: number;
  /** The wallet answered `pending`: it is out. False: its pay call never answered. */
  answered: boolean;
  actor?: string;
  /** A person's withdrawal, credit this strut bought (item 9), or a worker's payout (§8.2). */
  purpose: "withdrawal" | "purchase" | "worker";
  /** The wallet it went through (`sphinx:<url>`, `nwc:<pubkey>`). */
  payer: string;
  /** Past its invoice's expiry and an hour: no more polling — record it or drop it. */
  stale: boolean;
  /** Being read now. */
  reading: boolean;
  /** It went through a wallet that is not the one set now. */
  otherWallet: boolean;
  lastError?: string;
  checkedAt?: number;
  /** A worker's payout, a day old: epoch ms, when the wallet took the ask to
   *  cancel it. It is read every minute until the wallet says how it ended. */
  cancelAt?: number;
}
export interface EarningsView {
  from?: string;
  to?: string;
  by: EarningsBy;
  prefix?: string;
  package?: { name: string; via: "release" | "prefix"; version?: string };
  totals: Omit<EarningsRow, "key" | "price">;
  rows: EarningsRow[];
  outstanding: { tokens: number; usd: number; held: number };
  /** What workers are owed for accepted answers (plans/human-steps.md §8.1),
   *  in sats; not in a view scoped to a package. */
  workers?: WorkersView;
  received: { count: number; msat: number; usd: number; days: Array<{ day: string; count: number; msat: number; usd: number }> };
  withdrawn: { count: number; msat: number; feeMsat: number; days: Array<{ day: string; count: number; msat: number; feeMsat: number }> };
  /** Credit this strut bought from other struts (item 9). */
  purchases: { count: number; msat: number; feeMsat: number };
  /** Sats an admin added to the wallet by hand (Add sats): never credit, never earnings. */
  deposited: { count: number; msat: number; days: Array<{ day: string; count: number; msat: number }> };
  pending: PendingWithdrawal[];
  wallet?: WalletInfo & {
    balance?: { msat: number; sats: number; usd?: number };
    rate?: number;
    error?: string;
    expectedMsat: number;
    pendingMsat: number;
    differenceMsat?: number;
    /** What workers are owed now, held and withdrawable both. */
    owedToWorkersMsat: number;
    /** balance − owed to workers, when the balance was read: below 0, short. */
    coverMsat?: number;
  };
}
export interface LedgerEntryView {
  seq: number;
  at: number;
  kind: "payment" | "hold" | "charge" | "carry" | "expiry" | "withdrawal";
  token?: string;
  usd?: number;
  msat?: number;
  subject?: string;
  runId?: string;
  ref?: string;
  cost?: number;
  outcome?: "success" | "error" | "cancelled";
  feeMsat?: number;
  actor?: string;
}
export const getEarnings = (q: { from?: string; to?: string; by?: EarningsBy; prefix?: string; package?: string; wallet?: boolean } = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== false) p.set(k, v === true ? "1" : String(v));
  const qs = p.toString();
  return fetchJSON<EarningsView>(`/earnings${qs ? `?${qs}` : ""}`);
};
export const getEarningsEntries = (q: { kind?: LedgerEntryView["kind"]; runId?: string; before?: number; limit?: number } = {}) => {
  const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  return fetchJSON<{ entries: LedgerEntryView[] }>(`/earnings/entries?${p}`);
};
export const getWallet = (check = false) => fetchJSON<WalletInfo>(`/earnings/wallet${check ? "?check=1" : ""}`);
export const putWallet = (body: Record<string, unknown>) => fetchJSON<WalletInfo>("/earnings/wallet", { method: "PUT", body: JSON.stringify(body) });

/** An invoice INTO this server's wallet (`POST /earnings/deposit`), and
 *  where it stands (`POST /earnings/deposits/:hash/read`). */
export interface DepositAnswer {
  state: "pending" | "settled" | "expired";
  paymentHash: string;
  /** What the invoice asks. */
  msat: number;
  /** ISO 8601. */
  expires: string;
  /** While pending: the invoice to pay. */
  invoice?: string;
  /** Once settled: what settled, and when (ISO 8601). */
  deposit?: { at: string; msat: number; paymentHash: string; actor?: string };
  /** Pending: why the wallet could not be asked just now. */
  error?: string;
}
export const askDeposit = (sats: number) => fetchJSON<DepositAnswer>("/earnings/deposit", { method: "POST", body: JSON.stringify({ sats }) });
export const readDeposit = (paymentHash: string) => fetchJSON<DepositAnswer>(`/earnings/deposits/${paymentHash}/read`, { method: "POST", body: "{}" });

/** What this strut holds at another strut's public door (`GET /remote/credit?balance=1`, plans/paid-runs.md §10). */
export interface RemoteBalance {
  seller: string;
  held: boolean;
  remaining_usd?: number;
  remaining_sats?: number;
  held_usd?: number;
  spent_usd?: number;
  paid_usd?: number;
  expires?: string;
  expired?: boolean;
  replaced?: boolean;
  /** The seller could not be asked, or refused the token. */
  error?: string;
  buying?: { usd: number; at: string };
}
export interface HeldAtSeller {
  seller: string;
  /** The credit token held there (never the token itself). */
  credit?: { tokenId: string; paymentHash: string; boughtAt: string; usd: number; sats: number; expires: string; carried?: string; proposal?: string };
  /** A purchase asked for and not yet stored. */
  purchase?: { proposal: string; actor?: string; usd: number; sats: number; msat: number; paymentHash: string; tokenId: string; invoiceExpiresAt: number; validUntil: number; carries: boolean; at: number; sent?: boolean; checkedAt?: number; lastError?: string };
  /** Remote runs a step is waiting on now. */
  runs: number;
  balance?: RemoteBalance;
}
export const remoteCredit = (balance = false) => fetchJSON<{ sellers: HeldAtSeller[] }>(`/remote/credit${balance ? "?balance=1" : ""}`);
/** Forget a purchase the seller will never answer for, so a new one can go. */
export const dropRemotePurchase = (seller: string) =>
  fetchJSON<{ seller: string; dropped?: unknown }>(`/remote/purchases?seller=${encodeURIComponent(seller)}`, { method: "DELETE" });

/** What `POST /earnings/withdraw` answered: the payment, or the refusal. */
export type WithdrawResult =
  | { ok: true; state: "settled" | "pending" | "failed"; paymentHash: string; msat: number; feeMsat: number; routingFeeMsat?: number; maxFeeMsat: number; error?: string; existing?: true; reading?: true }
  | { ok: false; status: number; error: string; code?: string; walletCode?: string };
export function withdraw(body: { invoice: string; msat: number; maxFeeMsat?: number }): Promise<WithdrawResult> {
  return withdrawCall("/earnings/withdraw", body);
}
/** Read a payment that is still out, now, by its payment hash. */
export const readWithdrawal = (paymentHash: string) => withdrawCall(`/earnings/withdrawals/${paymentHash}/read`, {});
/** Settle one by hand: record it as paid (with the fee, if known) or drop it. */
export async function resolveWithdrawal(paymentHash: string, body: { action: "paid" | "drop"; feeMsat?: number }): Promise<{ action: string }> {
  return fetchJSON(`/earnings/withdrawals/${paymentHash}/resolve`, { method: "POST", body: JSON.stringify(body) });
}
async function withdrawCall(path: string, body: unknown): Promise<WithdrawResult> {
  const res = await apiFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return { ok: true, ...(out as Omit<Extract<WithdrawResult, { ok: true }>, "ok">) };
  return { ok: false, status: res.status, error: String(out["error"] ?? `${res.status} ${res.statusText}`), ...(out["code"] ? { code: String(out["code"]) } : {}), ...(out["walletCode"] ? { walletCode: String(out["walletCode"]) } : {}) };
}
