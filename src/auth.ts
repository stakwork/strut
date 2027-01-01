import type { Context, Next } from "hono";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AppRef } from "./core.js";
import { bootEnv } from "./env.js";

/**
 * Deployment-scoped shared-secret auth. `createStrut` puts `requireApiKey`
 * in front of EVERY route — reads included — so with a key configured
 * nothing is served without it (see the gate there for the two things that
 * are: the UI's own files and a bare `/health`).
 *
 * If `STRUT_API_KEY` is set in the environment, every request must present
 * `Authorization: Bearer <key>` (or `?key=`) matching that value — or a
 * SESSION cookie the key bought at `POST /auth/session` (see "Sessions"
 * below: the browser's way in, so the page never holds the key). If unset,
 * the middleware is permissive (dev mode) — it logs a one-time warning at
 * boot so the lax posture is visible.
 *
 * The same secret authenticates first-party services in both directions
 * within a deployment: mcp uses it to register steps with strut, and strut's
 * uploaded step files use it to call back to mcp. See docs/security.md "Auth".
 *
 * A second, narrower key, `STRUT_PEER_KEY`, is what ANOTHER strut holds for
 * this one (plans/federation.md §3): it authenticates like the deployment
 * key, but the request it carries is `peer`-scoped (`scopeFromKey`) — the
 * gate in createStrut lets it read, launch a run, and control a run a peer
 * launched, nothing else. A PERSON TOKEN (`POST /peers/tokens`, "Person
 * tokens" below) is the same key attenuated to one actor: `peer:person`.
 *
 * A HOST KEY (`STRUT_HOST_KEYS`, "Host keys" below) is what a program that
 * brings people to strut holds — the Sphinx daemon on a box: it acts only as
 * a person it names by their account (`x-strut-account`), scope `host`.
 */

const ENV_VAR = "STRUT_API_KEY";
const PEER_ENV = "STRUT_PEER_KEY";

let warned = false;

/** Read the configured key at request time. Returns undefined if unset. */
function configuredKey(): string | undefined {
  const v = bootEnv()[ENV_VAR];
  return v && v.length > 0 ? v : undefined;
}

/** Read the configured peer key at request time. Returns undefined if unset. */
function configuredPeerKey(): string | undefined {
  const v = bootEnv()[PEER_ENV];
  return v && v.length > 0 ? v : undefined;
}

/** The key a request presents: `Authorization: Bearer`, else `?key=`. */
function presentedKey(authorization: string | undefined, queryKey?: string | null): string | undefined {
  const match = (authorization ?? "").match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || queryKey?.trim() || undefined;
}

/** Emit a one-time stderr warning if running without a configured key. */
export function warnIfUnconfigured(): void {
  if (warned) return;
  warned = true;
  if (!configuredKey()) {
    console.warn(
      `[strut] ${ENV_VAR} is not set — every endpoint is unauthenticated (dev mode).`,
    );
  }
}

/**
 * Does this request carry the deployment key? As `Authorization: Bearer`,
 * or as `?key=` for what a browser loads without headers (an artifact in an
 * `<img>` / `<video>` / new tab). Permissive when the env var is unset.
 */
export function carriesApiKey(c: Context): boolean {
  const own = inProcessOf(c);
  if (own) return (own.scope ?? "full") === "full";
  return apiKeyMatches(c.req.header("authorization"), c.req.query("key")) || fullSession(sessionOf(c));
}

// ── In-process requests ──────────────────────────────────────────────────
//
// A request strut makes to its OWN app, in this process, on someone's
// behalf: the page of strut's UI that `app/look` opens in a run's browser,
// whose every request is answered by `app.fetch` instead of over the
// network (BrowserService `lookAtApp`). Marked by the Request OBJECT, which
// nothing outside this process can hand in: it carries the key's rights
// (the gate, `requireApiKey`, scope `full` unless narrowed) and names its
// actor itself, whatever its headers say — the browser never holds a credential.

/** `look`: the page `app/look` opened (`lookRequest`); `replay`: in a run
 *  that replays a past job (`RunTrial.cut`), so its calls are counted in no
 *  app's usage file (src/apps/monitor.ts). */
interface InProcess {
  actor?: string;
  scope?: Scope;
  look?: true;
  replay?: true;
}

const IN_PROCESS = new WeakMap<Request, InProcess>();

/** Mark `req` as strut's own, made for `actor` (default scope `"full"`); returns it. */
export function inProcessRequest(req: Request, actor?: string, scope?: Scope): Request {
  IN_PROCESS.set(req, { ...(actor ? { actor } : {}), ...(scope ? { scope } : {}) });
  return req;
}

/** Mark `req` as made by the page of an app LOOK, shown to `actor`: with the
 *  role that person has here, a member's unless they are an admin. The gate
 *  holds it to what a member's page calls, whichever it is, and the app door
 *  to reads where an admin's rights are used (src/apps/tools.ts `look`). */
export function lookRequest(req: Request, actor?: string, admin?: boolean, replay?: boolean): Request {
  IN_PROCESS.set(req, { ...(actor ? { actor } : {}), scope: admin === true ? "full" : "member", look: true, ...(replay ? { replay } : {}) });
  return req;
}

/** The mark `inProcessRequest` or `lookRequest` left on this request, if any. */
export function inProcessOf(c: Context): InProcess | undefined {
  return IN_PROCESS.get(c.req.raw);
}

/**
 * Does this request carry the PEER key (`STRUT_PEER_KEY`)? As Bearer or
 * `?key=`, like the deployment key. False when the env var is unset: an
 * unset peer key opens nothing.
 */
export function carriesPeerKey(c: Context): boolean {
  const expected = configuredPeerKey();
  return !!expected && presentedKey(c.req.header("authorization"), c.req.query("key")) === expected;
}

/** The 401 every gate answers a request with no credential it accepts. */
export function unauthorized(c: Context) {
  return c.json({ error: "unauthorized: valid Authorization: Bearer <STRUT_API_KEY> required" }, 401);
}

/**
 * Hono middleware that gates a route on the deployment key — or, for a
 * read, the peer key or a person token (a peer may read every route).
 * Permissive when `STRUT_API_KEY` is unset.
 */
export async function requireApiKey(c: Context, next: Next) {
  const read = c.req.method === "GET" || c.req.method === "HEAD";
  if (!carriesApiKey(c) && !(read && (carriesPeerKey(c) || personOf(c) !== undefined))) return unauthorized(c);
  return next();
}

/**
 * The check behind `carriesApiKey`, for a caller with no Hono context — the
 * dictation WebSocket's upgrade, where the key rides as `?key=` because a
 * browser's WebSocket cannot set headers — or, signed in, as the session
 * cookie (`cookie`): an upgrade is a GET, a cross-site page's WebSocket
 * never carries a SameSite cookie, and the caller drops it from a same-site
 * one of another origin (`foreignUpgrade`). A MEMBER's session is not the key's
 * equal ("Sessions" below), so it is not counted. Permissive (true) when
 * `STRUT_API_KEY` is unset.
 */
export function apiKeyMatches(authorization: string | undefined, queryKey?: string | null, cookie?: string): boolean {
  const expected = configuredKey();
  if (!expected) return true;
  const got = presentedKey(authorization, queryKey);
  if (!!got && got === expected) return true;
  return cookie !== undefined && fullSession(sessionFromCookie(cookie));
}

// ── Scope ────────────────────────────────────────────────────────────────

/**
 * What a request may do (plans/federation.md §3). `full`: everything — the
 * deployment key, and every request in dev mode. `peer`: what another strut
 * needs to dispatch work here and read it back — every read, launching a
 * run, and cancel / pause / resume of a run a peer launched (`origin:
 * "peer"` on its `run.start`); every other route answers 403. Enforced by
 * the one gate in createStrut; a host decides it per request through
 * `createStrut({ resolveScope })`, as it decides the actor.
 *
 * `peer:person` (plans/chained-orchestrators.md §2): a peer request whose
 * actor is its CREDENTIAL's own subject — a person token here, mcp's
 * `lab:peer` JWT with a `sub` — never a header. A plain `peer`'s actor is
 * `x-strut-actor`, which the calling strut sets to whoever its run is for,
 * so any strut holding the key can name anyone. Everything a `peer` may do
 * a `peer:person` may (`isPeerScope`), and more: launch a workflow that
 * says `peer: person`, open its own actor's sessions (runner.ts
 * `bindPeer`), and — once rooms land (§3) — join its actor's room.
 *
 * `member` (plans/member-rights.md): a MEMBER's session, a person a host
 * signed in with `role: "member"` ("Sessions" below). A member uses apps:
 * the gate passes the few routes strut's page calls to show one, and
 * `/mcp` gives it an app's `step_run` alone, as the viewer.
 *
 * `visitor` (plans/app-repos.md §5): a VISITOR's session, someone known only
 * by a key they signed strut's challenge with ("Visitors" below), or a
 * person a host vouched for with `role: "visitor"`. A visitor is not a
 * member: the gate passes the public apps' pages, `POST /public/mcp` as
 * itself, its app's channel ticket and the sign-in routes, nothing else.
 *
 * `host` (plans/jamie-in-tribes.md §5.1): a HOST KEY ("Host keys" below), a
 * program that brings people to strut. It acts only as a person it names by
 * their account (`x-strut-account`), never as an admin: it launches turns of
 * its own conversations (`host/<name>/…`), reads them, reads their
 * proposals (by id, in `GET /proposals` and on `GET /proposals/changes`:
 * proposals.ts `visibleTo`, which no other host's, person's or threadless
 * one passes), decides those proposals and links accounts. The gate
 * refuses it everything else.
 *
 * `workflow` (src/workflow-keys.ts): a WORKFLOW KEY, which starts the one
 * workflow it was minted for and reads back the runs it started. Its run
 * has no actor, as a launch with the deployment key and no
 * `x-strut-actor` has none. The gate refuses it everything else.
 */
export type Scope = "full" | "peer" | "peer:person" | "member" | "visitor" | "host" | "workflow";

