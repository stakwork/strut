/**
 * Shared helpers for the `git/*` lib steps (plans/code-change.md §3.3).
 *
 * Every git invocation goes through `ctx.services.shell` — recordable, and
 * the child env is scrubbed by construction. The one credential a step may
 * hold — the run's token for the repository's host (`gitAuth`: the secret
 * that serves the host, src/git-hosts.ts) — reaches git in exactly one way:
 * the child env (`STRUT_GIT_TOKEN`), read by an inline `credential.helper`
 * that is passed with `-c` and answers only for that host
 * (`STRUT_GIT_HOST`), so a redirect to another host gets nothing. It is
 * never an argument, never in a URL, never in a repository's config. And
 * git gets no credential but the run's, token or not: the helper list is
 * RESET on every command, and git reads none of the machine's own — no
 * keychain, no `~/.gitconfig`, `~/.netrc` or askpass, no ssh key
 * (`credentialArgs`, `gitEnv`). With no token a private repository fails;
 * the machine's user never stands in — but on a person's own machine
 * (`STRUT_GIT_LOCAL`, `gitAccess`), where with no token for the host git
 * keeps that person's own setup. A checkout carries no credential
 * either: an agent's `bash` in it cannot push, whatever it tries.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StepContext } from "../../../core.js";
import { SANDBOX_CACHE_DIR, jobRoot, withLock } from "../../../jobs.js";
import { gitLocalOf, gitTokens, gitVia, machineLoginOf, shellCapability, type HttpCapability, type SecretsCapability, type ShellCapability, type ShellResult, type StrutCapabilities } from "../../../capabilities.js";
import { tokenHost } from "../../../git-hosts.js";

// One writer per cache: the same in-process lock the job directory uses
// (jobs.ts) — two runs of one repository fetch and add worktrees one after
// the other, never interleaved.
export { withLock };

export type GitCtx = StepContext<StrutCapabilities>;

/** The child-env variables the inline credential helper reads: the token,
 *  and the one host it answers for. */
export const TOKEN_ENV = "STRUT_GIT_TOKEN";
export const HOST_ENV = "STRUT_GIT_HOST";

/** A token and the host it serves: what git is handed for one remote. */
export interface GitAuth {
  token: string;
  /** As `tokenHost` gives it: lowercase, with `:port` when not the default. */
  host: string;
  /** Read through a package step's view: the run's own shell and http, the
   *  only doors the token goes through — never a shell or http the step put
   *  in the ctx it called a git step with (src/packages/fence.ts). */
  shell?: ShellCapability;
  http?: HttpCapability;
}

/** The run's credential for the repository at `url`: the token for its
 *  host (`secrets.git`, src/git-hosts.ts), or undefined — a host no secret
 *  serves, a URL a token may not go to, or no value. Read through
 *  `gitTokens`, so it is the run's even when a package's step calls. */
export async function gitAuth(secrets: SecretsCapability | undefined, url: string): Promise<GitAuth | undefined> {
  const host = tokenHost(url);
  if (!host || !secrets) return undefined;
  const token = await gitTokens(secrets)(url);
  if (!token) return undefined;
  const via = gitVia(secrets);
  return { token, host, ...(via?.shell ? { shell: via.shell } : {}), ...(via?.http ? { http: via.http } : {}) };
}

/** What git may use for the repository at `url`: the run's token for its
 *  host (`auth`), else — on a person's own machine (`STRUT_GIT_LOCAL`,
 *  `gitLocalOf`) — the machine's own credentials (`machine`), else none.
 *  There the token may be the machine's own git login (`machineLoginOf`,
 *  what a forge's API reads): git is not handed that one, it keeps the
 *  machine's whole setup — helpers, ~/.netrc, ssh, its config. */
export interface GitAccess {
  auth?: GitAuth;
  machine?: true;
}

export async function gitAccess(secrets: SecretsCapability | undefined, url: string): Promise<GitAccess> {
  const auth = await gitAuth(secrets, url);
  const local = gitLocalOf(secrets);
  if (auth && !(local && auth.token === (await machineLoginOf(secrets)?.(auth.host)))) return { auth };
  return local ? { machine: true } : {};
}

/** `gitAccess` from a step's ctx. */
export const gitAccessOf = (ctx: GitCtx, url: string): Promise<GitAccess> =>
  gitAccess((ctx.services as Partial<StrutCapabilities> | undefined)?.secrets, url);

// ── the repository ────────────────────────────────────────────────────────

