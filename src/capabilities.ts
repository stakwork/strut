import type { SttService } from "./audio/stt.js";
import type { SessionsCapability } from "./session-store.js";
import { jobsCapability, type JobsCapability } from "./jobs.js";
import type { PeersCapability } from "./peers.js";
import type { HistoryCapability } from "./history.js";
import type { Channels } from "./channels.js";
import type { InboxCapability } from "./inbox.js";
import type { DevicesCapability } from "./devices.js";
import type { SharedData } from "./apps/shared-data.js";
import type { AppDatabases } from "./apps/data.js";
import type { PackagesCapability } from "./packages/indexes.js";
import type { TurnDoorsCapability } from "./turn-doors.js";
import type { FileLinksCapability } from "./file-links.js";
// Type-only: the graph backend stays a lazy, opt-in dependency.
import type { GraphBackend } from "./graph/backend.js";
import type { StrutBrowser } from "./browser/service.js";
import type { LlmGrants, ModelCatalog } from "./llm.js";
/**
 * Standard "capabilities" — the small, generic, host-owned services that
 * LLM-authored adapter STEPS build on (see AGENTS.md "step vs service").
 *
 * An adapter step reaches the outside world through `ctx.services.http` (a
 * fetch-like transport) and `ctx.services.secrets` (credential access), never
 * the global `fetch` / `process.env` directly. Routing I/O through these two
 * capabilities is what makes an adapter:
 *   - **recordable** — `http` returns a PLAIN serializable object (a real
 *     `fetch` Response can't be written to a cassette), so the record/replay
 *     wrapper (`cassette.ts`) can capture and replay it; and
 *   - **leak-free** — secrets flow through one boundary, so the recorder knows
 *     exactly which values to scrub out of the cassette.
 *
 * These are the DEFAULT implementations the standard server injects. Consumers
 * using strut as a library can spread them into — or override them within —
 * their own typed services bag.
 */

import { mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import {
  dirname as pathDirname,
  join as pathJoin,
  relative as pathRelative,
  resolve as pathResolve,
  sep as pathSep,
} from "node:path";
import { runProcess, startLocal, type ProcessRequest, type ProcessResult, type StartProgram } from "./shell.js";
import { bootEnv, hiddenFromSteps } from "./env.js";
import { pathInside } from "./links.js";
import { isValidSecretName } from "./secret-store.js";
import { strutGitSecret, tokenHost, type GitHostsCapability, type GitSecretOf } from "./git-hosts.js";
import { loginOf, type GitLocal, type MachineLogin } from "./git-login.js";
import type { LightningCapability } from "./payments/lightning.js";
import type { SphinxCapability } from "./payments/sphinx-dm.js";
import type { PlacesCapability } from "./people.js";
import type { EarningsQuery, EarningsView } from "./payments/earnings.js";
import type { PayCapability, PayDoor } from "./payments/package-pay.js";
import type { InvitesCapability, InvitesDoor } from "./payments/package-invites.js";
import type { HumanAsks, HumanStart, HumanStarts } from "./human-provider.js";
import type { PublicViewCapability } from "./public-view.js";
import type { RemoteCapability } from "./remote.js";
import type { KnowledgeCapability } from "./knowledge.js";
import type { TrialsCapability } from "./trials.js";
import type { BranchesCapability } from "./branches.js";
import type { ConceptSources } from "./concept-sources.js";
import type { ConceptFiles } from "./concept-seed.js";
import type { NodeFilesCapability } from "./node-files.js";
import type { CheckSpecInput, ClaimListing, ClaimsResult } from "./claims-authoring.js";
import type { NodeVerifyResult } from "./verify.js";
import type { StepContext } from "./core.js";

// ── secrets ────────────────────────────────────────────────────────────────

/** Credential access. The single boundary through which adapters read secrets
 *  (API keys, tokens). Backed by `process.env` by default; back it with a
 *  persisted {@link SecretReadable} (e.g. a `SecretStore`) for UI-managed
 *  secrets — without touching any adapter. */
export interface SecretsCapability {
  get(name: string): Promise<string | undefined>;
  /** The same boundary bound to one principal (plans/code-change.md §3.2):
   *  `get(name)` resolves that actor's secret first, then whatever this
   *  capability resolves. The runner calls it once per run with the run's
   *  principal, so a step never does — it just reads `secrets.get(NAME)`.
   *  Absent when the deployment has no actor secrets. */
  forPrincipal?(principal: string): SecretsCapability;
  /** The run's token for the git repository at `url`: the secret that
   *  serves the URL's host (src/git-hosts.ts — strut's own `github.com` →
   *  `GITHUB_TOKEN`, and each installed package's `provides.git`), read as
   *  `get` reads it. Undefined for a host no secret serves, a URL that is
   *  not https (or http to this machine), or a secret with no value. On
   *  every capability strut builds; on a PACKAGE's step only when its
   *  package says `requires.git: true` (src/packages/fence.ts). Strut's own
   *  git steps read it however they are called (`gitTokens`). */
  git?(url: string): Promise<string | undefined>;
  /** The run's PERSON's own values — their actor secrets
   *  (src/actor-secrets.ts) — apart from the deployment's: what "connected
   *  as" reads, what Disconnect deletes, what a person pastes. Only on a
   *  PACKAGE's step, for the names its package provides (`provides.secrets`,
   *  src/packages/fence.ts), in a run or call that has a principal — that
   *  principal's alone: a package's step cannot re-bind its view. */
  own?: SecretScope;
  /** The DEPLOYMENT's values, apart from any person's: a read is what a run
   *  with no value of its own reads (the store, then strut's environment);
   *  a write is the store's. Only on a package's step called from that
   *  package's own `admin: true` app shown to an admin (src/apps/tools.ts),
   *  for the names it provides — never in a workflow run, an agent's tool
   *  call or a member's call. */
  deployment?: SecretScope;
}

/** One holder's secret values, apart from any other's
 *  (`SecretsCapability.own`, `.deployment`): what `GET`, `PUT` and `DELETE`
 *  of `/actors/:actor/secrets/:name` and `/secrets/:name` do, from a step.
 *  A name is a secret's name (letters, digits and `_`) that some step may
 *  read (`hiddenFromSteps`, env.ts), else `secret_name:`; a value is a
 *  non-empty string, else `secret_empty:`. Nothing here logs or returns a
 *  value: a step that reads one decides what its output says. */
export interface SecretScope {
  /** This holder's value, or undefined: never another holder's. */
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  /** Whether this holder had one. */
  delete(name: string): Promise<boolean>;
}

/** The narrow read surface a secrets capability needs from a backing store —
 *  satisfied by `SecretStore` (secret-store.ts) without importing it here. */
export interface SecretReadable {
  get(name: string): Promise<string | undefined>;
}

/** The read surface of an actor-secret store (actor-secrets.ts). */
export interface ActorSecretReadable {
  get(actor: string, name: string): Promise<string | undefined>;
}

/** The read surface of a package-secret store (package-secrets.ts). */
export interface PackageSecretReadable {
  get(pkg: string, name: string): Promise<string | undefined>;
}

/** A store the capability can also WRITE (a `SecretStore`): what makes
 *  `deployment` possible. */
interface SecretWritable extends SecretReadable {
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}

/** An actor-secret store the capability can also write: what makes `own`
 *  possible. */
interface ActorSecretWritable extends ActorSecretReadable {
  set(actor: string, name: string, value: string): Promise<void>;
  delete(actor: string, name: string): Promise<boolean>;
}

const writes = (store: unknown): boolean => {
  const s = store as { set?: unknown; delete?: unknown } | undefined;
  return typeof s?.set === "function" && typeof s.delete === "function";
};

/**
 * What strut's own capability can WRITE, kept OFF the object a step sees, so
 * no step reaches it by reading `ctx.services`: a package's step gets it
 * through its fence alone (`secretScopesOf`, src/packages/fence.ts), as
 * `own` and `deployment`, for the names its package provides. Neither
 * function below is exported from strut's index, so a step's `import
 * "strut"` reaches neither. Not isolation — a step has `shell` — but the
 * door a step is given says what it may do.
 */
export interface SecretScopes {
  /** The principal's own: set on a capability bound to one (`forPrincipal`). */
  own?: SecretScope;
  /** The deployment's: set where the capability's store writes. */
  deployment?: SecretScope;
  /** The package whose own `admin: true` app this call is, shown to an
   *  admin (`adminSecrets`): the one package whose steps get `deployment`. */
  admin?: string;
  /** A package's own value (package-secrets.ts): the fence reads it before
   *  anyone else's, for that package's steps alone. */
  ofPackage?: (pkg: string, name: string) => Promise<string | undefined>;
  /** The token for a repository URL's host, as this capability reads it:
   *  what `gitTokens` answers strut's own git steps. Kept on a package
   *  step's fenced view too (`keepGitTokens`), which may hold no `git`. */
  git?: (url: string) => Promise<string | undefined>;
  /** On a package step's view: the run's own `shell` and `http`, the only
   *  doors strut's git steps hand that token through — never ones the step
   *  passes in the ctx it calls them with (`gitVia`). */
  gitVia?: { shell?: ShellCapability; http?: HttpCapability };
  /** A person's own machine (`STRUT_GIT_LOCAL`): with no token for a
   *  host, git keeps this machine's own credentials (`gitLocalOf`). */
  gitLocal?: true;
  /** There, the machine's own git login for a host (src/git-login.ts):
   *  what a secret serving that host reads with no value of its own. */
  login?: MachineLogin;
}
const SCOPES = new WeakMap<SecretsCapability, SecretScopes>();

/** The scopes behind a capability strut built, for the fence. */
export function secretScopesOf(cap: SecretsCapability | undefined): Readonly<SecretScopes> | undefined {
  return cap ? SCOPES.get(cap) : undefined;
}

/** `name` as a step of the package `pkg` reads it from `cap`: the package's
 *  own value (package-secrets.ts), else the one everybody reads. */
export async function secretFor(cap: SecretsCapability | undefined, pkg: string, name: string): Promise<string | undefined> {
  return (await secretScopesOf(cap)?.ofPackage?.(pkg, name)) ?? cap?.get(name);
}

/** The token for a repository URL's host as `cap` reads it: what strut's
 *  own git steps and `git+` sources hand git, whoever calls them. A
 *  package's step that calls `git/checkout` with its own ctx passes its
 *  fenced view, which answers this though the step itself holds no `git`
 *  (src/packages/fence.ts): it may USE the run's token through strut's
 *  steps, never see it. A capability strut did not build answers with its
 *  own `git`, else strut's own map (`github.com` → `GITHUB_TOKEN`) through
 *  its `get`. */
export function gitTokens(cap: SecretsCapability | undefined): (url: string) => Promise<string | undefined> {
  const kept = cap ? (SCOPES.get(cap)?.git ?? cap.git?.bind(cap)) : undefined;
  if (kept) return kept;
  return async (url) => {
    const name = strutGitSecret(url);
    return name && cap ? cap.get(name) : undefined;
  };
}

/** `view` answers `gitTokens` as `from` does: the fence's view of a
 *  package's step, so strut's git steps it calls still read the run's
 *  token — and hand it only through `via`, the run's own shell and http,
 *  whatever the step puts in the ctx it calls them with. */
export function keepGitTokens(view: SecretsCapability, from: SecretsCapability, via: { shell?: ShellCapability; http?: HttpCapability }): void {
  const login = machineLoginOf(from);
  SCOPES.set(view, { ...SCOPES.get(view), git: gitTokens(from), gitVia: via, ...(gitLocalOf(from) ? { gitLocal: true as const } : {}), ...(login ? { login } : {}) });
}

/** Whether a run with no token for a host keeps this machine's own git
 *  credentials: a person's own machine, where the server says so
 *  (`STRUT_GIT_LOCAL`). Only strut sets it, on a capability it builds:
 *  never a step. */
export const gitLocalOf = (cap: SecretsCapability | undefined): boolean => !!(cap && SCOPES.get(cap)?.gitLocal);

/** On a person's own machine, its git login for a host (src/git-login.ts):
 *  what `cap` reads for a secret serving that host with no value. Git
 *  itself is not handed it (`gitAccess`): it keeps the machine's own setup. */
export const machineLoginOf = (cap: SecretsCapability | undefined): MachineLogin | undefined => (cap ? SCOPES.get(cap)?.login : undefined);

/** The doors a token read through `cap` may go through, when they are not
 *  the caller's to choose (`keepGitTokens`). */
export const gitVia = (cap: SecretsCapability | undefined): { shell?: ShellCapability; http?: HttpCapability } | undefined =>
  cap ? SCOPES.get(cap)?.gitVia : undefined;

/** `cap` as one call holds it from a package's own `admin: true` app shown
 *  to an admin (src/apps/tools.ts): that package's steps get `deployment`
 *  through their fence, and binding it to the viewer keeps it. Only the app
 *  door binds it, for one call's bag: never the shared one, so a run the
 *  page launches, an agent or a member's page never holds it. */
export function adminSecrets(cap: SecretsCapability, pkg: string): SecretsCapability {
  const scopes = SCOPES.get(cap);
  if (!scopes?.deployment) return cap;
  const bind = cap.forPrincipal?.bind(cap);
  const admin: SecretsCapability = {
    get: (name: string) => cap.get(name),
    ...(cap.git ? { git: cap.git } : {}),
    ...(bind ? { forPrincipal: (principal: string) => adminSecrets(bind(principal), pkg) } : {}),
  };
  SCOPES.set(admin, { ...scopes, admin: pkg });
  const hidden = (cap as { [HIDDEN]?: GitSecretOf })[HIDDEN];
  if (hidden) Object.defineProperty(admin, HIDDEN, { value: hidden });
  return admin;
}

/** A scope over one holder's reads and writes, with the name and value rules. */
function secretScope(read: (name: string) => Promise<string | undefined>, write: (name: string, value: string) => Promise<void>, drop: (name: string) => Promise<boolean>): SecretScope {
  const named = (name: string): string => {
    if (typeof name !== "string" || !isValidSecretName(name)) throw new Error(`secret_name: "${String(name).slice(0, 80)}" is not a secret name — letters, digits and _, not starting with a digit`);
    if (hiddenFromSteps(name)) throw new Error(`secret_name: ${name} is read by the server alone, never by a step`);
    return name;
  };
  return Object.freeze({
    get: async (name: string) => read(named(name)),
    set: async (name: string, value: string) => {
      named(name);
      if (typeof value !== "string" || !value) throw new Error(`secret_empty: no value for ${name}`);
      await write(name, value);
    },
    delete: async (name: string) => drop(named(name)),
  });
}

/**
 * Build a secrets capability. Pass either:
 *   - a flat key→value source (defaults to `process.env`), or
 *   - a `SecretReadable` store (e.g. a `SecretStore`), optionally with an
 *     `envFallback` so unset secrets still resolve from `process.env`.
 *
 * The store path is async-aware: a managed secret wins, then the env fallback.
 * With `actors`, the capability can be bound to a principal
 * (`forPrincipal`): that actor's secret wins over everything above.
 */
export function secretsCapability(
  source: Record<string, string | undefined> | SecretReadable = bootEnv(),
  opts: {
    envFallback?: Record<string, string | undefined>;
    actors?: ActorSecretReadable;
    packages?: PackageSecretReadable;
    /** Which secret serves a repository URL's host (src/git-hosts.ts):
     *  the box's map; default strut's own. */
    gitSecret?: GitSecretOf;
    /** A person's own machine (`STRUT_GIT_LOCAL`): with no token for a
     *  host, git keeps this machine's own credentials, and a secret that
     *  serves a host reads the machine's git login for it (src/git-login.ts). */
    gitLocal?: GitLocal;
  } = {},
): SecretsCapability {
  return hideSecrets(unhiddenSecrets(source, opts), opts.gitSecret, opts.gitLocal);
}

const HIDDEN = Symbol("strut.hiddenSecrets");

/** `secrets` answering nothing for a name no step reads (`hiddenFromSteps`,
 *  env.ts: the wallet's `LIGHTNING_*` credentials, `STRUT_SECRET_KEY`),
 *  whoever built it — strut builds every one of its own through this, and
 *  createStrut wraps a host's. A bound capability (`forPrincipal`) is
 *  wrapped too. It also answers `git(url)` over `gitSecret`, the box's map
 *  of which secret serves which host (src/git-hosts.ts; default strut's
 *  own), and says whether git keeps this machine's own credentials with no
 *  token (`gitLocal`): wrapping again with others replaces them.
 *
 *  On a person's own machine (`gitLocal`) a secret that serves a git host
 *  and has no value reads the machine's own git login for that host
 *  (src/git-login.ts), by its name (`get`, a forge step's own read) or by
 *  a URL (`git`). So a forge's API steps — strut's `github/*`, a package's
 *  for its own host — work with the login the person's git already has. */
export function hideSecrets(cap: SecretsCapability, gitSecret: GitSecretOf = strutGitSecret, gitLocal: GitLocal = false): SecretsCapability {
  const login = loginOf(gitLocal);
  if ((cap as { [HIDDEN]?: GitSecretOf })[HIDDEN] === gitSecret && machineLoginOf(cap) === login) return cap;
  const saved = (name: string) => (hiddenFromSteps(name) ? Promise.resolve(undefined) : cap.get(name));
  const orLogin = async (name: string, host: string | undefined) => {
    const value = await saved(name);
    return value || !login || !host || hiddenFromSteps(name) ? value : ((await login(host)) ?? value);
  };
  const get = login ? (name: string) => orLogin(name, gitSecret.hostOf?.(name)) : saved;
  const git = (url: string) => {
    const name = gitSecret(url);
    return name ? orLogin(name, tokenHost(url)) : Promise.resolve(undefined);
  };
  const hidden: SecretsCapability = {
    get,
    git,
    ...(cap.forPrincipal ? { forPrincipal: (principal: string) => hideSecrets(cap.forPrincipal!(principal), gitSecret, gitLocal) } : {}),
  };
  Object.defineProperty(hidden, HIDDEN, { value: gitSecret });
  // A scope refuses a hidden name itself (`secretScope`).
  const { gitLocal: _was, login: _read, ...scopes } = SCOPES.get(cap) ?? {};
  SCOPES.set(hidden, { ...scopes, git, ...(login ? { gitLocal: true as const, login } : {}) });
  return hidden;
}

function unhiddenSecrets(
  source: Record<string, string | undefined> | SecretReadable,
  opts: { envFallback?: Record<string, string | undefined>; actors?: ActorSecretReadable; packages?: PackageSecretReadable },
): SecretsCapability {
  let base: SecretsCapability;
  if (typeof (source as SecretReadable).get === "function") {
    const store = source as SecretReadable;
    const fallback = opts.envFallback;
    base = {
      async get(name: string) {
        const v = await store.get(name);
        if (v !== undefined) return v;
        return fallback?.[name];
      },
    };
    if (writes(store)) {
      const w = store as SecretWritable;
      SCOPES.set(base, { deployment: secretScope(base.get, (n, v) => w.set(n, v), (n) => w.delete(n)) });
    }
  } else {
    const flat = source as Record<string, string | undefined>;
    base = {
      async get(name: string) {
        return flat[name];
      },
    };
  }
  const packages = opts.packages;
  if (packages) SCOPES.set(base, { ...SCOPES.get(base), ofPackage: (pkg, name) => packages.get(pkg, name) });
  const actors = opts.actors;
  if (!actors) return base;
  const withActors: SecretsCapability = {
    get: base.get,
    forPrincipal(principal: string): SecretsCapability {
      const bound: SecretsCapability = {
        async get(name: string) {
          const v = await actors.get(principal, name);
          return v !== undefined ? v : base.get(name);
        },
        // Re-binding replaces the principal rather than stacking.
        forPrincipal: (p) => (p === principal ? bound : withActors.forPrincipal!(p)),
      };
      if (writes(actors)) {
        const w = actors as ActorSecretWritable;
        const own = secretScope((n) => w.get(principal, n), (n, v) => w.set(principal, n, v), (n) => w.delete(principal, n));
        SCOPES.set(bound, { ...SCOPES.get(base), own });
      } else if (SCOPES.has(base)) SCOPES.set(bound, SCOPES.get(base)!);
      return bound;
    },
  };
  if (SCOPES.has(base)) SCOPES.set(withActors, SCOPES.get(base)!);
  return withActors;
}

// ── http ─────────────────────────────────────────────────────────────────

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Request body. Objects are JSON-encoded (with a default
   *  `content-type: application/json`); strings are sent as-is. */
  body?: unknown;
  /** Query params appended to the URL. */
  query?: Record<string, string | number | boolean>;
  /** Abort the request after this many milliseconds. */
  timeout?: number;
}