/** Is this a peer's request — a strut server's, or a person's through one? */
export function isPeerScope(scope: Scope | undefined): boolean {
  return scope === "peer" || scope === "peer:person";
}

/** The default `resolveScope`: `full` for the deployment key (or its
 *  session, an admin's included), else `host` for a host key (dev mode
 *  too), `peer:person` for a person token,
 *  `peer` for the peer key, `member` for a member's session, `visitor` for
 *  a visitor's, and `full` for the rest (dev mode — and a request the gate
 *  already refused). */
export function scopeFromKey(c: Context): Scope {
  const own = inProcessOf(c);
  if (own) return own.scope ?? "full";
  if (configuredKey() && carriesApiKey(c)) return "full";
  if (hostOf(c)) return "host";
  if (personOf(c)) return "peer:person";
  if (carriesPeerKey(c)) return "peer";
  if (!configuredKey()) return "full";
  if (memberOf(c)) return "member";
  return visitorOf(c) ? "visitor" : "full";
}

// ── Host keys ────────────────────────────────────────────────────────────
//
// A HOST (plans/jamie-in-tribes.md §1, §5.1) is a program that brings people
// to strut: it knows who is speaking and where, launches each turn as that
// person, and carries the answer back. The deployment key would let it run
// as anyone and do anything; a host that reads messages from strangers and
// holds money should not hold it. `STRUT_HOST_KEYS="sphinx:<token>"` (a
// comma between hosts) names each host and its token. The name is also the
// KIND of account it vouches for: the Sphinx daemon names the speaker as
// `x-strut-account: sphinx:<66 hex>`. Bearer only — a host is a server.

const HOST_ENV = "STRUT_HOST_KEYS";
const HOST_NAME = /^[a-z][a-z0-9-]{0,31}$/;
let warnedHosts = "";

/** The configured host keys, `name` → `token`, read at request time. An
 *  entry that is not `name:token` is skipped, with one warning. */
export function hostKeys(): Map<string, string> {
  const raw = bootEnv()[HOST_ENV] ?? "";
  const out = new Map<string, string>();
  const bad: string[] = [];
  for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
    const at = entry.indexOf(":");
    const name = entry.slice(0, at).trim();
    const token = entry.slice(at + 1).trim();
    // `device` is a paired device's (`DEVICE_HOST`): no host key takes it.
    if (at < 1 || !HOST_NAME.test(name) || !token || out.has(name) || name === "device") bad.push(at < 1 ? "(no name)" : name);
    else out.set(name, token);
  }
  if (bad.length && warnedHosts !== raw) {
    warnedHosts = raw;
    console.warn(`[strut] ${HOST_ENV}: skipped ${bad.join(", ")} — each entry is <name>:<token>, a name of lowercase letters, digits and -, once, never "device" (a paired device's)`);
  }
  return out;
}

/** The host whose key this request carries, as `Authorization: Bearer`. */
export function hostOf(c: Context): { name: string } | undefined {
  const got = presentedKey(c.req.header("authorization"));
  if (!got) return undefined;
  for (const [name, token] of hostKeys()) if (token === got) return { name };
  return undefined;
}

// ── File read tokens ─────────────────────────────────────────────────────
//
// A browser loads an artifact without headers — a link, an `<img>`, a frame
// — so something has to ride in the URL. It used to be the deployment key,
// which made `allow-scripts` on an HTML artifact impossible: a document can
// always read its own `location`, so a page an agent wrote could have lifted
// the key and sent it anywhere. A file token is the deployment key
// ATTENUATED to one scope — the files of one run (`/artifacts/:runId` and
// everything under it) or of one job (`/jobs/:id/files` and under) — reads
// only. Leaked, it is worth exactly the files the page already
// shows. It is an HMAC of the scope under a deployment secret, so it needs
// no store and is minted by the listing routes (`GET /artifacts/:runId`,
// `GET /jobs/:id/files` → `token`) for whoever got past the gate.
//
// The secret is `STRUT_API_KEY`, else `STRUT_SECRET_KEY` when set: a strut
// behind a HOST's gate (mcp's `/lab`) has no API key of its own but does
// have the secret-store key, and the host hands a file read carrying `?t=`
// straight to strut to judge. So the invariant every file route keeps is:
// a `?t=` strut cannot vouch for is refused, whatever the gate's mode — and
// with no secret at all nothing is minted and every `?t=` is refused.

/** What a file token opens: one run's artifacts, one job's files, or one
 *  app VERSION's directory (`app:<name>@<vN>`, plans/apps.md §7.2 — the
 *  token the served document carries as the app's identity). */
export type FileScope = { kind: "run" | "job" | "app"; id: string };

const SECRET_ENV = "STRUT_SECRET_KEY";

/** What signs a file token: the API key, else the secret-store key when it
 *  is set (never its dev default — a forgeable token is no credential). */
function tokenSecret(): string | undefined {
  const secret = bootEnv()[SECRET_ENV];
  return configuredKey() ?? (secret && secret.length > 0 ? secret : undefined);
}

/** The read token for a scope; undefined with no secret to sign it (dev
 *  mode: everything is open, there is nothing to attenuate). */
export function fileToken(scope: FileScope): string | undefined {
  const secret = tokenSecret();
  if (!secret) return undefined;
  return createHmac("sha256", secret).update(`${scope.kind}:${scope.id}`).digest("base64url");
}

/** A member in an app's day files (src/apps/monitor.ts): the same tag each
 *  time they use that app, another on every other app, and a name to nobody
 *  who reads the file without the key — a job's shell reads the disk. */
export function appUserTag(app: string, actor: string): string {
  return createHmac("sha256", tokenSecret() ?? DEV_CHANNEL_KEY).update(`app-user:${app}:${actor}`).digest("base64url").slice(0, 16);
}

/** The scope a path reads from — `/artifacts/<runId>[/…]`,
 *  `/jobs/<id>/files[/…]` or `/apps/<name>/<vN>/files[/…]`, the id decoded
 *  as the route decodes it — or undefined for any other path. */
export function fileScopeOf(path: string): FileScope | undefined {
  try {
    const app = path.match(/^\/apps\/([^/]+)\/(v\d+|preview-[0-9a-f]{12})\/files(?:\/|$)/);
    if (app) return { kind: "app", id: `${decodeURIComponent(app[1]!)}@${app[2]}` };
    const m = path.match(/^\/artifacts\/([^/]+)(?:\/|$)/) ?? path.match(/^\/jobs\/([^/]+)\/files(?:\/|$)/);
    if (!m) return undefined;
    return { kind: path.startsWith("/jobs/") ? "job" : "run", id: decodeURIComponent(m[1]!) };
  } catch {
    return undefined;
  }
}

// ── The app's identity ───────────────────────────────────────────────────
//
// An app's page holds ONE credential, its file token (plans/apps.md §7.2):
// the file route writes it into `<meta name="strut-app-token">` as it
// serves `dist/index.html` under a valid `?t=`, and the kit sends it as
// `step_run`'s `app` argument on every call. The host relays the call as it
// is and names nothing, so what the meta carries must say WHICH app it is
// as well as prove it: `app:<name>@<vN>.<token>` — the scope, then the
// token `fileToken` mints for it. The door splits it at the last `.` (a
// token is base64url, a version label has no dot), recomputes the token
// for the scope it names and compares. With no secret to sign under (dev
// mode, where the gate is open and nothing is minted) the identity is the
// scope alone, `app:<name>@<vN>.`, and the door takes it at its word —
// the open posture, where the grants still box the page but nothing
// proves which page is calling.

/** What the served document carries as the app's identity. */
export function appIdentity(name: string, version: string): string {
  return `app:${name}@${version}.${fileToken({ kind: "app", id: `${name}@${version}` }) ?? ""}`;
}

/** The app an identity names, once its token holds — or undefined: not an
 *  app's identity, a token strut cannot vouch for, or an unsigned one on a
 *  strut that signs. A workspace app at a version. */
export function appOfIdentity(identity: unknown): AppRef | undefined {
  if (typeof identity !== "string") return undefined;
  const dot = identity.lastIndexOf(".");
  if (dot < 0) return undefined;
  const scope = identity.slice(0, dot);
  const got = identity.slice(dot + 1);
  const app = scope.match(/^app:(.+)@(v\d+|preview-[0-9a-f]{12})$/);
  if (!app) return undefined;
  const [, name, version] = app as unknown as [string, string, string];
  const ref: AppRef = { name, version };
  const expected = fileToken({ kind: "app", id: `${name}@${version}` });
  if (expected === undefined) return got === "" ? ref : undefined;
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return undefined;
  return ref;
}

/** The identity a PUBLIC VIEW document carries (plans/public-surface.md
 *  §5): the same `app:<name>@<vN>.<token>` shape the kit reads, its token
 *  signed over `public-app:<name>@<vN>` — so it opens `POST /public/mcp`
 *  for that app and nothing else: never the private `/mcp` door, never a
 *  file route's `?t=`. With no secret, the scope alone, as `appIdentity`. */
export function publicAppIdentity(name: string, version: string): string {
  return `app:${name}@${version}.${publicAppToken(name, version) ?? ""}`;
}

function publicAppToken(name: string, version: string): string | undefined {
  const secret = tokenSecret();
  return secret ? createHmac("sha256", secret).update(`public-app:${name}@${version}`).digest("base64url") : undefined;
}

/** The app a public view identity names, once its token holds. */
export function publicAppOfIdentity(identity: unknown): AppRef | undefined {
  if (typeof identity !== "string") return undefined;
  const dot = identity.lastIndexOf(".");
  if (dot < 0) return undefined;
  const app = identity.slice(0, dot).match(/^app:(.+)@(v\d+)$/);
  if (!app) return undefined;
  const [, name, version] = app as unknown as [string, string, string];
  const got = identity.slice(dot + 1);
  const expected = publicAppToken(name, version);
  if (expected === undefined) return got === "" ? { name, version } : undefined;
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return undefined;
  return { name, version };
}