export interface RepoRef {
  /** The URL as git will see it (trimmed, no trailing slash). */
  url: string;
  /** `github.com`, or `local` for a file URL. */
  host: string;
  /** Path segments before the name, joined by `/` (an org, or a file path). */
  owner: string;
  /** The last path segment, `.git` stripped. */
  name: string;
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Parse an http(s) or file repository URL. No credentials in the URL (the
 *  token comes from the secret store), no ssh (a token cannot be used). */
export function parseRepo(raw: string): RepoRef {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`git: repo must be an http(s) URL like https://github.com/owner/repo, got "${raw}"`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "file:") {
    throw new Error(`git: repo must be an http(s) URL (a token cannot authenticate an ssh remote), got "${raw}"`);
  }
  if (u.username || u.password) {
    throw new Error("git: repo URL must not carry credentials — the token comes from the secret store (tokenSecret)");
  }
  const segs = u.pathname.split("/").filter(Boolean);
  if (segs.length < 2) throw new Error(`git: repo URL needs an owner and a name, got "${raw}"`);
  for (const s of segs) {
    if (!SEGMENT_RE.test(s)) throw new Error(`git: repo URL has an invalid path segment "${s}"`);
  }
  const name = segs[segs.length - 1]!.replace(/\.git$/, "");
  if (!name) throw new Error(`git: repo URL needs a name, got "${raw}"`);
  return {
    url: trimmed,
    host: u.protocol === "file:" ? "local" : u.hostname,
    owner: segs.slice(0, -1).join("/"),
    name,
  };
}

/** The credential-free bare cache for a remote:
 *  `<dataDir>/repos/<host>/<owner>/<name>.git`. */
export function cachePath(dataDir: string, r: RepoRef): string {
  return join(dataDir, "repos", r.host, r.owner, `${r.name}.git`);
}

/** The cache git/checkout uses for `r`, its working copy made in `root`:
 *  the shared one under `<dataDir>/repos/`, or, in container mode, one in
 *  `root` itself (`<root>/.git-cache/<host>/<owner>/<name>.git`). There git
 *  runs in the run's sandbox, which mounts `root` and nothing of strut's
 *  own, and a worktree's `.git` points at its cache. A cache two people's
 *  runs shared would also let one plant a hook that runs in the other's
 *  (plans/agent-containers.md §4). */
export function cacheFor(ctx: GitCtx, dataDir: string, root: string, r: RepoRef): string {
  return ctx.sandbox ? join(root, SANDBOX_CACHE_DIR, r.host, r.owner, `${r.name}.git`) : cachePath(dataDir, r);
}

/** Where a run's working copies live when the bag has no `artifacts`
 *  capability to name the run's own directory: `<dataDir>/worktrees/<runId>/`.
 *  The standard server never gets here — see checkout.ts. */
export function worktreeRoot(dataDir: string, runId: string): string {
  return join(dataDir, "worktrees", runId);
}

// ── the services a git step needs ─────────────────────────────────────────

export function shellOf(ctx: GitCtx): ShellCapability {
  return (ctx.services as Partial<StrutCapabilities> | undefined)?.shell ?? shellCapability();
}

/** The deployment's data dir (`services.dataDir`, set by the standard
 *  server); a bare in-code bag falls back to the OS temp dir. */
export function dataDirOf(ctx: GitCtx): string {
  return (ctx.services as Partial<StrutCapabilities> | undefined)?.dataDir ?? join(tmpdir(), "strut");
}

/** A signal that fires when the run starts cancelling (run control is
 *  cooperative; a subprocess is one unit — same pattern as the exec step).
 *  Call `stop()` when the command is done. */
export function cancelSignal(ctx: GitCtx): { signal: AbortSignal; stop(): void } {
  const ac = new AbortController();
  const control = ctx.control;
  const timer = control
    ? setInterval(() => {
        if (control.state === "cancelling") ac.abort();
      }, 200)
    : undefined;
  return { signal: ac.signal, stop: () => (timer ? clearInterval(timer) : undefined) };
}

// ── running git ───────────────────────────────────────────────────────────

/** The helper git runs for a credential: on `get`, it reads the request's
 *  `host=` line and answers only when that is the token's host (any case),
 *  with the token from the child env. `x-access-token` is the username
 *  GitHub accepts for any token; GitLab and Forgejo take any username with
 *  a token as its password. */