/** A plain, fully-serializable HTTP response — deliberately NOT a `fetch`
 *  Response, so it can be written to / replayed from a cassette. `body` is the
 *  parsed JSON when the response is JSON, otherwise the raw text. */
export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: unknown;
}

/** Fetch-like transport. The blessed path for adapter network I/O. */
export type HttpCapability = (
  url: string,
  opts?: HttpRequestOptions,
) => Promise<HttpResponse>;

/** Minimal shape of the global `fetch` we depend on — kept tiny so a fake can
 *  be injected in tests without pulling in DOM lib types. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  ok: boolean;
  headers: { forEach(cb: (value: string, key: string) => void): void };
  text(): Promise<string>;
}>;

function appendQuery(
  url: string,
  query?: Record<string, string | number | boolean>,
): string {
  if (!query) return url;
  const pairs = Object.entries(query).map(
    ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
  );
  if (!pairs.length) return url;
  return url + (url.includes("?") ? "&" : "?") + pairs.join("&");
}

/** Build an http capability over a `fetch` implementation (defaults to the
 *  global `fetch`). Encodes object bodies as JSON, parses JSON responses, and
 *  returns a plain serializable {@link HttpResponse}. */
export function httpCapability(
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): HttpCapability {
  if (typeof fetchImpl !== "function") {
    throw new Error(
      "httpCapability: no fetch available — pass a fetch implementation",
    );
  }
  return async (url, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let body: string | undefined;
    if (opts.body !== undefined) {
      if (typeof opts.body === "string") {
        body = opts.body;
      } else {
        body = JSON.stringify(opts.body);
        if (!hasHeader(headers, "content-type")) {
          headers["content-type"] = "application/json";
        }
      }
    }

    const res = await fetchImpl(appendQuery(url, opts.query), {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body,
      ...(opts.timeout ? { signal: AbortSignal.timeout(opts.timeout) } : {}),
    });

    const outHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      outHeaders[key.toLowerCase()] = value;
    });

    const text = await res.text();
    const isJson = (outHeaders["content-type"] ?? "").includes("application/json");
    let parsed: unknown = text;
    if (isJson || looksLikeJson(text)) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    return { status: res.status, ok: res.ok, headers: outHeaders, body: parsed };
  };
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === name);
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return t.startsWith("{") || t.startsWith("[");
}