// ── The run token (plans/paid-runs.md §3) ────────────────────────────────
//
// What a public launch answers with beside the run's id: a RECEIPT for that
// one run, safe to put in a link. An HMAC over `public-run:<workflow>/<runId>`
// under the same secret as a file token, so it opens that run's `/public`
// reads and its cancel — and nothing else: no private route takes it (its
// input is not a file token's `<kind>:<id>`), and no other run's. Free and
// paid runs alike get one; a credit token is money, this is not. With no
// secret to sign under, a key this PROCESS made: a run id is a timestamp,
// so an unsigned token would open every public run to whoever guesses one
// on a strut whose gate a host keeps — and a restart then ends the
// launcher's reads, never anyone else's.

let processRunSecret: Buffer | undefined;
const runTokenSecret = (): string | Buffer => tokenSecret() ?? (processRunSecret ??= randomBytes(32));

/** The run token for a public run of `workflow`. */
export function publicRunToken(workflow: string, runId: string): string {
  return createHmac("sha256", runTokenSecret()).update(`public-run:${workflow}/${runId}`).digest("base64url");
}

/** Is `got` the run token of that run? */
export function isPublicRunToken(workflow: string, runId: string, got: string | undefined): boolean {
  const expected = publicRunToken(workflow, runId);
  return typeof got === "string" && got.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

// ── The turn token (plans/agent-containers.md §8) ─────────────────────────
//
// What an outside coding agent (acp/prompt) carries to strut's tools for ONE
// turn: an HMAC over `mcp-turn:<id>` under the run token's secret, sent as
// `Authorization: Bearer`. It opens that turn's door, `/mcp/turns/<id>`, and
// nothing else: no other route takes it (its input is neither a file
// token's nor a run token's), and the door itself is open only while the
// turn lasts (src/turn-doors.ts). The id is random, so the token is never
// the same twice.

/** The token of the turn door `id`. */
export function turnToken(id: string): string {
  return createHmac("sha256", runTokenSecret()).update(`mcp-turn:${id}`).digest("base64url");
}

/** Is `got` the token of the turn door `id`? */
export function isTurnToken(id: string, got: string | undefined): boolean {
  const expected = turnToken(id);
  return typeof got === "string" && got.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

// ── A file link (docs/public.md "File links") ────────────────────────────
//
// How a person's page shows ONE run file — a worker's own page photo — by
// `<img src>`: an app's frame carries no key and no sign-in, so the link
// is the credential. An HMAC over `file-link:<runId>/<path>@<until>` under
// the run token's secret: it opens that one file, and only until `until`;
// no other route takes its input. A step hands it out only after its own
// check (the package's `file` step: the worker's own lease). Handed out in
// 48-hour steps, each link opening its file until the end of the step after
// it (48 to 96 hours): asked again within a step, a page gets the SAME
// link, so the phone shows the picture it kept instead of loading it again.

/** How often the link to a file changes. */
export const FILE_LINK_STEP_MS = 48 * 3600_000;
/** Where file links are served. */
export const FILE_LINK_PREFIX = "/public/files/";

/** When a link handed out at `now` stops opening its file, in seconds. */
export function fileLinkUntil(now = Date.now()): number {
  return ((Math.floor(now / FILE_LINK_STEP_MS) + 2) * FILE_LINK_STEP_MS) / 1000;
}

function fileLinkSignature(runId: string, path: string, until: number): string {
  return createHmac("sha256", runTokenSecret()).update(`file-link:${runId}/${path}@${until}`).digest("base64url");
}

/** The link to one file of a run, relative to the server: `/public/files/<runId>/<path>?u=<until>&t=<token>`. */
export function fileLink(runId: string, path: string, now = Date.now()): string {
  const until = fileLinkUntil(now);
  const enc = encodeURIComponent;
  return `${FILE_LINK_PREFIX}${enc(runId)}/${path.split("/").map(enc).join("/")}?u=${until}&t=${fileLinkSignature(runId, path, until)}`;
}

/** The run and file a request's link opens — or undefined: not a file
 *  link, run out, or a token strut cannot vouch for. */
export function fileLinkOf(c: Context, now = Date.now()): { runId: string; path: string } | undefined {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return undefined;
  const raw = c.req.path;
  if (!raw.startsWith(FILE_LINK_PREFIX)) return undefined;
  let runId: string;
  let path: string;
  try {
    const [first, ...rest] = raw.slice(FILE_LINK_PREFIX.length).split("/");
    runId = decodeURIComponent(first ?? "");
    path = rest.map(decodeURIComponent).join("/");
  } catch {
    return undefined;
  }
  const until = Number(c.req.query("u"));
  const got = c.req.query("t");
  if (!runId || !path || !Number.isInteger(until) || until * 1000 <= now || !got) return undefined;
  const expected = fileLinkSignature(runId, path, until);
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return undefined;
  return { runId, path };
}

/** The run token a request presents: `?t=`, else `Authorization: Bearer`. */
export function presentedRunToken(c: Context): string | undefined {
  const q = c.req.query("t")?.trim();
  if (q) return q;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("authorization") ?? "");
  return m?.[1];
}

/** Does this request carry a valid file token (`?t=`) for the scope its
 *  path reads from? A read (GET / HEAD) under a scope only; a token on any
 *  other path, or for another run, job or app, opens nothing. */
export function carriesFileToken(c: Context): boolean {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  const got = c.req.query("t")?.trim();
  const scope = fileScopeOf(c.req.path);
  if (!got || !scope) return false;
  const expected = fileToken(scope);
  return !!expected && expected.length === got.length && timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

/** Does this request carry a `?t=` strut cannot vouch for? The file routes
 *  refuse such a request whatever the gate's mode: a host that delegates
 *  token-bearing reads to an open strut relies on it. */
export function carriesBadFileToken(c: Context): boolean {
  return c.req.query("t") !== undefined && !carriesFileToken(c);
}

/**
 * The default `resolveActor` (plans/mothership-cost-control.md §2): the
 * `x-strut-actor` header, honored only when the request also carries the
 * deployment key AND a key is configured, or carries the peer key — a
 * peer's launch names the person it is for (`strut/run-workflow` sends its
 * run's principal), never the machine. With neither key configured nothing
 * is honored — an unauthenticated caller must never pick who pays. A host
 * that authenticates requests itself (mcp's JWT) passes its own hook. A
 * person token names its actor itself, and no header changes that.
 */
export function actorFromHeader(c: Context): string | undefined {
  const own = inProcessOf(c);
  if (own) return own.actor;
  const person = personOf(c);
  if (person) return person.actor;
  const keyed = configuredKey() && apiKeyMatches(c.req.header("authorization"), c.req.query("key"));
  // A session names its actor itself: who signed in, not a header the page
  // could set to anything.
  if (!keyed && !carriesPeerKey(c)) return sessionOf(c)?.actor;
  const v = c.req.header("x-strut-actor")?.trim();
  return v ? v : undefined;
}

// ── Sessions ─────────────────────────────────────────────────────────────
//
// A strut whose UI faces the internet with no host in front used to keep
// STRUT_API_KEY itself in the browser (localStorage) and send it on every
// request: one long-lived bearer secret, no expiry, no revocation. A
// SESSION trades the key for something short-lived the page never reads:
// `POST /auth/session { key, actor? }` — the login, open to everyone, a
// wrong key a slow 401 — answers a matching key with an HttpOnly cookie
// holding `{ actor?, exp }` signed under the same secret a file token is
// (`tokenSecret`: the API key, else STRUT_SECRET_KEY). Stateless like the
// file token: no store, nothing to clean up, and rotating the secret ends
// every session. A session is the key's equal (`carriesApiKey`, scope
// `full`), never more; its actor is who signed in (`actorFromHeader`).
// `DELETE /auth/session` clears the cookie. `STRUT_SESSION_HOURS` (12) is
// its life. `POST /auth/session { ticket }` buys the same cookie with a
// host's sign-in ticket instead of the key ("Sign-in tickets" below).
//
// Roles (plans/member-rights.md). A ticket names the person's ROLE, which
// the session keeps: `admin`, `member` or `visitor`, the host's own words.
// An admin's session is the key's equal, as the key login's (no role) is —
// and NOTHING else is: `fullSession` is an allowlist, so a role added later
// opens nothing by being unknown. A MEMBER's is not: `carriesApiKey` does
// not count it, its scope is `member`, and the gate passes it only the
// routes strut's page calls to show an app alone (createStrut's
// `MEMBER_ROUTES`) — admins run the box, members use apps. A VISITOR's
// lives in a cookie of its own ("Visitors" below).
//
// In a frame. `SameSite=Lax` sends the cookie to a framed page only when
// strut and the page framing it are SAME-SITE (`strut.acme.com` in
// `acme.com`): a frame of another site is a cross-site context, where the
// browser neither stores nor sends it. A host that frames the UI serves it
// from a subdomain of its own site; `Lax` stays. But the site is not always
// the host's alone: hosted boxes all live under one domain
// (`<box>.stakwork.ai`), so every other box's pages are same-site too, and
// the cookie would reach a frame any of them made. So the cookie is not
// what decides who may frame the UI — the browser is, told by the page's
// `frame-ancestors` (`frameAncestors`): strut's own origin, and the ONE
// host origin this browser's session was made for ("The host that frames
// it" below). Every other page, same-site or not, is refused a frame.
//
// CSRF. The browser attaches the cookie to every request it makes to this
// origin, so a page on another site must not be able to spend it.
// `SameSite=Lax` keeps it off every cross-site subresource request — a
// fetch, an <img>, a frame, a form POST, a WebSocket — and leaves only a
// top-level navigation the person clicks, a GET whose answer only they see.
// Two more rules hold for a browser that ignores SameSite, and for a page
// of an untrusted origin served from strut's own: (1) a request that is
// not a read is honored only with `x-strut-ui: 1`, a header the UI sends
// on every call and no cross-site form can set; (2) a FILE read
// (`fileScopeOf`: a run's artifacts, a job's files; or a peer's, read
// through `/peers/<id>/…`) is never opened by the cookie alone either —
// the header or the `?t=` token, as always. So a
// sandboxed artifact page (an opaque origin, which Lax already treats as
// cross-site) cannot reach another run's files through the person's
// session: an <img> or a navigation has no header, and a fetch with one is
// a cross-origin preflight the file route does not grant. The UI's listing
// fetch carries the header, mints the token, and every link carries that.
// (3) A WebSocket has no preflight and no custom header, and a same-site
// page's handshake carries the cookie: an upgrade from a page of another
// origin spends none of this origin's cookies (`foreignUpgrade`), so the
// rooms, the channels and dictation open to strut's own page, a ticket or
// a key — never to a neighbour's page riding the person's session.

const SESSION_COOKIE = "strut_session";
const SESSION_HOURS_ENV = "STRUT_SESSION_HOURS";
const DEFAULT_SESSION_HOURS = 12;
const UI_HEADER = "x-strut-ui";

/** A person's role, as a host names it on a sign-in ticket: an admin runs
 *  the box, a member uses its apps (plans/member-rights.md), a visitor uses
 *  the public apps as itself (plans/app-repos.md §5.1). */
export type Role = "admin" | "member" | "visitor";
export const ROLES: readonly Role[] = ["admin", "member", "visitor"];
export const isRole = (r: unknown): r is Role => r === "admin" || r === "member" || r === "visitor";

/** What a session cookie holds: who signed in, when it ends (ms), and the
 *  role a host's ticket named — none for the key login. */
export interface Session {
  actor?: string;
  exp: number;
  role?: Role;
  /** A visitor's Sphinx address (`<pubkey>_<lsp_pubkey>_<scid>`), kept from
   *  a `sphinx` sign-in whose address is the signing key's own (claim
   *  `address`). The door hands it to a worker step; the page never sees it. */
  sphinxAddress?: string;
  /** The host that frames the UI for this session: the `embed_origin` its
   *  sign-in ticket arrived with (claim `embed`), a bare origin. The one
   *  page outside strut that may frame it ("The host that frames it"). */
  embedOrigin?: string;
}

/** Is this session the key's equal? The key login's (no role) and an
 *  admin's are, and nothing else — an allowlist, so a member's, a
 *  visitor's, or a role this strut does not know is not. False with no
 *  session. */
export function fullSession(session: Session | undefined): boolean {
  return session !== undefined && (session.role === undefined || session.role === "admin");
}

/** A session's life: `STRUT_SESSION_HOURS`, default 12. */
export function sessionTtlMs(): number {
  const h = Number(bootEnv()[SESSION_HOURS_ENV]);
  return (Number.isFinite(h) && h > 0 ? h : DEFAULT_SESSION_HOURS) * 3_600_000;
}

/** A signed token's kinds: a session cookie, a person token, a catalog
 *  read token, a channel ticket, a device token, a sign-in ticket, a visitor's challenge,
 *  a worker invite, a link challenge. The kind is in the HMAC input, so one
 *  is never accepted as another. */
type ClaimsKind = "session" | "person" | "catalog" | "channel" | "device" | "ticket" | "challenge" | "invite" | "upgrade" | "link" | "paired" | "pair";

function sign(kind: ClaimsKind, payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`${kind}:${payload}`).digest("base64url");
}

/** `base64url(json).hmac` over `claims` under the token secret, or
 *  undefined with no secret to sign it. */
function signClaims(kind: ClaimsKind, claims: Record<string, unknown>, secret = tokenSecret()): string | undefined {
  if (!secret) return undefined;
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(kind, payload, secret)}`;
}

/** The claims a signed token holds, if the signature holds and its `exp`
 *  has not passed; undefined otherwise (and always with no secret). */
function readClaims(kind: ClaimsKind, token: string, now: number): { exp: number; [claim: string]: unknown } | undefined {
  const secret = tokenSecret();
  if (!secret) return undefined;
  const dot = token.indexOf(".");
  if (dot <= 0) return undefined;
  const payload = token.slice(0, dot);
  const got = token.slice(dot + 1);
  const expected = sign(kind, payload, secret);
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const claims = parsed as Record<string, unknown>;
  const exp = claims["exp"];
  if (typeof exp !== "number" || !(exp > now)) return undefined;
  return { ...claims, exp };
}

/** The signed token for a session — `base64url(json).hmac` — or undefined
 *  with no secret to sign it. */
export function sessionToken(session: Session): string | undefined {
  return signClaims("session", { ...(session.actor ? { actor: session.actor } : {}), exp: session.exp, ...(session.role ? { role: session.role } : {}), ...(session.sphinxAddress ? { address: session.sphinxAddress } : {}), ...(session.embedOrigin ? { embed: session.embedOrigin } : {}) });
}

/** The session a token names, if the signature holds and it has not
 *  expired; undefined otherwise (and always with no secret). */
export function verifySessionToken(token: string, now = Date.now()): Session | undefined {
  const claims = readClaims("session", token, now);
  if (!claims) return undefined;
  const { actor, exp, role, address, embed } = claims;
  if (actor !== undefined && typeof actor !== "string") return undefined;
  if (role !== undefined && !isRole(role)) return undefined;
  if (address !== undefined && typeof address !== "string") return undefined;
  if (embed !== undefined && typeof embed !== "string") return undefined;
  return { ...(actor ? { actor } : {}), exp, ...(role ? { role } : {}), ...(address ? { sphinxAddress: address } : {}), ...(embed ? { embedOrigin: embed } : {}) };
}

/**
 * The login: a key matching `STRUT_API_KEY` buys a session for `ttlMs`
 * (default `sessionTtlMs()`), as the cookie value and the session it
 * names. Undefined for a wrong key, and with no key configured — an open
 * strut has nothing to sign in to.
 */
export function issueSession(key: string, actor?: string, ttlMs = sessionTtlMs()): { token: string; session: Session } | undefined {
  const expected = configuredKey();
  if (!expected || key.length !== expected.length || !timingSafeEqual(Buffer.from(key), Buffer.from(expected))) return undefined;
  return startSession(actor, ttlMs);
}

/** A session for `actor` from now, as the cookie value and what it names. */
function startSession(actor: string | undefined, ttlMs: number, role?: Role, sphinxAddress?: string, embedOrigin?: string): { token: string; session: Session } | undefined {
  const session: Session = { ...(actor ? { actor } : {}), exp: Date.now() + ttlMs, ...(role ? { role } : {}), ...(sphinxAddress ? { sphinxAddress } : {}), ...(embedOrigin ? { embedOrigin } : {}) };
  const token = sessionToken(session);
  return token ? { token, session } : undefined;
}

// ── Sign-in tickets ──────────────────────────────────────────────────────
//
// How a HOST signs one person into strut's own UI in a frame, with no key
// in the browser — the standalone twin of mcp's `/mint-token` JWT handed to
// `/lab/?key=`. The host's server, holding the key, mints a ticket for the
// person (`POST /auth/ticket { actor, role? }`, full scope) and frames
// `<strut>/?ticket=…`; the page trades it ONCE at `POST /auth/session
// { ticket }` for the session cookie the key login sets, naming the
// ticket's actor and role — a member's unless the host said `admin`.
// `strut-ticket.<claims>.<hmac>`, claims `{ actor, role, exp, jti }`,
// signed like a session. A URL can be logged, cached or read by a
// page, so the ticket lives a minute and is good once: a redeemed `jti` is
// remembered, in memory, until its `exp` (a restart forgets them, and a
// ticket from before it may be traded once more within its minute).
// Identity stays the host's: strut takes the actor as the host named it.

const TICKET_PREFIX = "strut-ticket.";
/** A sign-in ticket's life: to load the page, not to keep it. */
export const SIGN_IN_TICKET_MS = 60_000;
/** The `jti`s redeemed, each until its ticket's `exp`. */
const redeemedTickets = new Map<string, number>();

// ── worker invites (plans/human-steps.md §5.8) ──────────────────────────

const INVITE_PREFIX = "strut-invite.";

/** The token a worker invite's link carries to the worker app it opens
 *  (`input=invite=…`): the daemon's invite `code` and the `app` it opens,
 *  signed, so the worker who opens it with it is given invite-only task
 *  types (the task service's `enterInvite`) — one worker per invite, while
 *  the daemon still has it. `types` names exactly the types it gives (none,
 *  `[]`: an invite to open work alone); left out — a token made before
 *  invites named their work — it gives every invite-only type `app` draws.
 *  `exp` fixed by the caller, so a listing's link is the one the worker was
 *  sent. Undefined with no secret to sign it. */
export function inviteToken(code: string, app: string, exp: number, types?: string[]): string | undefined {
  const signed = signClaims("invite", { c: code, a: app, exp, ...(types ? { t: types } : {}) });
  return signed ? `${INVITE_PREFIX}${signed}` : undefined;
}

/** The invite a token names, if it is strut's, signed here and not past its
 *  `exp`; undefined otherwise. `types` only when the token names them. */
export function inviteOf(token: string, now = Date.now()): { code: string; app: string; types?: string[] } | undefined {
  if (typeof token !== "string" || !token.startsWith(INVITE_PREFIX)) return undefined;
  const claims = readClaims("invite", token.slice(INVITE_PREFIX.length), now);
  if (!claims || typeof claims["c"] !== "string" || typeof claims["a"] !== "string") return undefined;
  const t = claims["t"];
  if (t !== undefined && !(Array.isArray(t) && t.every((x) => typeof x === "string"))) return undefined;
  return { code: claims["c"], app: claims["a"], ...(t ? { types: t as string[] } : {}) };
}

// ── web-to-Peel upgrade tokens ───────────────────────────────────────────

const UPGRADE_PREFIX = "strut-upgrade.";

/** Signed token carried in a Peel upgrade invite's `a=` URL (`?upgrade_token=…`),
 *  proving which `p256:…` browser actor created invite `code` so `POST /visitors/session`
 *  can link the arriving Peel account to `fromActor`. */
export function upgradeToken(fromActor: string, code: string, exp: number): string | undefined {
  const signed = signClaims("upgrade", { fromActor, code, exp });
  return signed ? `${UPGRADE_PREFIX}${signed}` : undefined;
}

/** Verify an `upgrade_token` and return its `{ fromActor, code, exp }`, or undefined. */
export function upgradeOf(token: string, now = Date.now()): { fromActor: string; code: string; exp: number } | undefined {
  if (typeof token !== "string" || !token.startsWith(UPGRADE_PREFIX)) return undefined;
  const claims = readClaims("upgrade", token.slice(UPGRADE_PREFIX.length), now);
  const fromActor = claims?.["fromActor"];
  const code = claims?.["code"];
  if (!claims || typeof fromActor !== "string" || !fromActor || typeof code !== "string" || !code) return undefined;
  return { fromActor, code, exp: claims.exp };
}

/** A sign-in ticket for `actor` as `role` (a member unless said),
 *  living `ttlMs` — or undefined with no secret to sign it. A `visitor`'s
 *  ticket buys a visitor's session ("Visitors" below). */
export function signInTicket(actor: string, role: Role = "member", ttlMs = SIGN_IN_TICKET_MS): { ticket: string; exp: number } | undefined {
  const exp = Date.now() + ttlMs;
  const signed = signClaims("ticket", { actor, role, exp, jti: randomBytes(16).toString("base64url") });
  return signed ? { ticket: `${TICKET_PREFIX}${signed}`, exp } : undefined;
}

/** A ticket's claims, if strut signed it, it has not expired and it has
 *  not been traded — without spending it. */
function liveTicket(ticket: string, now: number): { actor: string; role: Role; jti: string; exp: number } | undefined {
  if (!ticket.startsWith(TICKET_PREFIX)) return undefined;
  const claims = readClaims("ticket", ticket.slice(TICKET_PREFIX.length), now);
  const actor = claims?.["actor"];
  const jti = claims?.["jti"];
  const role = claims?.["role"] ?? "member";
  if (!claims || typeof actor !== "string" || !actor || typeof jti !== "string" || !jti || !isRole(role)) return undefined;
  for (const [id, exp] of redeemedTickets) if (exp <= now) redeemedTickets.delete(id);
  return redeemedTickets.has(jti) ? undefined : { actor, role, jti, exp: claims.exp };
}

/**
 * Trade a sign-in ticket for a session naming its actor and role, living
 * `ttlMs` (default `sessionTtlMs()`). Undefined — and nothing remembered —
 * for a ticket that is not one, not strut's, or expired; undefined for one
 * already traded. A ticket that redeems is spent. One that names no role
 * (minted before roles) signs a member in. `embedOrigin`: the host origin
 * the ticket arrived beside (`?embed_origin=`), which the session keeps as
 * the host that frames it — a bare http(s) origin, anything else dropped.
 */
export function redeemSignInTicket(ticket: string, ttlMs = sessionTtlMs(), now = Date.now(), embedOrigin?: unknown): { token: string; session: Session } | undefined {
  const live = liveTicket(ticket, now);
  if (!live) return undefined;
  redeemedTickets.set(live.jti, live.exp);
  return startSession(live.actor, live.role === "visitor" ? visitorSessionMs() : ttlMs, live.role, undefined, bareOrigin(embedOrigin));
}

// ── The host that frames it ──────────────────────────────────────────────
//
// Who may frame strut's UI, and which page an app is told it is shown on
// (`strut/page`), is decided on evidence no page can forge: a host proves
// itself when its SERVER mints a sign-in ticket with the deployment key and
// builds the frame's address around it, `?ticket=…&embed_origin=<its own
// origin>`. So the origin named beside a LIVE ticket (signed here, in its
// minute, not yet traded) is the host's, and the session that ticket buys
// keeps it (`Session.embedOrigin`), for every later load of the page — a
// reload, a frame put back — which carries the cookie and no ticket. A
// page that only names `embed_origin` (a neighbour box framing strut, a
// crafted link) has no ticket to name it beside, and gets nothing.
//
// The UI's HTML then carries, for a strut with a key of its own:
// `Content-Security-Policy: frame-ancestors 'self' <that origin>` (the
// browser refuses every other framer — `'self'` alone with none), and
// `<meta name="strut-embed-origin" content="<that origin>">`, the one
// origin the page posts its location to and takes `embed_page` on
// (web/src/embed.ts). A strut with no key (dev mode, or behind a host's
// gate such as mcp's `/lab`) has no session to ride and no ticket to
// trust: its HTML is as it was, and the host in front decides.

/** `value` as a bare http(s) origin (`https://box.example`), or undefined:
 *  never a path, a query, a credential or another scheme, so it can stand
 *  in a CSP source list and a meta as it is. */
export function bareOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Where a person with no session signs in to this strut: a page of the
 *  host's (`STRUT_SIGN_IN_URL`), which signs them in by its own means and
 *  sends them back with a ticket, to the `next` it was given. Undefined
 *  when unset or not an http(s) URL: the page asks for the key. */
export function signInUrl(): string | undefined {
  const value = bootEnv()["STRUT_SIGN_IN_URL"]?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The host origin strut trusts to frame this request's page: the
 *  `embed_origin` beside a live sign-in ticket on its address (the ticket
 *  is about to make the session, so it wins), else the one this browser's
 *  session keeps. Undefined: none. */
export function trustedEmbedOrigin(c: Context, now = Date.now()): string | undefined {
  const ticket = c.req.query("ticket")?.trim();
  if (ticket && liveTicket(ticket, now)) return bareOrigin(c.req.query("embed_origin"));
  return sessionFromCookie(c.req.header("cookie"))?.embedOrigin;
}

/** The `frame-ancestors` directive for a page of the UI framed by `origin`
 *  (or by strut alone). */
export function frameAncestors(origin: string | undefined): string {
  return `frame-ancestors 'self'${origin ? ` ${origin}` : ""}`;
}

/** Is this WebSocket handshake from a page of another origin? The browser
 *  says so itself (`Sec-Fetch-Site`, anything but `same-origin`); one that
 *  sends no fetch metadata is judged by `Origin` against the host it asked
 *  for (`x-forwarded-host`, else `host`). A client that is no browser sends
 *  neither, and is not. Its upgrade spends none of this origin's cookies:
 *  the caller drops them ("CSRF" (3) above). */
export function foreignUpgrade(headers: Record<string, string | string[] | undefined>): boolean {
  const site = headers["sec-fetch-site"];
  if (typeof site === "string") return site !== "same-origin";
  const origin = headers["origin"];
  if (typeof origin !== "string") return false;
  try {
    const from = new URL(origin).host.toLowerCase();
    const forwarded = headers["x-forwarded-host"];
    const asked = (typeof forwarded === "string" ? forwarded.split(",")[0]!.trim() : "") || (typeof headers["host"] === "string" ? headers["host"] : "");
    return from !== asked.toLowerCase();
  } catch {
    return true;
  }
}

/** The `Set-Cookie` value that stores a session token, or clears it
 *  (`token` undefined). `Secure` on https, where the cookie must never
 *  travel in clear; a local strut is plain http. `name`: the visitor's
 *  cookie is `VISITOR_COOKIE`. */
export function sessionCookie(token: string | undefined, exp: number, secure: boolean, name = SESSION_COOKIE): string {
  const maxAge = token ? Math.max(1, Math.floor((exp - Date.now()) / 1000)) : 0;
  return `${name}=${token ?? ""}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Is this request on https — directly, or behind a proxy that says so? */
export function isSecureRequest(c: Context): boolean {
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  return c.req.url.startsWith("https:");
}

/** The session a `Cookie` header carries, verified — the CSRF rules aside
 *  (for the WebSocket upgrade, a GET; everything else asks `sessionOf`).
 *  `name`: the visitor's cookie is `VISITOR_COOKIE`. */
export function sessionFromCookie(cookie: string | undefined, name = SESSION_COOKIE): Session | undefined {
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value ? verifySessionToken(value) : undefined;
  }
  return undefined;
}

/**
 * The session this request may spend: a valid cookie, honored on a read
 * that is not a file read, or on any request carrying `x-strut-ui: 1` —
 * the CSRF rules above. Undefined otherwise.
 */
export function sessionOf(c: Context): Session | undefined {
  const session = sessionFromCookie(c.req.header("cookie"));
  if (!session) return undefined;
  if (c.req.header(UI_HEADER) === "1") return session;
  const read = c.req.method === "GET" || c.req.method === "HEAD";
  const fileRead = fileScopeOf(c.req.path) || /^\/peers\/[^/]+\/./.test(c.req.path);
  return read && !fileRead ? session : undefined;
}

/** The MEMBER's session this request may spend (`sessionOf`'s rules), if
 *  that is what it carries: a person a host signed in as `member`. */
export function memberOf(c: Context): Session | undefined {
  const session = sessionOf(c);
  return session?.role === "member" ? session : undefined;
}

// ── Visitors (plans/app-repos.md §5) ─────────────────────────────────────
//
// A VISITOR of a public app is someone known only by a key: they sign
// strut's CHALLENGE with it and are then that key's actor here
// (`<scheme>:<public key>`, src/visitors.ts). Or a host that knows the
// person vouches with a sign-in ticket of `role: "visitor"`.
//
// The challenge: `strut-visitor.<claims>.<hmac>`, claims `{ host,
// visitorKey, nonce, exp }`, signed like a sign-in ticket and as stateless.
// It lives a minute and is good ONCE: a redeemed nonce is remembered, in
// memory, until its `exp` — the ticket's `jti` rule.
//
// The session: signed exactly as an admin's or a member's (`role:
// "visitor"`), in a cookie of its own, `strut_visitor`, so a visitor's
// sign-in on a box never replaces the operator's console session on the
// same origin, and `sessionOf` never sees it. A visitor's token is ALSO
// accepted as `Authorization: Bearer <token>` (ruled 2026-11-10, 4): framed
// by a page of another site, the browser drops this site's cookie, so
// strut's host page keeps the token the sign-in returned and sends it.
// Only a visitor's: an admin's or a member's session stays a cookie, under
// the CSRF rules above. The cookie keeps them too: a request that is not a
// read is honored with `x-strut-ui: 1`. A visitor's session lives
// `VISITOR_SESSION_DAYS`: a player signs in once.

const VISITOR_COOKIE = "strut_visitor";
/** How long a visitor's session lives. */
export const VISITOR_SESSION_DAYS = 30;
const visitorSessionMs = () => VISITOR_SESSION_DAYS * 86_400_000;

/** The `Set-Cookie` value that stores a visitor's token, or clears it. */
export function visitorSessionCookie(token: string | undefined, exp: number, secure: boolean): string {
  return sessionCookie(token, exp, secure, VISITOR_COOKIE);
}

/** A visitor's session for `actor` from now, as its token and what it
 *  names (and the Sphinx address it keeps, if any) — or undefined with no
 *  secret to sign it. */
export function startVisitorSession(actor: string, sphinxAddress?: string): { token: string; session: Session } | undefined {
  return startSession(actor, visitorSessionMs(), "visitor", sphinxAddress);
}

/** Where a visitor's token rides when `Authorization` carries something
 *  else: on `POST /public/mcp`, a priced launch's credit token
 *  (`Authorization: L402 …`, plans/paid-runs.md §10). */
export const VISITOR_HEADER = "x-strut-visitor";

/** The VISITOR's session this request carries: a visitor's token as
 *  `Authorization: Bearer` (or `x-strut-visitor`), else the visitor's
 *  cookie under `sessionOf`'s CSRF rules (a read, or `x-strut-ui: 1`).
 *  Only a session of role `visitor` with an actor. */
export function visitorOf(c: Context): Session | undefined {
  const bearer = (c.req.header("authorization") ?? "").match(/^Bearer\s+(\S+)\s*$/i)?.[1] ?? c.req.header(VISITOR_HEADER)?.trim();
  const fromBearer = bearer ? verifySessionToken(bearer) : undefined;
  if (fromBearer) return fromBearer.role === "visitor" && fromBearer.actor ? fromBearer : undefined;
  const session = sessionFromCookie(c.req.header("cookie"), VISITOR_COOKIE);
  if (!session || session.role !== "visitor" || !session.actor) return undefined;
  if (c.req.header(UI_HEADER) === "1" || c.req.method === "GET" || c.req.method === "HEAD") return session;
  return undefined;
}

const CHALLENGE_PREFIX = "strut-visitor.";
/** A challenge's life: to sign, not to keep. */
export const VISITOR_CHALLENGE_MS = 60_000;
/** The nonces redeemed, each until its challenge's `exp`. */
const redeemedChallenges = new Map<string, number>();

/** Whose key signs: the visitor's ROOT key (one actor on every box), or a
 *  child derived from the host (one actor per domain; LUD-05). */
export type VisitorKeyMode = "root" | "domain";

/** What a challenge holds. */
export interface VisitorChallenge {
  host: string;
  visitorKey: VisitorKeyMode;
  nonce: string;
  exp: number;
}

/** A challenge for a visitor of `host`, living a minute — or undefined with
 *  no secret to sign it. */
export function visitorChallenge(host: string, visitorKey: VisitorKeyMode, ttlMs = VISITOR_CHALLENGE_MS): { challenge: string; exp: number } | undefined {
  const exp = Date.now() + ttlMs;
  const signed = signClaims("challenge", { host, visitorKey, nonce: randomBytes(16).toString("hex"), exp });
  return signed ? { challenge: `${CHALLENGE_PREFIX}${signed}`, exp } : undefined;
}

/** A challenge's claims, if strut signed it and it has not expired —
 *  redeemed or not. */
export function readVisitorChallenge(challenge: string, now = Date.now()): VisitorChallenge | undefined {
  if (typeof challenge !== "string" || !challenge.startsWith(CHALLENGE_PREFIX)) return undefined;
  const claims = readClaims("challenge", challenge.slice(CHALLENGE_PREFIX.length), now);
  if (!claims) return undefined;
  const { host, visitorKey, nonce } = claims;
  if (typeof host !== "string" || typeof nonce !== "string" || (visitorKey !== "root" && visitorKey !== "domain")) return undefined;
  return { host, visitorKey, nonce, exp: claims.exp };
}

/** Spend a challenge: its claims, once — undefined for one that is not
 *  strut's, has expired, or was spent. Called once its signature holds, so
 *  a challenge someone only saw cannot be burned. */
export function redeemVisitorChallenge(challenge: string, now = Date.now()): VisitorChallenge | undefined {
  const claims = readVisitorChallenge(challenge, now);
  return claims && spendNonce(claims.nonce, claims.exp, now) ? claims : undefined;
}

/** Remembers `nonce` until `exp`: true the first time, false after. */
function spendNonce(nonce: string, exp: number, now: number): boolean {
  for (const [n, e] of redeemedChallenges) if (e <= now) redeemedChallenges.delete(n);
  if (redeemedChallenges.has(nonce)) return false;
  redeemedChallenges.set(nonce, exp);
  return true;
}

// ── Link challenges (plans/people-and-hosts.md §2.1) ─────────────────────
//
// Peel links its Sphinx key to a person here by SIGNING a link challenge:
// `strut-link.<claims>.<hmac>`, claims `{ host, actor?, name?, role?, nonce,
// exp }`. The person's own signed-in page mints one naming them
// (`account/link`, ten minutes): `POST /people/link` links the key that
// signed it to `actor`. `role: "admin"`: whoever minted it vouched that the
// person is an admin here, as a host's sign-in ticket does, and the link
// keeps it (plans/member-rights.md, "An admin in Peel").
// `GET /people/challenge` mints one naming nobody (a minute): Peel signs it
// again for a new token (`POST /people/token`). Stateless, and good ONCE, as
// a visitor's challenge is.

const LINK_PREFIX = "strut-link.";
/** How long a challenge that links a key may wait for Peel. */
export const LINK_CHALLENGE_MS = 10 * 60_000;
/** How long a challenge that renews a token lives: to sign, not to keep. */
export const RENEW_CHALLENGE_MS = 60_000;

/** What a link challenge holds: the box it is for, and the person it
 *  links (with the name Peel shows, and `admin` when the minter vouched they
 *  are one), or nobody (a renewal). */
export interface LinkChallenge {
  host: string;
  actor?: string;
  name?: string;
  role?: "admin";
  nonce: string;
  exp: number;
}

/** A link challenge for `host`, naming `actor` (and their `name` and
 *  `role`) or nobody, living `ttlMs` — or undefined with no secret to sign
 *  it. */
export function linkChallenge(claims: { host: string; actor?: string; name?: string; role?: "admin" }, ttlMs = LINK_CHALLENGE_MS): { challenge: string; exp: number } | undefined {
  const exp = Date.now() + ttlMs;
  const signed = signClaims("link", { ...claims, nonce: randomBytes(16).toString("hex"), exp });
  return signed ? { challenge: `${LINK_PREFIX}${signed}`, exp } : undefined;
}

/** A link challenge's claims, if strut signed it and it has not expired —
 *  spent or not. */
export function readLinkChallenge(challenge: unknown, now = Date.now()): LinkChallenge | undefined {
  if (typeof challenge !== "string" || !challenge.startsWith(LINK_PREFIX)) return undefined;
  const claims = readClaims("link", challenge.slice(LINK_PREFIX.length), now);
  if (!claims) return undefined;
  const { host, actor, name, role, nonce } = claims;
  if (typeof host !== "string" || typeof nonce !== "string" || (actor !== undefined && typeof actor !== "string") || (name !== undefined && typeof name !== "string") || (role !== undefined && role !== "admin")) return undefined;
  return { host, ...(actor ? { actor } : {}), ...(name ? { name } : {}), ...(role ? { role } : {}), nonce, exp: claims.exp };
}

/** Why `readLinkChallenge` refuses a challenge, for logs only (call it on the
 *  failure path): malformed, bad_signature or expired — undefined if it reads. */
export function linkChallengeFault(challenge: unknown, now = Date.now()): "malformed" | "bad_signature" | "expired" | undefined {
  if (typeof challenge !== "string" || !challenge.startsWith(LINK_PREFIX)) return "malformed";
  const token = challenge.slice(LINK_PREFIX.length);
  const secret = tokenSecret();
  const dot = token.indexOf(".");
  if (!secret || dot <= 0) return "malformed";
  const payload = token.slice(0, dot);
  const got = token.slice(dot + 1);
  const expected = sign("link", payload, secret);
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return "bad_signature";
  try {
    const exp = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown } | null)?.exp;
    if (typeof exp !== "number") return "malformed";
    if (!(exp > now)) return "expired";
  } catch {
    return "malformed";
  }
  return readLinkChallenge(challenge, now) ? undefined : "malformed";
}

/** Spend a link challenge: its claims, once. Called once its signature
 *  holds, so a challenge someone only saw cannot be burned. */
export function redeemLinkChallenge(challenge: unknown, now = Date.now()): LinkChallenge | undefined {
  const claims = readLinkChallenge(challenge, now);
  return claims && spendNonce(claims.nonce, claims.exp, now) ? claims : undefined;
}

// ── Person tokens ────────────────────────────────────────────────────────
//
// The peer key stands for a STRUT, and its request names a person only by
// `x-strut-actor`, which the calling strut sets to whoever its run is for:
// any strut holding the key can name anyone. A PERSON TOKEN is the peer key
// attenuated to one actor (plans/chained-orchestrators.md §2, §4): its
// request is `peer:person`, its actor is the one it was minted for, and no
// header changes that. It is what a person's own strut (a laptop) holds in
// its peer record for this one, the standalone twin of mcp's `lab:peer`
// JWT with a `sub`. `POST /peers/tokens { actor, days? }` mints one (`full`
// scope only). Signed like a session — `strut-person.<claims>.<hmac>` under
// the file token's secret — and stateless like one: no store, and rotating
// the secret revokes every one. Bearer only: a token a machine holds for
// weeks never rides in a URL.

const PERSON_PREFIX = "strut-person.";
/** A person token's default life, mcp's `lab:peer` default. */
export const PERSON_TOKEN_DAYS = 60;
/** The life of the token Peel holds for a link (plans/people-and-hosts.md
 *  §2.1): Peel renews it by signing again. */
export const LINKED_TOKEN_DAYS = 7;

/** What a person token holds: the actor, and when it ends (ms). A token
 *  Peel holds for a link also names the account (`sphinx:<66 hex>`): it
 *  holds only while that account is linked to the actor (the gate checks).
 *  `apps`: minted for the apps alone (`POST /peers/tokens { apps: true }`),
 *  it opens what a member's session opens and nothing else (the gate); a
 *  list of app names (`{ apps: ["stakwork/stakwork/customer"] }`), those
 *  apps alone of them. */
export interface PersonToken {
  actor: string;
  exp: number;
  account?: string;
  apps?: true | string[];
}

/** The apps a person token was minted for by name (`apps: [...]`), or
 *  undefined when it names none: a plain token, or one for every app. */
export const namedAppsOf = (person: PersonToken | undefined): readonly string[] | undefined => (Array.isArray(person?.apps) ? person.apps : undefined);

/** A person token for `actor`, living `ttlMs` — or undefined with no
 *  secret to sign it (dev mode with no `STRUT_SECRET_KEY`). `secret` is for
 *  a process that mints for a strut it is not (`strut move serve`, before the
 *  strut it receives has started): that strut's `STRUT_API_KEY`, else its
 *  `STRUT_SECRET_KEY`, as `tokenSecret` picks. `account`: the linked
 *  account the token stands on (§2.1). `apps`: the apps alone
 *  (`PersonToken`). */
export function personToken(actor: string, ttlMs = PERSON_TOKEN_DAYS * 86_400_000, opts: { secret?: string; account?: string; apps?: boolean | readonly string[] } = {}): { token: string; exp: number } | undefined {
  // An empty list would name no app, and read as no claim at all: every route.
  if (Array.isArray(opts.apps) && !opts.apps.length) throw new Error("personToken: apps names at least one app");
  const exp = Date.now() + ttlMs;
  const apps = opts.apps === true ? { apps: true } : Array.isArray(opts.apps) ? { apps: [...opts.apps] } : {};
  const signed = signClaims("person", { actor, exp, ...(opts.account ? { account: opts.account } : {}), ...apps }, opts.secret ?? tokenSecret());
  return signed ? { token: `${PERSON_PREFIX}${signed}`, exp } : undefined;
}

/** The person a token names, if it is one, its signature holds and it has
 *  not expired; undefined otherwise. */
export function verifyPersonToken(token: string, now = Date.now()): PersonToken | undefined {
  if (!token.startsWith(PERSON_PREFIX)) return undefined;
  const claims = readClaims("person", token.slice(PERSON_PREFIX.length), now);
  if (!claims || typeof claims.actor !== "string" || !claims.actor) return undefined;
  if (claims["account"] !== undefined && typeof claims["account"] !== "string") return undefined;
  const apps = claims["apps"];
  const named = Array.isArray(apps) && apps.length > 0 && apps.every((a) => typeof a === "string" && a.length > 0);
  if (apps !== undefined && apps !== true && !named) return undefined;
  return {
    actor: claims.actor,
    exp: claims.exp,
    ...(claims["account"] ? { account: claims["account"] as string } : {}),
    ...(apps === true ? { apps: true as const } : named ? { apps: [...(apps as string[])] } : {}),
  };
}

/** Who a person token names, UNCHECKED: for the strut that HOLDS one for
 *  another strut (its peer record), whose secret cannot verify it. Good for
 *  knowing who we are there, never for letting anyone in. */
export function personNamedBy(token: string): string | undefined {
  if (!token.startsWith(PERSON_PREFIX)) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(token.slice(PERSON_PREFIX.length).split(".")[0]!, "base64url").toString("utf8")) as { actor?: unknown } | null;
    return typeof claims?.actor === "string" && claims.actor ? claims.actor : undefined;
  } catch {
    return undefined;
  }
}