const HELPER =
  '!f() { test "$1" = get || return 0; h=; ' +
  'while IFS= read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; ' +
  `test "$(printf %s "$h" | tr '[:upper:]' '[:lower:]')" = "$${HOST_ENV}" || return 0; ` +
  `echo username=x-access-token; echo "password=$${TOKEN_ENV}"; }; f`;

/** Git's own credentials: the helper list RESET (the machine's —
 *  macOS's `osxkeychain` in Xcode's system gitconfig, a `store` or a
 *  manager — and one a repository's config names), and no ssh (a URL
 *  rewrite to `git@…` would log in with the machine's key). Then, with a
 *  token, the one helper that answers for its host alone. The ONE
 *  exception is `machine` with no token — a person's own machine
 *  (`STRUT_GIT_LOCAL`): git as that person set it up, nothing reset. */
export function credentialArgs(auth: GitAuth | undefined, machine = false): string[] {
  if (!auth && machine) return [];
  return ["-c", "credential.helper=", "-c", "protocol.ssh.allow=never", ...(auth ? ["-c", `credential.helper=${HELPER}`] : [])];
}

/** The child env: no credential but the run's. No terminal prompt and no
 *  askpass program (`core.askPass`, `SSH_ASKPASS`), so a private repository
 *  with no token fails fast; no system config, and a HOME with nothing in
 *  it, so no `~/.gitconfig`, `~/.git-credentials` or `~/.netrc` (which git's
 *  curl reads on its own) — the machine's user never stands in for the
 *  run's person, and with a token, the token wins. On a person's own
 *  machine with no token (`machine`), the machine's own, as `credentialArgs`
 *  says; never a prompt either way. */
export function gitEnv(auth: GitAuth | undefined, machine = false): Record<string, string> {
  if (!auth && machine) return { GIT_TERMINAL_PROMPT: "0" };
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: "/dev/null",
    ...(auth ? { [TOKEN_ENV]: auth.token, [HOST_ENV]: auth.host } : {}),
  };
}

export interface GitOpts {
  cwd: string;
  /** The token for the remote's host and that host (`gitAuth`). */
  auth?: GitAuth;
  /** With no `auth`: keep this machine's own credentials (a person's own
   *  machine, `STRUT_GIT_LOCAL`; `gitAccess`). */
  machine?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputChars?: number;
  /** More of the child env, over `gitEnv`'s (git/compare's `GIT_NO_LAZY_FETCH`). */
  env?: Record<string, string>;
}

/** Run one git command. Never throws on a non-zero exit (read `code`).
 *  With a token, through the shell it was handed with, when it has one. */
export function git(shell: ShellCapability, args: string[], o: GitOpts): Promise<ShellResult> {
  return (o.auth?.shell ?? shell)({
    cmd: "git",
    args: [...credentialArgs(o.auth, o.machine), ...args],
    cwd: o.cwd,
    env: { ...gitEnv(o.auth, o.machine), ...o.env },
    timeoutMs: o.timeoutMs ?? 600_000,
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.maxOutputChars ? { maxOutputChars: o.maxOutputChars } : {}),
  });
}

/** Run one git command and return its stdout; a non-zero exit throws with
 *  the command's stderr (which never holds the token — it is not in the URL
 *  or the args). */
export async function gitOk(shell: ShellCapability, args: string[], o: GitOpts): Promise<string> {
  const r = await git(shell, args, o);
  if (r.code !== 0) {
    const what = args.find((a) => !a.startsWith("-")) ?? "git";
    const why = r.timedOut ? "timed out" : `exit ${r.code ?? r.signal}`;
    const detail = (r.stderr || r.stdout).trim().slice(-2000);
    throw new Error(`git ${what} ${why}${detail ? `: ${detail}` : ""}`);
  }
  return r.stdout;
}

// ── the bare cache ────────────────────────────────────────────────────────

/** Where the cache keeps the remote's branches: `origin/<name>`, as any
 *  clone does. Its own `refs/heads/*` are the branches agents make in its
 *  working copies, which a fetch never touches. */
export const TRACKING = "+refs/heads/*:refs/remotes/origin/*";

/**
 * A cache from before TRACKING mirrored the remote into `refs/heads/*`
 * (`clone --bare`) and fetched with `--prune` into them — so a branch an
 * agent made in a kept working copy was deleted by the next run's fetch,
 * whoever ran it, and that copy's next commit was a root commit holding
 * every file. Moved over once: the mirrored heads go, except one a working
 * copy has checked out, and the fetch tracks the remote from then on.
 */