// ── artifacts ──────────────────────────────────────────────────────────────

/**
 * Per-run artifact storage — files a run produces that later steps (and
 * humans, via `GET /artifacts/:runId/…`) reference. The convention: a step
 * writes a file and puts its RELATIVE path in its output; downstream steps
 * resolve it through this capability (or point an `agent` step's `cwd` at
 * `dir(ctx.runId)` so the built-in file tools see the same files).
 *
 * Artifacts are retained after the run ends — they're part of the run's
 * record, not scratch space (`onRunEnd` does not touch them).
 */
export interface ArtifactsCapability {
  /** Absolute path of the run's artifact directory, created on demand. */
  dir(runId: string): Promise<string>;
  /** Write `content` at `relPath` under the run's dir (subdirectories are
   *  created). Returns the absolute path of the written file. */
  write(runId: string, relPath: string, content: string | Uint8Array): Promise<string>;
  /** Read the file at `relPath` under the run's dir, as bytes.
   *  (`Buffer.from(bytes).toString()` for text.) */
  read(runId: string, relPath: string): Promise<Uint8Array>;
  /** Where the file at `relPath` is on this disk, whether or not it is
   *  there: for a caller that streams it instead of holding its bytes (the
   *  file route, src/file-response.ts: a file of any size). Optional:
   *  without it, and for a file that is not at the path (one that left for
   *  the bucket), a caller takes `read`. */
  path?(runId: string, relPath: string): Promise<string>;
  /** Relative paths of every file under the run's dir (recursive, sorted).
   *  `[]` when the run has no artifacts. */
  list(runId: string): Promise<string[]>;
  /** Take the file at `relPath` off the run's files: off this disk and, where
   *  it was uploaded, out of the bucket (src/artifacts-archive.ts). A file
   *  that is not there is not an error. Optional: a host's own capability
   *  may lack it, and a caller then removes the file under `dir`. */
  remove?(runId: string, relPath: string): Promise<void>;
}