/** The person token this request carries as `Authorization: Bearer`,
 *  verified — never `?key=`. */
export function personOf(c: Context): PersonToken | undefined {
  const match = (c.req.header("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token ? verifyPersonToken(token) : undefined;
}

// ── Catalog read tokens ──────────────────────────────────────────────────
//
// What a SUBSCRIBER holds to read this strut's published catalog and the
// archives it names (plans/marketplace.md §12.1): §6's package token,
// narrowed to one catalog. `strut-catalog.<claims>.<hmac>` — the publisher
// key, who it was minted for, when it ends — signed like a person token
// and as stateless: rotating the secret ends every one. It is a read of two
// routes, `GET /packages/catalog` and `GET /packages/:publisher/:name/archive`
// (a digest the catalog names), taken as `?t=` — what a host's gate in
// front of strut hands through, as it does a file token — and nothing
// else: no run, no workflow, no launch. Leaked, it is worth the packages,
// which every subscriber holds anyway. `POST /publisher/tokens { subscriber,
// days? }` mints one (`full` scope only). The PUBLIC catalog and the
// archives it names need no token: `?public=1` (`publicPackageRead`).

const CATALOG_PREFIX = "strut-catalog.";
/** A catalog token's default life, a person token's. */
export const CATALOG_TOKEN_DAYS = 60;
/** The routes a catalog token opens. */
export const CATALOG_TOKEN_PATH = /^\/packages\/(?:catalog|[^/]+\/[^/]+\/archive)$/;

export interface CatalogToken {
  /** The publisher key whose catalog it reads. */
  key: string;
  /** Who it was minted for: what a fleet's operator names the subscriber by. */
  subscriber: string;
  exp: number;
}

/** A catalog token, living `ttlMs` — or undefined with no secret to sign it. */
export function catalogToken(key: string, subscriber: string, ttlMs = CATALOG_TOKEN_DAYS * 86_400_000): { token: string; exp: number } | undefined {
  const exp = Date.now() + ttlMs;
  const signed = signClaims("catalog", { key, subscriber, exp });
  return signed ? { token: `${CATALOG_PREFIX}${signed}`, exp } : undefined;
}

export function verifyCatalogToken(token: string, now = Date.now()): CatalogToken | undefined {
  if (!token.startsWith(CATALOG_PREFIX)) return undefined;
  const claims = readClaims("catalog", token.slice(CATALOG_PREFIX.length), now);
  if (!claims || typeof claims["key"] !== "string" || typeof claims["subscriber"] !== "string") return undefined;
  return { key: claims["key"], subscriber: claims["subscriber"], exp: claims.exp };
}

/** The catalog token a READ of one of its routes carries as `?t=`, verified. */
export function catalogTokenOf(c: Context): CatalogToken | undefined {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return undefined;
  if (!CATALOG_TOKEN_PATH.test(c.req.path)) return undefined;
  const t = c.req.query("t")?.trim();
  return t ? verifyCatalogToken(t) : undefined;
}

/**
 * A PUBLIC read of the same two routes (plans/marketplace.md §13, "One
 * publisher, two keys"): `?public=1` asks for the catalog the PUBLIC key
 * seals, or an archive it lists, and carries no credential. The routes
 * serve nothing but what that card lists, whatever the gate's mode, so a
 * host's gate hands such a read through as it does a `?t=` one.
 */
export function publicPackageRead(c: Context): boolean {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  if (!CATALOG_TOKEN_PATH.test(c.req.path)) return false;
  return c.req.query("public") !== undefined;
}

// ── Channel tickets ──────────────────────────────────────────────────────
//
// What a BROWSER host opens an app's channel socket with
// (plans/app-channels.md §2): `GET /channels?ticket=…`, since a browser
// cannot set a header on an upgrade, and Hive's page has no strut
// credential at all — its server mints the ticket with the swarm key and
// the member as `x-strut-actor`. `strut-channel.<claims>.<hmac>`: the
// viewer, the app and version the host is showing, and an end a minute
// out — long enough to connect, and the socket outlives it. Signed like a
// person token and as stateless. It opens that one socket and nothing
// else. With no secret to sign under (dev mode, where the gate is open)
// the ticket is the claims alone, `strut-channel.<claims>.`, taken at its
// word — the posture an app's identity has there.

const CHANNEL_PREFIX = "strut-channel.";
/** A ticket's life: to connect, not to stay connected. */
export const CHANNEL_TICKET_MS = 60_000;
/** The one route a ticket opens. */
export const CHANNEL_SOCKET_PATH = "/channels";

export interface ChannelTicket {
  /** The viewer the host vouched for. */
  actor?: string;
  /** The app the host is showing, at the version it shows. */
  app: string;
  version: string;
  /** The peer the app lives on (plans/app-channels.md §4): this strut relays
   *  the socket there. Absent: an app of this strut's own. */
  peer?: string;
  exp: number;
}

/** A ticket for `claims`, living `ttlMs`. */
export function channelTicket(claims: { actor?: string; app: string; version: string; peer?: string }, ttlMs = CHANNEL_TICKET_MS): { ticket: string; exp: number } {
  const exp = Date.now() + ttlMs;
  const body = {
    ...(claims.actor !== undefined ? { actor: claims.actor } : {}),
    app: claims.app,
    version: claims.version,
    ...(claims.peer !== undefined ? { peer: claims.peer } : {}),
    exp,
  };
  return { ticket: prefixedToken("channel", CHANNEL_PREFIX, body), exp };
}

/** `<prefix><claims>.<hmac>`, or `<prefix><claims>.` with no secret to sign
 *  under (dev mode, the gate open): what a channel ticket and a device token
 *  are made of. */
function prefixedToken(kind: ClaimsKind, prefix: string, body: Record<string, unknown>): string {
  return `${prefix}${signClaims(kind, body) ?? `${Buffer.from(JSON.stringify(body)).toString("base64url")}.`}`;
}

/** The claims of a `prefixedToken`, if strut can vouch for them and they
 *  have not expired: signed when there is a secret, taken at their word
 *  (unsigned) only when there is none. */
function readPrefixedToken(kind: ClaimsKind, prefix: string, token: string, now: number): Record<string, unknown> | undefined {
  if (!token.startsWith(prefix)) return undefined;
  const rest = token.slice(prefix.length);
  if (tokenSecret()) return readClaims(kind, rest, now);
  if (!rest.endsWith(".") || rest.indexOf(".") !== rest.length - 1) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(rest.slice(0, -1), "base64url").toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && typeof (parsed as { exp?: unknown }).exp === "number" && (parsed as { exp: number }).exp > now) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not a token
  }
  return undefined;
}

