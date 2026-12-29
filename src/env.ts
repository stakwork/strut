/**
 * The process environment, read in ONE place.
 *
 * The server's env is where the deployment's credentials arrive —
 * STRUT_API_KEY, STRUT_SECRET_KEY (the key to every encrypted store under
 * the data dir), provider keys, NEO4J_PASSWORD. A step is TypeScript that
 * runs in this process, so `process.env` is readable by any step — in-tree,
 * custom, or installed from a package — and by any child a step spawns with
 * it. The secrets boundary (`ctx.services.secrets`) and the scrubbed child
 * env (`shell.ts`) are conventions; this module is what makes them hold:
 *
 * - `bootEnv()` is what strut's own code reads instead of `process.env`
 *   (a test in env.test.ts fails on a `process.env[...]` read anywhere else
 *   under src/). Until the scrub runs it IS `process.env`, so a host that
 *   embeds strut, and every test, sees no change.
 * - `scrubProcessEnv()` — called by the default server's entry
 *   (`startServer`, so `server.ts` and `desktop.js`), never by `createStrut`
 *   — copies the env into the boot snapshot and deletes everything but
 *   `KEEP_ENV` (what a shell needs to behave) from `process.env`. From then
 *   on the secrets capability still resolves a key the deployment set in
 *   env, through the snapshot, while a step's `process.env.X`, or a child it
 *   spawns with `process.env`, sees nothing. `STRUT_ENV_SCRUB=0` turns it
 *   off; `STRUT_ENV_KEEP=A,B` keeps named variables a library strut loads
 *   reads from the env itself (a proxy, a browsers path).
 *
 * Known limit: on Linux the kernel keeps the exec-time environment readable
 * at /proc/<pid>/environ by the same user, and `delete process.env.X` does
 * not overwrite it. A deployment that must close that too passes secrets
 * some other way than env (the secret store, a file) — the scrub covers what
 * JavaScript and a spawned child can see.
 */

/** What stays in `process.env` after the scrub: what a shell needs to run
 *  tools from PATH, resolve ~, write temp files, keep git/locale sane — the
 *  same list `shell.ts` gives every child — plus what Node and the runtime
 *  libraries read lazily (time zone, proxies, TLS roots) and what Windows
 *  needs to spawn anything at all. Never a credential. */
export const KEEP_ENV: readonly string[] = [
  // The child allowlist (shell.ts `minimalEnv`).
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
  // Read by Node and libraries after boot.
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  // esbuild reads it when the app build first loads it: where its binary is
  // when no @esbuild/<platform> package holds it (the desktop package's native/).
  "ESBUILD_BINARY_PATH",
  // Windows cannot spawn without these.
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SystemDrive",
  "SYSTEMDRIVE",
  "ProgramFiles",
  "PROGRAMFILES",
  "ProgramData",
  "PROGRAMDATA",
  "windir",
  "WINDIR",
];

/** Names no step reads, whatever holds them — the boot environment, the
 *  deployment's secret store, an actor's: the secrets capability answers
 *  nothing for them (`secretsCapability`, `hideSecrets` in capabilities.ts)
 *  and `PUT /secrets` refuses them. The wallet's credentials
 *  (plans/paid-runs.md decision 20): `LIGHTNING_DAEMON_URL`,
 *  `LIGHTNING_DAEMON_TOKEN`, `LIGHTNING_DAEMON_PAY_TOKEN`,
 *  `LIGHTNING_NWC_URL`, `LIGHTNING_NWC_PAY_URL`, and any other name the
 *  prefix covers. Server code reads them from `bootEnv()` at boot into
 *  `payments.json` (src/payments/settings.ts). And `ENTITLEMENT_`: the
 *  names in `entitlements.json` (src/remote.ts), the credit this strut
 *  BOUGHT at other struts (plans/paid-runs.md §10), a bearer credential the
 *  `remote/*` steps present through `ctx.services.remote` and no step
 *  reads — a value of such a name set anywhere else is never a step's
 *  either. Every `STRUT_` name is hidden too, but one in
 *  `STEP_READABLE_STRUT` (`hiddenFromSteps`). */
export const HIDDEN_FROM_STEPS_PREFIXES: readonly string[] = ["LIGHTNING_", "ENTITLEMENT_"];