/** Reject run ids / relative paths that could escape the RUN's directory
 *  (one run must not reach another run's files). Returns the resolved
 *  absolute path when safe. The run's own link (`/artifacts/<runId>/<path>`,
 *  what `GET /artifacts/:runId` serves) is taken as `<path>`: callers hand
 *  it back as the path; another run's link still escapes. */
export function artifactPath(root: string, runId: string, relPath = ""): string {
  if (!runId || /[/\\]|\.\./.test(runId)) {
    throw new Error(`artifacts: invalid runId "${runId}"`);
  }
  const ownLink = `/artifacts/${runId}/`;
  if (relPath.startsWith(ownLink)) relPath = relPath.slice(ownLink.length);
  const runDir = pathResolve(root, runId);
  const abs = pathResolve(runDir, relPath);
  if (abs !== runDir && !abs.startsWith(runDir + pathSep)) {
    throw new Error(`artifacts: path escapes the artifact root: ${relPath}`);
  }
  return abs;
}

/** Filesystem-backed artifacts capability rooted at `root`
 *  (`<root>/<runId>/<relPath>`). The default the standard server injects,
 *  rooted at `<workspace>/artifacts`. */
export function fileArtifactsCapability(root: string): ArtifactsCapability {
  return {
    async dir(runId) {
      const d = artifactPath(root, runId);
      await mkdir(d, { recursive: true });
      return d;
    },
    // Read and written at the real path, never through a link out of the
    // run's folder (the link rule, src/links.ts).
    async write(runId, relPath, content) {
      const abs = artifactPath(root, runId, relPath);
      const real = pathInside(artifactPath(root, runId), abs);
      await mkdir(pathDirname(real), { recursive: true });
      await writeFile(real, content);
      return abs;
    },
    async read(runId, relPath) {
      const abs = artifactPath(root, runId, relPath);
      return new Uint8Array(await readFile(pathInside(artifactPath(root, runId), abs)));
    },
    async path(runId, relPath) {
      return pathInside(artifactPath(root, runId), artifactPath(root, runId, relPath));
    },
    async list(runId) {
      const d = artifactPath(root, runId);
      const out: string[] = [];
      // A link is never entered: `readdir`'s own `recursive` walks into a
      // folder a link names, wherever it is.
      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (err: any) {
          if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
          throw err;
        }
        for (const e of entries) {
          const abs = pathJoin(dir, e.name);
          if (e.isDirectory()) await walk(abs);
          else if (e.isFile()) out.push(pathRelative(d, abs));
        }
      };
      await walk(d);
      return out.sort();
    },
    async remove(runId, relPath) {
      await rm(pathInside(artifactPath(root, runId), artifactPath(root, runId, relPath)), { force: true });
    },
  };
}

// ── shell ──────────────────────────────────────────────────────────────────

/** A subprocess to run — see `ProcessRequest` (shell.ts). */
export type ShellRequest = ProcessRequest;
/** What it did — a PLAIN serializable object (exit code, captured output). */
export type ShellResult = ProcessResult;

/**
 * Run a program and capture its outcome. The blessed path for a step that
 * shells out — the `exec` core step, or a custom step wrapping a CLI
 * (`ffmpeg`, `yt-dlp`, a Python script under `uv run`) — instead of
 * `child_process` directly, for the same two reasons as `http`:
 *   - **recordable** — the result is a plain object, so run_step's cassette
 *     can capture and replay it; and
 *   - **leak-free** — the child's env is scrubbed to an allowlist
 *     (shell.ts `minimalEnv`) plus what the request adds, so the server's
 *     credentials never reach a subprocess. Credentials a program needs go
 *     in `env` explicitly (the exec step's `secretsEnv` resolves names
 *     through `secrets` and masks the values out of the output).
 * Never throws on a non-zero exit (read `code`); rejects when the program
 * can't be spawned.
 */
export type ShellCapability = (req: ShellRequest) => Promise<ShellResult>;

/** A shell capability over `runProcess`, its programs started by `start`:
 *  a local child by default (`startLocal`), the run's own where the runner
 *  builds it (`StepContext.startProgram`). */