/** The ticket's claims, if strut can vouch for it and it has not expired. */
export function verifyChannelTicket(ticket: string, now = Date.now()): ChannelTicket | undefined {
  const claims = readPrefixedToken("channel", CHANNEL_PREFIX, ticket, now);
  if (!claims || typeof claims["app"] !== "string" || !claims["app"] || typeof claims["version"] !== "string" || !claims["version"]) return undefined;
  const actor = claims["actor"];
  if (actor !== undefined && (typeof actor !== "string" || !actor)) return undefined;
  const peer = claims["peer"];
  if (peer !== undefined && (typeof peer !== "string" || !peer)) return undefined;
  return {
    ...(typeof actor === "string" ? { actor } : {}),
    app: claims["app"],
    version: claims["version"],
    ...(typeof peer === "string" ? { peer } : {}),
    exp: claims["exp"] as number,
  };
}

/** What a channel name is derived under when strut has no secret (dev
 *  mode, the gate open: anyone may read every channel anyway). */
const DEV_CHANNEL_KEY = "strut-dev-channel-key";

/** A channel name only an app's own code can work out (`channel/derive`,
 *  plans/app-channels.md §6): `HMAC(app key, scope)`, the app key being
 *  `HMAC(secret, "channel:" + app)` under the file token's secret — 128
 *  bits as hex, a name the channel format takes. Nothing is stored: the same
 *  app and scope always give the same name, and rotating the secret moves
 *  every derived room. */