async function trackRemoteBranches(shell: ShellCapability, cacheDir: string, url: string, o: Omit<GitOpts, "cwd">): Promise<void> {
  const at = { cwd: cacheDir, ...o };
  const spec = await git(shell, ["config", "--get", "remote.origin.fetch"], at);
  if (spec.code === 0 && spec.stdout.trim() === TRACKING) return;
  if ((await git(shell, ["config", "--get", "remote.origin.url"], at)).code !== 0) {
    await gitOk(shell, ["config", "remote.origin.url", url], at); // a cache cut off before its remote was added
  }
  const heads = (await gitOk(shell, ["for-each-ref", "--format=%(refname)", "refs/heads/"], at)).split("\n").filter(Boolean);
  const checkedOut = new Set(
    (await gitOk(shell, ["worktree", "list", "--porcelain"], at))
      .split("\n")
      .filter((l) => l.startsWith("branch "))
      .map((l) => l.slice("branch ".length)),
  );
  const mirrored = heads.filter((h) => !checkedOut.has(h));
  if (mirrored.length) {
    const del = await shell({
      cmd: "git",
      args: ["update-ref", "--stdin"],
      cwd: cacheDir,
      stdin: mirrored.map((h) => `delete ${h}\n`).join(""),
      timeoutMs: o.timeoutMs ?? 60_000,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (del.code !== 0) throw new Error(`git update-ref failed: ${(del.stderr || del.stdout).trim().slice(-2000)}`);
  }
  await gitOk(shell, ["config", "remote.origin.fetch", TRACKING], at);
}

/** Make the credential-free bare cache for `url` when it is not there (or
 *  move an old one over), then fetch the remote's branches into `origin/*`
 *  and its tags. `--prune` drops what the remote deleted — under origin/,
 *  never a branch an agent made. Run it under the cache's lock.
 *
 *  `sandboxRoot`: container mode, where the cache is in that folder
 *  (`cacheFor`), which the run's sandbox writes, so any folder on the way
 *  to the cache may be a link it left. strut then opens nothing there
 *  itself: git, in the sandbox, makes the cache and its folders, and
 *  `git init` on a cache that is there keeps it (plans/agent-containers.md
 *  §2.3, §4). */
export async function fetchCache(shell: ShellCapability, cacheDir: string, url: string, o: Omit<GitOpts, "cwd">, sandboxRoot?: string): Promise<void> {
  if (sandboxRoot !== undefined) {
    await gitOk(shell, ["init", "--bare", "--quiet", cacheDir], { cwd: sandboxRoot, ...o });
    await trackRemoteBranches(shell, cacheDir, url, o);
  } else if (!existsSync(join(cacheDir, "HEAD"))) {
    await mkdir(dirname(cacheDir), { recursive: true });
    await rm(cacheDir, { recursive: true, force: true }); // a half-made cache
    await gitOk(shell, ["init", "--bare", "--quiet", cacheDir], { cwd: dirname(cacheDir), ...o });
    await gitOk(shell, ["remote", "add", "origin", url], { cwd: cacheDir, ...o }); // fetches into TRACKING
  } else {
    await trackRemoteBranches(shell, cacheDir, url, o);
  }
  await gitOk(shell, ["fetch", "--quiet", "--prune", "origin", TRACKING, "+refs/tags/*:refs/tags/*"], { cwd: cacheDir, ...o });
}

/** git's stderr when a remote wants a credential it did not get, or refused one. */
const DENIED_RE = /terminal prompts disabled|could not read (username|password)|authentication failed|access denied|invalid username or (password|token)|returned error: 40[13]|\b40[13]\b/i;
const NOT_FOUND_RE = /repository .*not found|not found|returned error: 404|\b404\b|does not appear to be a git repository|does not exist/i;

/**
 * Why a git command that asked the remote at `url` failed: `remote_denied:`
 * (a credential wanted, or the token refused), `remote_not_found:` or
 * `remote_unreachable:`. The token is masked out of what git said, though
 * git never says it. `lsRemote` and git/compare's fetch throw it.
 */
export function remoteFailure(url: string, res: ShellResult, auth: GitAuth | undefined, timeoutMs: number, what: string): Error {
  const masked = (s: string) => (auth ? s.split(auth.token).join("***") : s);
  const detail = masked((res.stderr || res.stdout).trim()).slice(-500);
  if (res.timedOut) return new Error(`remote_unreachable: ${url} did not answer in ${Math.round(timeoutMs / 1000)} s`);
  if (DENIED_RE.test(detail)) {
    return new Error(
      auth
        ? `remote_denied: ${url} refused the run's token for ${auth.host}: it cannot read this repository, or there is none there`
        : `remote_denied: ${url} asks for a credential — it is private, or there is no repository there — and this run has no token for its host`,
    );
  }
  if (NOT_FOUND_RE.test(detail)) return new Error(`remote_not_found: no repository at ${url}`);
  return new Error(`remote_unreachable: ${url}: ${detail || `git ${what} exit ${res.code ?? res.signal}`}`);
}

/**
 * Ask a remote what `git ls-remote <before…> <url> <after…>` prints: one
 * request, no clone, nothing written. The token is the run's for the URL's
 * host, handed to git as every git step hands it; neither the output nor an
 * error holds it. A failure is `remoteFailure`'s. `git/remote-head` and
 * `git/remote-refs` ask through it.
 */
export async function lsRemote(ctx: GitCtx, url: string, before: readonly string[], after: readonly string[], timeoutMs: number): Promise<string> {
  const access = await gitAccessOf(ctx, url);
  const cancel = cancelSignal(ctx);
  try {
    const res = await git(shellOf(ctx), ["ls-remote", ...before, url, ...after], {
      // In container mode git runs in the run's sandbox: in its folder.
      cwd: ctx.sandbox?.folders[0] ?? tmpdir(),
      timeoutMs,
      signal: cancel.signal,
      ...access,
    });
    if (res.code === 0) return res.stdout;
    throw remoteFailure(url, res, access.auth, timeoutMs, "ls-remote");
  } finally {
    cancel.stop();
  }
}

/** What `git ls-remote --symref <remote> HEAD` printed: the branch HEAD
 *  names and the commit it points at, each when there. */
export function parseSymref(out: string): { branch?: string; head?: string } {
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1];
  const head = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/m.exec(out)?.[1];
  return { ...(branch ? { branch } : {}), ...(head ? { head } : {}) };
}

/** The remote's default branch — asked of the remote, so a change on
 *  GitHub is seen; the clone-time HEAD is the fallback. */
export async function remoteDefaultBranch(shell: ShellCapability, cacheDir: string, o: Omit<GitOpts, "cwd">): Promise<string | undefined> {
  const { branch } = parseSymref(await gitOk(shell, ["ls-remote", "--symref", "origin", "HEAD"], { cwd: cacheDir, ...o }));
  if (branch) return branch;
  const head = await git(shell, ["symbolic-ref", "--short", "HEAD"], { cwd: cacheDir, ...o });
  return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : undefined;
}

/** The commit the first of `names` that is one points at, or "". A name
 *  never starts with `-`: the caller's to check, since it is an argument. */
export async function commitOf(shell: ShellCapability, cacheDir: string, names: readonly string[], o: Omit<GitOpts, "cwd">): Promise<string> {
  for (const name of names) {
    const rp = await git(shell, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], { cwd: cacheDir, ...o });
    if (rp.code === 0) return rp.stdout.trim();
  }
  return "";
}