export function shellCapability(start: StartProgram = startLocal): ShellCapability {
  return (req) => runProcess(req, start);
}

// ── standard bag ───────────────────────────────────────────────────────────

/** Claims on package-owned graph nodes (`kind: "node"`): what the `node/*`
 *  claim steps call. WHO asks is the step's context as the runner made
 *  it, never the input: strut's admin page and a sealed harness may seal a
 *  claim and read sealed ones (`sealedCaller`, src/sealed.ts); a package's
 *  workflow or app is held to the graph types its package declares. A custom
 *  step holds this bound to its own context (src/packages/fence.ts).
 *  Every call names the node, and changes only which claims are about it. */
export interface NodeClaimsCapability {
  addClaim(input: { node: string; text: string; checks: CheckSpecInput[]; sealed?: boolean }, ctx: StepContext): Promise<ClaimsResult<{ id: string; checks: string[] }>>;
  verify(input: { node: string; version: string; input: Record<string, unknown>; claims?: readonly string[]; explicit?: boolean }, ctx: StepContext): Promise<NodeVerifyResult>;
  /** The node's active claims, each with its checks and its status. */
  list(input: { node: string }, ctx: StepContext): Promise<ClaimsResult<{ node: string; claims: ClaimListing[] }>>;
  /** Share an existing claim with this node too: its checks come along. */
  attach(input: { node: string; claim: string }, ctx: StepContext): Promise<ClaimsResult<{ id: string; attached: boolean }>>;
  /** Take a claim off this node. About another subject too, it stays
   *  there; about nothing else, it is retired (`retired`). */
  remove(input: { node: string; claim: string }, ctx: StepContext): Promise<ClaimsResult<{ id: string; retired: boolean }>>;
}

/** The standard capability shape adapters rely on. Consumers extend this with
 *  their own typed services (graph store, llm client, …). */