export function derivedChannelName(app: string, scope: string): string {
  const appKey = createHmac("sha256", tokenSecret() ?? DEV_CHANNEL_KEY).update(`channel:${app}`).digest();
  return createHmac("sha256", appKey).update(scope).digest("hex").slice(0, 32);
}

/** The ticket an upgrade of the channel socket carries as `?ticket=`, verified. */
export function channelTicketOf(c: Context): ChannelTicket | undefined {
  if (c.req.method !== "GET" || c.req.path !== CHANNEL_SOCKET_PATH) return undefined;
  const t = c.req.query("ticket")?.trim();
  return t ? verifyChannelTicket(t) : undefined;
}

// ── Device tokens ────────────────────────────────────────────────────────
//
// What a DEVICE that is not a browser page — a robot, a sensor, a kiosk —
// joins an app's channel with (plans/app-channels.md §6): `GET
// /channels/device?token=…`. The app's own code mints it
// (`channel/device-token`) for ONE channel and one device id:
// `strut-device.<claims>.<hmac>`, signed and unsigned like a channel ticket.
// Unlike a ticket it bounds the socket too: the socket is closed when the
// token's end passes, and the device connects again with a fresh one.

const DEVICE_PREFIX = "strut-device.";
/** A device token's default life. */
export const DEVICE_TOKEN_MS = 10 * 60_000;
/** The longest a device token lives, and so how long a revoke of its
 *  device is remembered (`Channels.deviceRevoked`). */