/** Exact names hidden the same way. `L402_ROOT` signs every credit token
 *  (plans/paid-runs.md §4.2): it lives in `payments.json`, and a value of
 *  that name set anywhere else is never a step's either. `CONNECT_TOKEN` is
 *  what strut shows the connect seam to refresh a person's token
 *  (src/actor-secrets.ts): strut's alone. `NEO4J_PASSWORD` opens the whole
 *  graph past the reader lists every `graph/*` step is held to
 *  (src/graph/scope.ts); the server opens it. `BROWSER_WS_PATH` is the
 *  browser server's secret path (src/browser/service.ts). */
export const HIDDEN_FROM_STEPS_NAMES: readonly string[] = ["L402_ROOT", "CONNECT_TOKEN", "NEO4J_PASSWORD", "BROWSER_WS_PATH"];

/** The `STRUT_` names a step reads: strut's settings that its own steps
 *  read through `ctx.services.secrets`, so a host changes them at run time
 *  (the secret store, then env). Every other `STRUT_` name is the server's
 *  alone: STRUT_API_KEY (the admin key, and what signs sessions, invites and
 *  file links), STRUT_SECRET_KEY (the key to every encrypted file under the
 *  data dir), STRUT_PEER_KEY, STRUT_HOST_KEYS, STRUT_PEERS, the run
 *  archive's STRUT_ARCHIVE_S3_* and any name added later. Hidden unless
 *  listed, so a new server credential is never a step's by omission. A
 *  name goes here only when a step of strut's own reads it. */
export const STEP_READABLE_STRUT: readonly string[] = [
  "STRUT_DEFAULT_MODEL", // agent, llm, grade/judge (llm.ts `defaultModel`)
  "STRUT_WORKFLOW_BUILDER_MODEL", // Workflow Builder opt-in internal model (llm.ts `workflowBuilderModel`)
  "STRUT_MODELS", // llm.ts `hostModels`
  "STRUT_PROVIDERS", // llm.ts `providerRecords`
  "STRUT_MEMORY_DB", // memory/* (steps/lib/memory/_db.ts)
  "STRUT_GRAPH_EMBEDDINGS", // graph/* with no graph on the bag
  "STRUT_GRAPH_NAMESPACE", // the same
  "STRUT_ANONYMIZATION_VAULT_KEY", // privacy/* file vaults (privacy/keys.ts)
];

/** Whether the secrets capability must answer nothing for `name`. Case does
 *  not matter: Windows' `process.env` reads any case. */
export function hiddenFromSteps(name: string): boolean {
  const upper = name.toUpperCase();
  if (upper.startsWith("STRUT_")) return !STEP_READABLE_STRUT.includes(upper);
  return HIDDEN_FROM_STEPS_NAMES.includes(upper) || HIDDEN_FROM_STEPS_PREFIXES.some((p) => upper.startsWith(p));
}

let snapshot: NodeJS.ProcessEnv = process.env;
let scrubbed: string[] | null = null;

/** The environment strut booted with. `process.env` itself until
 *  `scrubProcessEnv()` ran; the copy it took after. */
export function bootEnv(): NodeJS.ProcessEnv {
  return snapshot;
}

/** Copy `process.env` into the boot snapshot, then delete every variable not
 *  in `KEEP_ENV` (+ `opts.keep`, + `STRUT_ENV_KEEP`) from `process.env`.
 *  Returns the names removed, sorted. Idempotent: a second call changes
 *  nothing and returns the first call's list. */
export function scrubProcessEnv(opts: { keep?: readonly string[] } = {}): string[] {
  if (scrubbed) return scrubbed;
  snapshot = { ...process.env };
  const keep = new Set<string>([
    ...KEEP_ENV,
    ...(opts.keep ?? []),
    ...(process.env["STRUT_ENV_KEEP"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ]);
  scrubbed = Object.keys(process.env)
    .filter((k) => !keep.has(k))
    .sort();
  for (const k of scrubbed) delete process.env[k];
  return scrubbed;
}

/** Whether the default server scrubs: `STRUT_ENV_SCRUB` unset or anything
 *  but `0`. Read from the env as it is, since this decides the scrub. */
export function scrubRequested(env: NodeJS.ProcessEnv = bootEnv()): boolean {
  return env["STRUT_ENV_SCRUB"] !== "0";
}