export interface StrutCapabilities {
  http: HttpCapability;
  /** The history (src/history.ts, plans/concept-history.md): what
   *  `history/read` reads, and what a run's graph view tells. Set by the
   *  standard server wherever it has a graph and `git`. */
  history?: HistoryCapability;
  secrets: SecretsCapability;
  /** Per-run artifact files. Present on the standard server (rooted in the
   *  workspace); optional because a bare in-code bag may not carry one. */
  artifacts?: ArtifactsCapability;
  /** A link that opens one of a run's files for a while, for a person's
   *  page to show it by (src/file-links.ts). The standard server's. */
  fileLinks?: FileLinksCapability;
  /** Subprocesses (the `exec` step, CLI-wrapping custom steps). Injected by
   *  `standardServices`; optional because a bare in-code bag may not carry
   *  one — the exec step falls back to a local `shellCapability()`. A run
   *  launched with its own `startProgram` gets one built over it instead
   *  (the runner's `bindProgram`). */
  shell?: ShellCapability;
  /** Speech-to-text (src/audio). Present on the standard server; a step can
   *  transcribe through it without importing sherpa. Optional because a
   *  bare in-code bag may not carry one. */
  stt?: SttService;
  /** Agent sessions (session-store.ts): the threads an `agent` step with
   *  `session` set continues. Present on the standard server; optional
   *  because a bare in-code bag may not carry one. */
  sessions?: SessionsCapability;
  /** The deployment's local data directory — where artifacts, cassettes and
   *  the git cache/worktrees (`git/*` steps) live. Set by the standard
   *  server; a bare in-code bag may not carry one (steps fall back to the OS
   *  temp dir). */
  dataDir?: string;
  /** A job's holds (jobs.ts; plans/jobs.md §6): what a tool claimed that must
   *  outlive the run — a pod — recorded with the step that lets it go, which
   *  strut runs when the job is deleted or swept. Present wherever the bag
   *  has a `dataDir`. */
  jobs?: JobsCapability;
  /** The Knowledge door (src/knowledge.ts): what a workflow that tends the
   *  Concept tree works through — a page as a tender reads it, the claims
   *  on it, a claim written with the standard check, what a person said as
   *  evidence. Set by the standard server wherever the claims layer is on;
   *  the `knowledge/*` steps are thin over it. */
  knowledge?: KnowledgeCapability;
  /** Trials and tests (src/trials.ts, plans/claim-trials.md): a claim's
   *  cases run as trials, two wordings of a page run against the same
   *  checks, and what the Knowledge app's checks are read from. Set by the
   *  standard server wherever the claims layer is on. */
  trials?: TrialsCapability;
  /** The Concept branches (src/branches.ts): set by the standard server on a
   *  graph workspace. `knowledge/merge` merges one into main. */
  branches?: BranchesCapability;
  /** Which Concept pages' text comes from git, and the proposals that write
   *  a change to one into its checkout (src/concept-sources.ts, plans/
   *  concept-evals.md item e). Set by the standard server on a graph
   *  workspace. */
  conceptSources?: ConceptSources;
  /** The Concept pages strut ships, read from their files (`conceptFiles`,
   *  src/concept-seed.ts): what `graph/graph-get` answers a Concept by name
   *  with where no graph holds the page — a server with no graph, or a graph
   *  that cannot give it. Set by the standard server, graph or not. */
  conceptFiles?: ConceptFiles;
  /** The other struts this one may call (peers.ts; plans/federation.md
   *  §2.2): name a peer, make a request with its token injected — the
   *  token itself is readable by nothing. Set by the standard server; a
   *  bare in-code bag may not carry one (`strut/run-workflow` then fails
   *  naming it). */
  peers?: PeersCapability;
  /** App CHANNELS (src/channels.ts; plans/app-channels.md): live messages
   *  between the people on an app. What the `channel/*` steps reach, for code
   *  an app runs (`ctx.app`). Set by the standard server. */
  channels?: Channels;
  /** Every APP's own SQLite database (src/apps/data.ts; plans/apps.md §4.4):
   *  `<dataDir>/apps/<name>/data.db`, what the `sqlite/*` steps run on —
   *  `ctx.app`'s, or the one a call with no app names. Set by the standard
   *  server. */
  appDb?: AppDatabases;
  /** Where an app that says `data: { shared: true }` keeps its tables and its
   *  jobs' files, when that is a linked server (src/apps/shared-data.ts).
   *  Set where the strut was started with `STRUT_SHARED_DATA=home`. */
  sharedData?: SharedData;
  /** The package STORE (src/packages/indexes.ts): the reads — `search`
   *  over the indexes this strut follows and the peers' installed packages,
   *  `get` a package's page, `concepts` / `concept` the Concept tree — what
   *  the `package/*` steps and the assistant door's package tools read; and
   *  `install`, `package/install`'s door, which opens only to an ACCEPTED
   *  proposal of that step (plans/marketplace.md §8). Set by the standard
   *  server. */
  packages?: PackagesCapability;
  /** strut's tools for one turn of an outside coding agent (src/turn-doors.ts;
   *  plans/agent-containers.md §8): `acp/prompt` opens a door to the tools it
   *  built and hands the agent its URL and token. Set by the standard
   *  server; without it the agent gets none of strut's tools. */
  turnDoors?: TurnDoorsCapability;
  /** The graph backend the SERVER wired (`createStrut({ graph })`, else the
   *  one behind a graph-backed workspace): what the `graph/*` steps read and
   *  write through, instead of opening one from env (`graphCtx` prefers it
   *  and falls back to `NEO4J_*` when it is absent). A Neo4j or a LadybugDB
   *  file (plans/ladybug-backend.md). */
  graph?: GraphBackend;
  /** The browser the `browser/*` steps drive (src/browser/service.ts): the
   *  verbs in `StrutBrowser`. The standard server builds strut's own
   *  `BrowserService` from `BROWSER_*` (one Playwright connection, a context
   *  per run, closed when the run ends); a host's own wins. Optional because
   *  a bare in-code bag may not carry one (the steps then fail naming it). */
  browser?: StrutBrowser;
  /** The model catalog `GET /llm/models` serves (src/llm.ts
   *  `listModelOptions`): every model aieo knows, each with whether people
   *  may pick it (the host's `STRUT_MODELS`, else a key for its provider
   *  here), and the deployment's default. What `llm/models` reads. Set by
   *  the standard server; a bare bag falls back to the catalog with no boot
   *  default. */
  llmModels?: () => Promise<ModelCatalog>;
  /** Model calls for a machine outside strut (src/llm.ts `LlmGrants`;
   *  stakwork/pods PLAN.md §3.2): `grant({ name, hours })` → `{ id, env }`,
   *  billed to the run's principal through the gateway, and `revoke(id)`.
   *  Present only where the Mothership can grant (`STRUT_MOTHERSHIP_GRANTS_URL`)
   *  or add a provider (`addProvider`, `STRUT_MOTHERSHIP_PROVIDERS_URL`,
   *  src/gateway-providers.ts); absent, or a `grant` that answers null,
   *  means no grant. */
  llm?: LlmGrants;
  /** The server's wallet, its RECEIVE side (plans/paid-runs.md §9,
   *  src/payments/lightning.ts): make an invoice, look one up, list what
   *  came in, read the balance. Nothing on it pays. Present only while a
   *  wallet is set (`LIGHTNING_*`, `PUT /earnings/wallet`); a host's own
   *  wins. */
  lightning?: LightningCapability;
  /** SENDING AS SUPPORT through the treasury's Sphinx daemon
   *  (plans/people-and-hosts.md §4, src/payments/sphinx-dm.ts): `send`,
   *  `delete`, `setPhoto` over its message token. NEVER on the shared bag:
   *  only on a first-party page's call shown to an admin, and on a run such
   *  an app launched (`support-outbox`). Not on an agent's tools, not on a
   *  host's call. */
  sphinx?: SphinxCapability;
  /** POSTS IN LINKED PLACES (plans/place-posts.md, src/people.ts
   *  `placesCapability`): what the `place/*` steps reach — the places linked
   *  here, and a post handed to its place's host on the host's hook, as the
   *  run's person, who must hold a linked account of the host's kind. On the
   *  shared bag; `place/post` itself refuses to run as anything but a step of
   *  a workflow (run-step.ts `workflowStep`). A package's step holds it for
   *  its run's person. Set by the standard server. */
  places?: PlacesCapability;
  /** PAIRED DEVICES (src/devices.ts): what the `device/*` steps reach —
   *  pair the device showing a code with the app the step runs in, list its
   *  devices, remove one (its sockets close with it). The steps run only as
   *  an admin's own page call. Set by the standard server. */
  devices?: DevicesCapability;
  /** What this server earned (plans/paid-runs.md §8, src/payments/earnings.ts):
   *  the read `GET /earnings` answers, what the `earnings/read` step is thin
   *  over. Reads only: nothing on it pays — the payer is never on the bag. */
  earnings?: { read(q?: EarningsQuery): Promise<EarningsView> };
  /** THE PAY DOOR (src/payments/package-pay.ts): what people earn, recorded
   *  as the calling package's own rows of the ledger's worker pay. Only on
   *  the steps of a package whose `strut.yaml` says `requires.pay: true`,
   *  put there by its fence (src/packages/fence.ts); never on the shared
   *  bag. Nothing on it sends money: a person withdraws through strut's own
   *  door. It sets a customer's sats aside and charges their account for
   *  what it books (`hold`, `release`, `payer`). */
  pay?: PayCapability;
  /** THE INVITE DOOR (src/payments/package-invites.ts): a package invites
   *  people to its own pages and learns who came in by which invite. Only
   *  on the steps of a package whose `strut.yaml` says `requires.invites:
   *  true`, put there by its fence (src/packages/fence.ts); never on the
   *  shared bag. Making, listing and cancelling are an admin's call on the
   *  package's own page; taking is a person's. */
  invites?: InvitesCapability;
  /** What a package's `pay` and `invites` are bound from: THIS server's
   *  doors, over its own ledger and invites, on its own bag, so a journey's
   *  copy (which runs the server's registry) books on the copy. Its fence
   *  binds each to the package and the call; the fence takes both off every
   *  package step's bag, and `holdStep` off every other custom step's.
   *  Set by the standard server. */
  payDoor?: PayDoor;
  invitesDoor?: InvitesDoor;
  /** Another strut's public door (plans/paid-runs.md §10, src/remote.ts):
   *  what it sells, a run or a tool call there with the credit this strut
   *  holds — injected, never handed out — and the door an ACCEPTED
   *  `remote/buy-credit` proposal pays through. The payer is not on it. */
  remote?: RemoteCapability;
  /** WHO ANSWERS THE `human` STEP (src/human-provider.ts): the package that
   *  says it does (`provides.human`), and why a run may not ask it. What the
   *  `human` step reads. Set by the standard server. */
  humanAsks?: HumanAsks;
  /** WORK A PERSON STARTS (src/human-provider.ts): on the bag of the package
   *  that answers `human` alone, from its fence, bound to the call's person:
   *  start a run of a workflow whose first step asks them for that work, as
   *  the workflow's owner. */
  humanStart?: HumanStart;
  /** What that is bound from: this server's own starter, on the shared bag
   *  (so a journey's copy starts work on the copy) and taken off every
   *  package step's by its fence. Set by the standard server. */
  humanStarts?: HumanStarts;
  /** The PUBLIC VIEW's door for an agent's ask (src/public-view.ts;
   *  plans/public-surface.md §2 "The door"): `plan` — what adding an app
   *  brings into view, who can sign in, the card's reads — and `addApp`,
   *  which opens only for an ACCEPTED `app/make-public` proposal on disk (an
   *  admin's) for that app and version, and writes through `PUT
   *  /public-view`'s own save. Nothing on it removes from the view. Set by
   *  the standard server; a host's own wins. */
  publicView?: PublicViewCapability;
  /** FILES ON A NODE (src/node-files.ts, plans/package-seams.md §1): one
   *  package's folder on any node, versioned at each write — strut's own
   *  (`strut/`) on the shared bag, a package's step's own behind its fence,
   *  each write recorded with its run. Set by the standard server under
   *  `<dataDir>/nodes`. */
  nodeFiles?: NodeFilesCapability;
  /** Claims and verification on package-owned graph nodes (Contract §5):
   *  `node/add-claim` and `node/verify`, fenced to each package's declared
   *  `graph/*.yaml` types. Set by the standard server wherever claims are on. */
  nodeClaims?: NodeClaimsCapability;
  /** The box's GIT HOSTS (src/git-hosts.ts): strut's own entry and each
   *  installed package's `provides.git`, with the forge steps each names —
   *  what `git/repositories` and `git/pull-request` pick by host. Set by the
   *  standard server; without it those steps read strut's own entry. */
  gitHosts?: GitHostsCapability;
  /** Durable per-actor inbox (`src/inbox.ts`, `deliver` core step): persists
   *  messages with monotonic sequence numbers and pushes compact envelopes
   *  onto the recipient's `GET /rooms` socket. Set by the standard server. */
  inbox?: InboxCapability;
  /** One person's own machine (`STRUT_LOCAL_AGENTS=1`, the desktop's
   *  default): the coding agents installed here are offered to its person
   *  (`acp/agents`), each on their own login. Never on a shared server in
   *  local mode, where an agent would run in strut's own container. */
  localAgents?: boolean;
  /** One person's strut (`STRUT_SOLO=1`, the desktop's default):
   *  `conversation/list` answers `solo: true`, and Jamie offers no sharing
   *  and no Everyone. */
  solo?: boolean;
}