export const DEVICE_TOKEN_MAX_MS = 24 * 3_600_000;
/** The one route a device token opens. */
export const DEVICE_SOCKET_PATH = "/channels/device";

export interface DeviceToken {
  /** The app whose channel it opens, at the version that minted it. */
  app: string;
  version: string;
  /** The one channel the socket is in. */
  channel: string;
  /** What its messages are stamped with: `from: { device }`. */
  device: string;
  /** When it was minted (ms): a revoke of its device after this refuses it. */
  iat: number;
  exp: number;
}

/** A device token for `claims`, living `ttlMs` (at most `DEVICE_TOKEN_MAX_MS`). */
export function deviceToken(claims: { app: string; version: string; channel: string; device: string }, ttlMs = DEVICE_TOKEN_MS): { token: string; exp: number } {
  const iat = Date.now();
  const exp = iat + Math.min(ttlMs, DEVICE_TOKEN_MAX_MS);
  const body = { app: claims.app, version: claims.version, channel: claims.channel, device: claims.device, iat, exp };
  return { token: prefixedToken("device", DEVICE_PREFIX, body), exp };
}

/** The token's claims, if strut can vouch for it and it has not expired. */
export function verifyDeviceToken(token: string, now = Date.now()): DeviceToken | undefined {
  const claims = readPrefixedToken("device", DEVICE_PREFIX, token, now);
  if (!claims) return undefined;
  const { app, version, channel, device, iat, exp } = claims;
  for (const v of [app, version, channel, device]) if (typeof v !== "string" || !v) return undefined;
  if (typeof iat !== "number") return undefined;
  return { app: app as string, version: version as string, channel: channel as string, device: device as string, iat, exp: exp as number };
}