/** What git or a forge says when a token may not do what it asked: a
 *  push's `no_push_permission:` (git/push, git/move-branch). */
export const AUTH_FAIL_RE = /\b(401|403)\b|authentication failed|permission .*denied|could not read username|invalid username or (password|token)|not permitted/i;

/** A commit sha, full or abbreviated: what a ref may be besides a branch or tag. */
export const SHA_RE = /^[0-9a-f]{7,40}$/i;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A test's replay (`ctx.trial.sample`, src/sample.ts): its pushes and pull
 *  requests are held, never sent. */
export const SAMPLE_HELD = "held: this run is a test's replay, so nothing leaves for the repository";

/**
 * Record what a held `git/push` or `git/pull-request` would have sent: a
 * JSON file under `held/` in the run's job directory (or, with no job, its
 * own artifact directory), so the replay's deliverable carries it. Returns
 * the file's path.
 */
export async function recordHeld(ctx: GitCtx, kind: "push" | "pull-request", what: Record<string, unknown>): Promise<string> {
  const artifacts = (ctx.services as Partial<StrutCapabilities> | undefined)?.artifacts;
  const root = ctx.job ? jobRoot(dataDirOf(ctx), ctx.job) : artifacts ? await artifacts.dir(ctx.runId) : join(dataDirOf(ctx), "held", ctx.runId);
  const dir = join(root, "held");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}.json`);
  await writeFile(file, `${JSON.stringify({ kind, at: new Date().toISOString(), ...what }, null, 2)}\n`);
  return file;
}