/** The default standard services bag: global-fetch http + secrets + a local
 *  shell. Secrets are
 *  env-backed by default; pass `secretStore` for a persisted (UI-managed) store
 *  with `process.env` as fallback. Injected by the standard server; override
 *  per environment as needed. */
export function standardServices(
  opts: {
    fetchImpl?: FetchLike;
    secretsSource?: Record<string, string | undefined>;
    secretStore?: SecretReadable;
    /** Per-actor secrets (actor-secrets.ts): lets the runner bind `secrets`
     *  to a run's principal. */
    actorSecretStore?: ActorSecretReadable;
    /** One package's own values (package-secrets.ts), read by its steps. */
    packageSecretStore?: PackageSecretReadable;
    /** Which secret serves a repository URL's host (src/git-hosts.ts):
     *  `secrets.git`'s map; default strut's own. */
    gitSecret?: GitSecretOf;
    /** A person's own machine: with no token for a host, git keeps this
     *  machine's own credentials (`STRUT_GIT_LOCAL`), and a secret serving
     *  a host reads the machine's git login for it. */
    gitLocal?: GitLocal;
    dataDir?: string;
  } = {},
): StrutCapabilities {
  const actors = opts.actorSecretStore;
  const packages = opts.packageSecretStore ? { packages: opts.packageSecretStore } : {};
  const git = { ...(opts.gitSecret ? { gitSecret: opts.gitSecret } : {}), ...(opts.gitLocal ? { gitLocal: opts.gitLocal } : {}) };
  const secrets = opts.secretStore
    ? secretsCapability(opts.secretStore, { envFallback: bootEnv(), ...(actors ? { actors } : {}), ...packages, ...git })
    : secretsCapability(opts.secretsSource, { ...(actors ? { actors } : {}), ...packages, ...git });
  return {
    http: httpCapability(opts.fetchImpl),
    secrets,
    shell: shellCapability(),
    ...(opts.dataDir ? { dataDir: opts.dataDir, jobs: jobsCapability(opts.dataDir) } : {}),
  };
}