/** The token an upgrade of the device socket carries as `?token=`, verified. */
export function deviceTokenOf(c: Context): DeviceToken | undefined {
  if (c.req.method !== "GET" || c.req.path !== DEVICE_SOCKET_PATH) return undefined;
  const t = c.req.query("token")?.trim();
  return t ? verifyDeviceToken(t) : undefined;
}

// ── Paired devices (src/devices.ts) ──────────────────────────────────────
//
// A device that is not a page — a robot — PAIRS with one app, as a TV pairs:
// it asks for a code (`POST /devices/pair`), shows it on its own screen, an
// admin types it into the app (`device/pair`), and the device's poll
// (`POST /devices/pair/token`) gets its PAIRED TOKEN:
// `strut-paired.<claims>.<hmac>`, claims `{ device, app, exp }`, signed and
// unsigned like a device token. The pairing is a linked account
// (`device:<id>`, people.db), and the gate holds the token to that link on
// every request, as it holds Peel's: removing the device ends it at once,
// so it lives for years. Bearer only. Past the gate it is a HOST's call
// (host `device`, its account the device's), on `POST /mcp` alone, to the
// app that paired it: the steps that app's `hosts.device` lists.

const PAIRED_PREFIX = "strut-paired.";
/** How long a paired token lives: the link, not the clock, ends it. */
export const PAIRED_TOKEN_DAYS = 5 * 365;
/** The host name a paired device's calls go by (`hosts.device` in an
 *  app.yaml), and the kind of account it is (`device:<id>`). No host key
 *  takes it (`hostKeys`). */
export const DEVICE_HOST = "device";

/** What a paired token holds: the device's id and the app it paired with. */
export interface PairedToken {
  device: string;
  app: string;
  exp: number;
}

/** A paired token for `device` on `app`. */
export function pairedToken(claims: { device: string; app: string }, ttlMs = PAIRED_TOKEN_DAYS * 86_400_000): { token: string; exp: number } {
  const exp = Date.now() + ttlMs;
  return { token: prefixedToken("paired", PAIRED_PREFIX, { device: claims.device, app: claims.app, exp }), exp };
}

/** The token's claims, if strut can vouch for it and it has not expired. */
export function verifyPairedToken(token: string, now = Date.now()): PairedToken | undefined {
  const claims = readPrefixedToken("paired", PAIRED_PREFIX, token, now);
  if (!claims) return undefined;
  const { device, app, exp } = claims;
  if (typeof device !== "string" || !device || typeof app !== "string" || !app) return undefined;
  return { device, app, exp: exp as number };
}

/** The paired token this request carries as `Authorization: Bearer`. */
export function pairedOf(c: Context): PairedToken | undefined {
  const match = (c.req.header("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token?.startsWith(PAIRED_PREFIX) ? verifyPairedToken(token) : undefined;
}

const PAIR_PREFIX = "strut-pair.";

/** What a device polls with while its code waits (`POST /devices/pair/token`):
 *  the id the pairing will give it, for as long as the code lives. */
export interface PairPoll {
  device: string;
  nonce: string;
  exp: number;
}

/** A poll handle for `device`, ending at `exp`. */
export function pairPoll(device: string, exp: number): string {
  return prefixedToken("pair", PAIR_PREFIX, { device, nonce: randomBytes(12).toString("hex"), exp });
}

/** A poll handle's claims, if strut can vouch for it and it has not expired. */
export function readPairPoll(poll: unknown, now = Date.now()): PairPoll | undefined {
  if (typeof poll !== "string") return undefined;
  const claims = readPrefixedToken("pair", PAIR_PREFIX, poll.trim(), now);
  if (!claims || typeof claims["device"] !== "string" || !claims["device"] || typeof claims["nonce"] !== "string") return undefined;
  return { device: claims["device"], nonce: claims["nonce"], exp: claims["exp"] as number };
}

/** Spend a poll handle that has been answered with a token: true once. */
export function spendPairPoll(poll: PairPoll, now = Date.now()): boolean {
  return spendNonce(`pair:${poll.nonce}`, poll.exp, now);
}

/**
 * `STRUT_MOTHERSHIP_REQUIRED=1`: every LLM call must have someone to bill.
 * Read by the Mothership module (a call with no principal, or no delegation
 * for it, is a step error) and by the scheduler (an automation on an
 * ownerless workflow is refused at the door instead of dying at its first
 * LLM step) — see plans/mothership-cost-control.md §2.
 */
export function principalRequired(): boolean {
  return bootEnv()["STRUT_MOTHERSHIP_REQUIRED"] === "1";
}

/** Test-only: reset the one-time-warning state so tests stay deterministic. */
export function _resetAuthState(): void {
  warned = false;
}
