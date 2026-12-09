/**
 * REPOS — a package this strut works ON as a git checkout (plans/app-repos.md
 * §3): the round trip between the workspace, where the builder edits the
 * installed items, and a git repository, where people review and merge.
 *
 *   Open    a KEPT working copy of the repo's branch at
 *           `<dataDir>/packages/work/<publisher>/<name>/` — a worktree of
 *           `git/checkout`'s bare cache, on a branch of its own
 *           (`repo/<publisher>/<name>`) that tracks the remote's — and the
 *           package at its commit installed through the `repo` door.
 *   Create  a package BUILT from items made here (src/packages/build.ts),
 *           pushed as the first commit of an EMPTY remote, then opened. A
 *           bare item is copied under the prefix and its original stays (the
 *           answer names it, for the person to retire); an item already
 *           under the prefix — a package started here as itself — is taken
 *           as the package's in place, renamed nowhere.
 *   Adopt   MOVE TO A REPO: a package installed here by a person's door,
 *           edited here or not, opened in place over its install, with no
 *           uninstall. The repository must hold the package as installed:
 *           at its branch's tip, or at the commit it was installed from, in
 *           that branch's history (a fork of its repository); an EMPTY
 *           repository first gets the release as installed, as its first
 *           commit. The working copy starts at that commit, and the edits
 *           made here are its pending edits (`forked`): the first Commit
 *           pushes them as a pull request.
 *   Commit  the workspace's EDITS of the package — every item whose active
 *           version is not the one the repo door installed at the commit on
 *           file, and every item deleted here — written into the working
 *           copy, its package folder first put back to HEAD
 *           (`packageFiles(…, { under })`), committed with the actor's
 *           identity and pushed: a new branch and a pull request, or the
 *           followed branch when asked. Off GitHub the pull request is the
 *           `pull_request` step the host names (src/git-hosts.ts), or none
 *           when nothing here names one. A GitHub FORK's pull request goes
 *           to the repository it was forked from (`forkOf`, read at Open):
 *           the branch is the fork's, so a person with no right to push to
 *           a repository still sends it a change. Then the commit is
 *           applied through the repo door, which stamps each version with
 *           it: no item is a fork any more.
 *           A page goes back to the file it has, in that file's form; only
 *           a page renamed here moves, and only a new page takes its key.
 *           A graph type the package holds gains, in its file, what this
 *           graph's type has that the file lacks (an attribute, an edge
 *           rule), add-only as the install that reads it: so a type
 *           widened here reaches every strut that installs the commit.
 *           Its message is the person's; the agents who made the edits
 *           save one (`package/commit-message`) for it to start from.
 *   Diff    what a Commit would write, staged in a scratch worktree at HEAD:
 *           viewing it never writes to the working copy or its index.
 *   Pull    the edits committed locally first (nothing is lost, git has both
 *           sides), then git merges the remote's branch. A conflict stops
 *           there, names the files and installs nothing; the person resolves
 *           it in the working copy and pulls again, which concludes the merge.
 *           Otherwise the merged tree is applied through the repo door.
 *
 * Git merges, strut never does: strut writes files and applies trees. The
 * token is the one for the repository's host (the secret that serves it,
 * src/git-hosts.ts; the actor's own first) and reaches git only through
 * `_shared.ts`' credential helper, for that host alone; every error this
 * module throws has the token masked out.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { shellCapability, type HttpCapability, type SecretsCapability, type ShellCapability } from "../capabilities.js";
import { cachePath, commitOf, fetchCache, git, gitOk, parseRepo, remoteDefaultBranch, withLock, type GitAuth, type RepoRef } from "../steps/lib/git/_shared.js";
import { strutGitSecret, tokenHost, type GitSecretOf } from "../git-hosts.js";
import { packagePrefixOf, type VersionSource } from "../workspace.js";
import { parseConceptFile } from "../concept-seed.js";
import { fileText } from "../concept-sources.js";
import { packageFiles, type BuildRequest, type WholeDeps } from "./build.js";
import type { CachedPackage, PackageCache } from "./cache.js";
import { PACKAGE_NAME } from "./format.js";
import { exportGitTree, packageFolder, parseGitRef, type GitPackageRef } from "./git-source.js";
import { widenTypeFiles } from "./graph-types.js";
import type { InstallResult } from "./install.js";
import { listInstalledPackages, packageConcepts, type InstalledPackage } from "./installed.js";

/** A remote refusing a push to a protected branch: GitHub's branch
 *  protection (GH006) and rulesets (GH013), GitLab's protected branches. */
const PROTECTED_PUSH = /protected branch|\bGH006\b|\bGH013\b|repository rule violations/i;

/** The repos on file, beside the package cache: `<dataDir>/packages/repos.json`. */
export const REPOS_FILE = "repos.json";
/** Commit messages saved for packages installed here and not yet opened as a repo. */
export const PENDING_FILE = "messages.json";

/** One repo on file. The package name is its id: a prefix holds one package. */
export interface RepoRecord {
  package: string;
  /** The repository, as `git/checkout` takes it (http(s) or `file://`). */
  url: string;
  /** The branch it follows: what Pull merges and a straight Commit pushes to. */
  branch: string;
  /** The folder holding `strut.yaml`; absent: the repository's root. */
  path?: string;
  /** `git+<url>@<branch>[#<path>]`: what each installed version's
   *  `upstream.source.ref` records. */
  ref: string;
  /** The commit last installed, and its package digest (kept in the cache). */
  commit: string;
  digest: string;
  openedAt: string;
  by?: string;
  /** The repository this one is a GitHub fork of (`owner/name`), read when
   *  it was opened: where a Commit's pull request goes. */
  forkOf?: string;
  /** Create repo's: the bare items it was built from, offered for retirement. */
  originals?: RepoItem[];
  /** Set when a pull's merge stopped on a conflict: the commit that holds
   *  the workspace's edits. Until the merged tree is applied nothing more is
   *  written from the workspace — the merge supersedes those edits, and a
   *  person may conclude it by hand — and Commit waits for a Pull. */
  merge?: string;
  /** The commit message the agents who edited the package here saved
   *  (`package/commit-message`): what the person's Commit starts from.
   *  Gone once the edits it describes are committed: by a Commit, or by a
   *  Pull's commit of them, which it is the message of. */
  message?: string;
}

export interface RepoItem {
  kind: "workflow" | "step" | "app" | "concept";
  name: string;
}

/** A repo as a person reads it: the record, where its working copy is, what
 *  the workspace changed since the commit installed, and a merge waiting. */
export interface RepoView extends RepoRecord {
  workdir: string;
  /** Is `commit` on the followed branch, as this strut last fetched it
   *  (Open, Pull, or its own push)? False: a Commit pushed it to a new
   *  branch, not merged yet, or a Pull's merge is here alone. Absent when
   *  git cannot tell. */
  onBranch?: boolean;
  /** When not: a branch of the remote that holds it (a Commit's new branch). */
  pushedTo?: string;
  /** New here: an item under the prefix the commit does not hold. */
  added: RepoItem[];
  /** Edited here since the commit installed. */
  forked: RepoItem[];
  deleted: RepoItem[];
  /** Files a pull's merge left in conflict, waiting for the person. */
  conflict?: string[];
}

/** A GitHub fork of a repository that a person can push to (`Repos.forks`). */
export interface RepoFork {
  /** `owner/name`. */
  name: string;
  /** Its address, as Open takes it. */
  url: string;
  /** The package's folder, when the repository asked about named one. */
  path?: string;
}

export interface ReposDeps {
  dataDir: string;
  cache: PackageCache;
  /** What `packageFiles(…, { under })` and the installed fold read. */
  files: WholeDeps;
  shell?: ShellCapability;
  /** For the token's GitHub identity (a commit's author). */
  http?: HttpCapability;
  secrets?: SecretsCapability;
  /** Which secret serves a repository's host (src/git-hosts.ts): the box's
   *  map; default strut's own. */
  gitSecret?: GitSecretOf;
  /** A person's own machine (`STRUT_GIT_LOCAL`): with no token for the
   *  repository's host, git keeps this machine's own credentials. */
  gitLocal?: boolean;
  /** Install a tree the cache holds through the `repo` door: `adoptLocal`
   *  takes items made here under the prefix (Create's), `takeOver` the
   *  package a person's door installed (Adopt's; install.ts). */
  install(ref: string, opts: { digest: string; commit: string; actor?: string; adoptLocal?: boolean; takeOver?: boolean }): Promise<InstallResult>;
  /** Build a package into the cache (Create repo; src/packages/build.ts). */
  build?(req: BuildRequest): Promise<CachedPackage>;
  /** Remove a bare original (a workflow, step or app). */
  retire?(item: RepoItem): Promise<void>;
  /** Open a pull request on GitHub (default: Octokit, as github/create-pr). */
  pullRequest?(a: PullRequestArgs, token: string): Promise<{ url: string; number: number; created: boolean }>;
  /** Open a pull request on any other forge, as `actor`: the `pull_request`
   *  step the URL's host names (src/git-hosts.ts; createStrut runs
   *  git/pull-request). Throws `pr_no_provider:` when nothing here opens one
   *  on that host. None: a Commit off GitHub opens no pull request. */
  forgePullRequest?(a: { url: string; head: string; base: string; title: string; body?: string }, actor: string | undefined): Promise<{ url: string; number?: number; created?: boolean }>;
  now?(): Date;
}

/** A pull request as GitHub takes it; `headOwner` when the branch is a fork's. */
export interface PullRequestArgs {
  owner: string;
  repo: string;
  head: string;
  headOwner?: string;
  base: string;
  title: string;
  body?: string;
}

export interface OpenInput {
  url: string;
  /** A branch (default: the remote's default branch). */
  ref?: string;
  path?: string;
  actor?: string;
}

export interface CreateInput extends Omit<BuildRequest, "requires"> {
  url: string;
  /** The branch the first commit makes (default `main`). */
  branch?: string;
  path?: string;
  actor?: string;
}

export interface AdoptInput {
  /** The package installed here, `publisher/name`. */
  package: string;
  /** The repository to move it to: its own (a fork of it), or an empty one. */
  url: string;
  /** A branch (default: the remote's default branch; `main` for an empty one). */
  ref?: string;
  path?: string;
  actor?: string;
}

export interface CommitInput {
  message: string;
  /** Where to push: absent, a new branch; the followed branch, straight to it. */
  branch?: string;
  /** A pull request for a branch that is not the followed one (default true). */
  pr?: boolean;
  actor?: string;
}

/** What a Commit (or its preview) changes in the working copy. */
export interface RepoDiff {
  files: Array<{ path: string; status: "added" | "modified" | "deleted" }>;
  stat: string;
  patch: string;
  truncated?: boolean;
}

export interface CommitResult {
  package: string;
  /** False: nothing changed here and nothing waited to be pushed. */
  committed: boolean;
  commit: string;
  branch?: string;
  pushed?: boolean;
  /** A forge other than GitHub may answer no number. */
  pr?: { url: string; number?: number; created?: boolean };
  /** Why no pull request was opened for a new branch. */
  prSkipped?: string;
  /** The followed branch, when the remote refused a push straight to it as
   *  protected: the commit went to a new branch (`branch`), with a pull
   *  request into it, instead. */
  protectedBranch?: string;
  diff: RepoDiff;
  /** The items added or edited here that are now the package's. */
  stamped: RepoItem[];
  install?: InstallResult;
}

export interface PullResult {
  package: string;
  commit: string;
  /** The commit that holds the workspace's edits, made before the merge. */
  local?: string;
  /** Files git could not merge: nothing is installed, the working copy holds the markers. */
  conflict?: string[];
  install?: InstallResult;
}

export interface Repos {
  /** Is the package opened here as a repo? Its prefix then takes new names
   *  (`WorkspaceStore.setOpenPackages`). */
  isOpen(pkg: string): Promise<boolean>;
  list(): Promise<RepoView[]>;
  /** The repos on file, as recorded: no edits read (`list` reads them). */
  records(): Promise<RepoRecord[]>;
  get(pkg: string): Promise<RepoView | undefined>;
  open(input: OpenInput): Promise<RepoView & { install: InstallResult }>;
  /** The GitHub forks of a repository (its address, or the `git+` ref a
   *  package is installed from) that the actor's own token can push to. */
  forks(url: string, opts?: { actor?: string }): Promise<RepoFork[]>;
  create(input: CreateInput): Promise<RepoView & { install: InstallResult; originals: RepoItem[] }>;
  /** Move a package installed here to a repo (the module comment): its
   *  edits here are the repo's pending edits. `seeded`: the repository was
   *  empty and got the release as installed first. */
  adopt(input: AdoptInput): Promise<RepoView & { install: InstallResult; seeded: boolean }>;
  diff(pkg: string): Promise<RepoDiff>;
  commit(pkg: string, input: CommitInput): Promise<CommitResult>;
  /** Save the commit message for the edits not yet committed; blank clears
   *  it. A package installed here and not opened keeps it too, for the
   *  first Commit once it is moved to a repo. */
  setMessage(pkg: string, message: string): Promise<void>;
  /** The message saved for a package not opened here (`setMessage`). */
  pendingMessage(pkg: string): Promise<string | undefined>;
  pull(pkg: string, opts?: { actor?: string }): Promise<PullResult>;
  retire(pkg: string, items: RepoItem[]): Promise<{ retired: RepoItem[]; failed: Array<RepoItem & { error: string }> }>;
  close(pkg: string): Promise<boolean>;
}

/** The working copy's branch: its own, so no other worktree of the cache
 *  ever holds it, tracking the remote's followed branch. */
const localBranch = (pkg: string) => `repo/${pkg}`;
const PATCH_MAX = 200_000;

/** What `range` changed under `spec`, as git says it: the files, the stat
 *  and the patch (cut at `PATCH_MAX`). `ok` runs git in the working copy.
 *  A repo's edits (below) and a pushed release's review (./pushes.ts). */
export async function gitDiff(ok: (args: string[]) => Promise<string>, range: string[], spec: string): Promise<RepoDiff> {
  const names = (await ok(["diff", "--name-status", "--no-renames", ...range, "--", spec])).split("\n").filter(Boolean);
  const files = names.map((l) => {
    const [code, ...rest] = l.split("\t");
    return { path: rest.join("\t"), status: (code === "A" ? "added" : code === "D" ? "deleted" : "modified") as RepoDiff["files"][number]["status"] };
  });
  const stat = (await ok(["diff", "--stat", "--no-renames", ...range, "--", spec])).trimEnd();
  const full = await ok(["diff", "--no-renames", "--no-color", ...range, "--", spec]);
  return { files, stat, patch: full.length > PATCH_MAX ? full.slice(0, PATCH_MAX) : full, ...(full.length > PATCH_MAX ? { truncated: true } : {}) };
}
const GIT_TIMEOUT = 600_000;
/** A GitHub repository's `owner/name`. */
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const refusal = (code: string, message: string) => new Error(`${code}: ${message}`);

export function createRepos(deps: ReposDeps): Repos {
  const shell = deps.shell ?? shellCapability();
  const file = join(deps.cache.root, REPOS_FILE);
  const workdirOf = (pkg: string) => join(deps.cache.root, "work", ...pkg.split("/"));
  const pkgDirOf = (rec: Pick<RepoRecord, "package" | "path">) => (rec.path ? join(workdirOf(rec.package), ...rec.path.split("/")) : workdirOf(rec.package));
  const pathspec = (rec: Pick<RepoRecord, "path">) => rec.path ?? ".";

  const readAll = async (): Promise<RepoRecord[]> => {
    try {
      return ((JSON.parse(await readFile(file, "utf8")) as { repos?: RepoRecord[] }).repos ?? []).filter((r) => typeof r?.package === "string");
    } catch (err: any) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
  };
  const writeAll = async (repos: RepoRecord[]) => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, `${JSON.stringify({ repos: repos.sort((a, b) => a.package.localeCompare(b.package)) }, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  };
  const record = async (pkg: string): Promise<RepoRecord> => {
    const rec = (await readAll()).find((r) => r.package === pkg);
    if (!rec) throw refusal("package_repo_not_open", `${pkg} is not opened here as a repo (POST /packages/repos)`);
    return rec;
  };
  const save = async (rec: RepoRecord) => writeAll([...(await readAll()).filter((r) => r.package !== rec.package), rec]);
  /** Messages saved for packages installed here and not opened (`messages`
   *  in the same file): each goes onto the repo's record when it is moved
   *  to one. */
  const messagesFile = join(deps.cache.root, PENDING_FILE);
  const readMessages = async (): Promise<Record<string, string>> => {
    try {
      return ((JSON.parse(await readFile(messagesFile, "utf8")) as { messages?: Record<string, string> }).messages ?? {}) as Record<string, string>;
    } catch (err: any) {
      if (err?.code === "ENOENT") return {};
      throw err;
    }
  };
  const writeMessage = async (pkg: string, message: string | undefined) => {
    const all = await readMessages();
    if (message) all[pkg] = message;
    else delete all[pkg];
    await mkdir(dirname(messagesFile), { recursive: true });
    const tmp = `${messagesFile}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, `${JSON.stringify({ messages: all }, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, messagesFile);
  };
  /** The record once the edits its message describes are committed. */
  const said = ({ message: _m, ...rest }: RepoRecord): RepoRecord => rest;

  /** The token for a repository's host and the secret that serves it,
   *  read as the actor when the deployment keeps per-actor secrets (theirs
   *  first); `auth` absent for none. */
  const authOf = async (url: string, actor: string | undefined): Promise<{ auth?: GitAuth; secret?: string }> => {
    const secret = (deps.gitSecret ?? strutGitSecret)(url);
    const host = tokenHost(url);
    if (!secret || !host) return {};
    const view = actor && deps.secrets?.forPrincipal ? deps.secrets.forPrincipal(actor) : deps.secrets;
    const token = (await view?.get(secret).catch(() => undefined)) || undefined;
    return { secret, ...(token ? { auth: { token, host } } : {}) };
  };
  /** Run `fn` and take the token out of anything it throws. */
  const masked = async <T>(token: string | undefined, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (token && err instanceof Error && err.message.includes(token)) err.message = err.message.split(token).join("***");
      throw err;
    }
  };

  /** Who a commit is by: the token's GitHub identity on github.com (as
   *  git/push), else the actor, at an address that is no one's. */
  const identityOf = async (repo: RepoRef, token: string | undefined, actor: string | undefined): Promise<string[]> => {
    let name = actor || "strut";
    let email = "strut@strut.invalid";
    if (token && repo.host === "github.com" && deps.http) {
      const res = await deps.http("https://api.github.com/user", {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "strut" },
        timeout: 30_000,
      });
      const user = res.body as { login?: unknown; id?: unknown } | undefined;
      if (res.status === 401 || res.status === 403) throw refusal("no_push_permission", `GitHub rejected the token (HTTP ${res.status})`);
      if (res.ok && typeof user?.login === "string" && typeof user.id === "number") {
        name = user.login;
        email = `${user.id}+${user.login}@users.noreply.github.com`;
      }
    }
    return ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false"];
  };

  /** The repository a GitHub fork was forked from, as `owner/name`. None
   *  for a repository that is no fork, one not on github.com, or a read
   *  GitHub does not answer: a Commit's pull request then stays in the
   *  repository opened. */
  const forkOf = async (repo: RepoRef, token: string | undefined): Promise<string | undefined> => {
    if (repo.host !== "github.com" || !deps.http) return undefined;
    try {
      const res = await deps.http(`https://api.github.com/repos/${repo.owner}/${repo.name}`, {
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: "application/vnd.github+json", "user-agent": "strut" },
        timeout: 30_000,
      });
      const body = res.body as { fork?: unknown; parent?: { full_name?: unknown } } | undefined;
      const parent = res.ok && body?.fork === true ? body.parent?.full_name : undefined;
      return typeof parent === "string" && GITHUB_REPO.test(parent) ? parent : undefined;
    } catch {
      return undefined;
    }
  };

  /** How many forks are asked about one by one, where the list does not say who can push. */
  const FORKS_ASKED = 10;
  /** The GitHub forks of a repository the actor's own token can push to,
   *  newest first: what a person opens in place of a package they mean to
   *  change, since a fork's Commit sends its pull request to the repository
   *  it was forked from. GitHub says who can push (`permissions.push`, in
   *  the list, or on the fork itself where the list leaves it out). None
   *  with no token, off github.com, or when GitHub does not answer: this
   *  offers a fork, it never refuses an install. */
  const forks = async (url: string, actor: string | undefined): Promise<RepoFork[]> => {
    const asked = parseGitRef(url.startsWith("git+") ? url : `git+${url.trim().replace(/\/+$/, "")}`);
    if (typeof asked === "string") throw refusal("package_source_invalid", asked);
    const { repo } = asked;
    const http = deps.http;
    if (repo.host !== "github.com" || !http) return [];
    const { auth } = await authOf(repo.url, actor);
    if (!auth) return [];
    const read = (path: string) =>
      http(`https://api.github.com/repos/${path}`, {
        headers: { authorization: `Bearer ${auth.token}`, accept: "application/vnd.github+json", "user-agent": "strut" },
        timeout: 30_000,
      });
    const canPush = (body: unknown): boolean | undefined => {
      const permissions = (body as { permissions?: { push?: unknown } } | undefined)?.permissions;
      return permissions ? permissions.push === true : undefined;
    };
    try {
      const res = await read(`${repo.owner}/${repo.name}/forks?per_page=100&sort=newest`);
      const listed = res.ok && Array.isArray(res.body) ? (res.body as unknown[]) : [];
      const out: RepoFork[] = [];
      let asks = 0;
      for (const fork of listed) {
        const name = (fork as { full_name?: unknown } | undefined)?.full_name;
        if (typeof name !== "string" || !GITHUB_REPO.test(name)) continue;
        let push = canPush(fork);
        if (push === undefined && asks < FORKS_ASKED) {
          asks += 1;
          const one = await read(name);
          push = one.ok ? canPush(one.body) : false;
        }
        if (push) out.push({ name, url: `https://github.com/${name}`, ...(asked.path ? { path: asked.path } : {}) });
      }
      return out;
    } catch {
      return [];
    }
  };

  /** With no token, a person's own machine keeps its own credentials (`gitLocal`). */
  const access = (auth?: GitAuth) => (auth ? { auth } : deps.gitLocal ? { machine: true } : {});
  const run = (args: string[], cwd: string, auth?: GitAuth) => git(shell, args, { cwd, timeoutMs: GIT_TIMEOUT, ...access(auth) });
  const ok = (args: string[], cwd: string, auth?: GitAuth) => gitOk(shell, args, { cwd, timeoutMs: GIT_TIMEOUT, ...access(auth) });
  /** A commit with the message on stdin (a title starting with "-" is no flag). */
  const commitAs = async (cwd: string, identity: string[], message: string, extra: string[] = []) => {
    const r = await shell({ cmd: "git", args: [...identity, "commit", "--quiet", ...extra, "-F", "-"], cwd, stdin: `${message.trim()}\n`, timeoutMs: GIT_TIMEOUT });
    if (r.code !== 0) throw new Error(`git commit failed: ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  };

  const parsedOf = (rec: RepoRecord): GitPackageRef => {
    const parsed = parseGitRef(rec.ref);
    if (typeof parsed === "string") throw refusal("package_source_invalid", parsed);
    return parsed;
  };

  /** The package at `commit` (its folder) into the cache. Inside the cache's lock. */
  const treeOf = async (parsed: GitPackageRef, commit: string, cacheDir: string): Promise<CachedPackage> => {
    const out = join(deps.cache.root, ".scratch", `repo-${randomBytes(8).toString("hex")}`);
    try {
      await exportGitTree({ ref: parsed, commit, cacheDir }, out, { shell });
      return await deps.cache.putDir(out);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  };

  /** The package's folder in the working copy put back to HEAD, index and
   *  files, before the workspace's edits are written into it: a Commit holds
   *  HEAD and those edits, nothing an earlier write left behind (Diff wrote
   *  and staged its edits here before it used a scratch worktree, which
   *  left a renamed page beside the file it was renamed from). An accepted
   *  page proposal's file is lost by none of this: the page was reloaded
   *  from it, so it reads as an edit and is written again from the graph.
   *  Never while a merge waits: the person's resolution is there. */
  const toHead = async (rec: RepoRecord, work: string) => {
    await ok(["restore", "--source=HEAD", "--staged", "--worktree", "--", pathspec(rec)], work);
    await ok(["clean", "-fdq", "--", pathspec(rec)], work);
  };

  /** A Commit is the one commit the person accepted, by them, under the
   *  message they read: commits made in the working copy since the remote
   *  (an agent's own `git commit`, under any name) are taken back into the
   *  index first (`reset --soft`), so their changes land in that commit.
   *  Left as they are when one is a merge (a pull's): those keep their
   *  history, and their author is the pull's. */
  const unwrapLocal = async (work: string) => {
    const local = (await ok(["rev-list", "--reverse", "HEAD", "--not", "--remotes=origin"], work)).split("\n").filter(Boolean);
    if (!local.length) return;
    if ((await ok(["rev-list", "--merges", "HEAD", "--not", "--remotes=origin"], work)).trim()) return;
    if ((await run(["rev-parse", "-q", "--verify", `${local[0]}^`], work)).code !== 0) return;
    await ok(["reset", "--soft", `${local[0]}^`], work);
  };

  /** Files a merge left unmerged. */
  const unmerged = async (work: string): Promise<string[]> => (await ok(["diff", "--name-only", "--diff-filter=U"], work)).split("\n").filter(Boolean);
  const merging = async (work: string): Promise<boolean> => {
    const r = await run(["rev-parse", "-q", "--verify", "MERGE_HEAD"], work);
    return r.code === 0;
  };

  /** What the workspace changed since the commit on file: an item the
   *  author ADDED under the prefix (an open repo takes new names, src/
   *  workspace.ts `OpenPackages`) — one the commit does not hold; an item
   *  whose active version the repo door did not write at that commit (a
   *  fork, an older version made active) or a Concept the fold calls edited;
   *  and the items the commit holds that are gone here. A new Concept page
   *  under the package's pages is found when the files are written
   *  (`writeEdits`), not here: finding it walks the tree. */
  const edits = async (rec: RepoRecord): Promise<{ added: RepoItem[]; forked: RepoItem[]; deleted: RepoItem[]; baseline: CachedPackage | undefined; pages: Set<string> }> => {
    const { workspace, graph } = deps.files;
    const prefix = `${rec.package}/`;
    const baseline = await deps.cache.get(rec.digest).catch(() => undefined);
    const inCommit = new Set((baseline?.items ?? []).map((i) => `${i.kind}:${i.name}`));
    const atCommit = (v: { source?: VersionSource; upstream?: { commit?: string } } | undefined) => v?.source === "repo" && v.upstream?.commit === rec.commit;
    const added: RepoItem[] = [];
    const forked: RepoItem[] = [];
    const here = new Set<string>();
    const sort = (item: RepoItem, version: { source?: VersionSource; upstream?: { commit?: string } } | undefined) => {
      here.add(`${item.kind}:${item.name}`);
      if (!inCommit.has(`${item.kind}:${item.name}`)) added.push(item);
      else if (!atCommit(version)) forked.push(item);
    };
    for (const w of await workspace.listWorkflows()) {
      if (!w.name.startsWith(prefix)) continue;
      const meta = await workspace.getWorkflowMetadata(w.name);
      sort({ kind: "workflow", name: w.name }, meta?.versions[meta.active]);
    }
    for (const type of Object.keys(await workspace.getActiveStepHashes())) {
      if (!type.startsWith(prefix)) continue;
      const meta = await workspace.getStepMetadata(type);
      sort({ kind: "step", name: type }, meta?.versions[meta.active]);
    }
    for (const a of await workspace.listApps()) {
      if (!a.name.startsWith(prefix)) continue;
      const app = await workspace.getApp(a.name);
      sort({ kind: "app", name: a.name }, app?.versions[app.active]);
    }
    const pages = new Set<string>();
    if (graph) {
      const pkg = (await listInstalledPackages(deps.files)).find((p) => p.package === rec.package);
      for (const c of pkg?.items.filter((i) => i.kind === "concept") ?? []) {
        here.add(`concept:${c.name}`);
        pages.add(c.name);
        // A page the commit holds under no such name was renamed here: new under this one.
        if (!inCommit.has(`concept:${c.name}`)) added.push({ kind: "concept", name: c.name });
        else if (c.modified !== false) forked.push({ kind: "concept", name: c.name });
      }
    }
    const deleted: RepoItem[] = [];
    for (const i of baseline?.items ?? []) {
      if (i.kind === "type" || (i.kind === "concept" && !graph)) continue;
      if (!here.has(`${i.kind}:${i.name}`)) deleted.push({ kind: i.kind, name: i.name });
    }
    return { added, forked, deleted, baseline, pages };
  };

  /** Write the workspace's edits into a package folder (default: the
   *  working copy's): each added or edited item's files (a step's claims
   *  beside it), an app's folder whole, and a deleted item's files removed.
   *  A page is written back to the file it already has (`pageFile`), in that
   *  file's form (`fileText`, as an accepted page proposal writes it); a page
   *  the package does not hold yet, under one of its pages, is added under
   *  its key. A type file the package holds gains what this graph's type
   *  has that it lacks (`widenTypeFiles`). Returns what it found. */
  const writeEdits = async (rec: RepoRecord, dir = pkgDirOf(rec)): Promise<{ added: RepoItem[]; forked: RepoItem[]; deleted: RepoItem[]; warnings: string[] }> => {
    const found = await edits(rec);
    const changed = new Set([...found.added, ...found.forked].map((i) => `${i.kind}:${i.name}`));
    const pageFile = await pageFiles(rec, found.baseline);
    const remove = async (rel: string) => rm(join(dir, ...rel.split("/")), { recursive: true, force: true });
    const out = await packageFiles(deps.files, { under: rec.package });
    const added = [...found.added];
    // A page under the package's pages that it does not hold yet: added here.
    for (const item of out.items?.values() ?? []) {
      if (item.kind !== "concept" || found.pages.has(item.name) || changed.has(`concept:${item.name}`)) continue;
      changed.add(`concept:${item.name}`);
      added.push(item);
    }
    // An app is written whole: a file it dropped goes.
    for (const i of [...found.added, ...found.forked].filter((x) => x.kind === "app")) await remove(`apps/${i.name.slice(rec.package.length + 1)}`);
    const written = new Set<string>();
    for (const [rel, body] of out.files) {
      const item = out.items!.get(rel);
      if (!item || !changed.has(`${item.kind}:${item.name}`)) continue;
      let to = rel;
      let text = body;
      if (item.kind === "concept") {
        const at = pageFile(item.name, rel);
        to = at.path;
        const existing = await readFile(join(dir, ...(at.from ?? at.path).split("/")), "utf8").catch(() => undefined);
        text = fileText(basename(to), parseConceptFile(basename(rel), String(body), ""), existing);
      }
      const into = join(dir, ...to.split("/"));
      await mkdir(dirname(into), { recursive: true });
      await writeFile(into, text);
      written.add(to);
    }
    for (const i of found.deleted) {
      const at = found.baseline!.items.find((x) => x.kind === i.kind && x.name === i.name)!;
      // A renamed page's new file may be its old one (a key that did not change).
      if (!written.has(at.path)) await remove(at.path);
      if (at.claims) await remove(at.claims);
    }
    // A type the package holds, widened on this graph: its file gains what was added.
    const types = found.baseline?.items.filter((i) => i.kind === "type") ?? [];
    if (deps.files.graph && types.length) {
      const carried = new Set(types.map((i) => i.name));
      for (const p of found.baseline!.manifest.requires?.packages ?? []) {
        for (const i of (await deps.cache.get(p.digest).catch(() => undefined))?.items ?? []) if (i.kind === "type") carried.add(i.name);
      }
      const files: Array<{ type: string; path: string; text: string }> = [];
      for (const i of types) {
        const text = await readFile(join(dir, ...i.path.split("/")), "utf8").catch(() => undefined);
        if (text !== undefined) files.push({ type: i.name, path: i.path, text });
      }
      for (const [path, text] of await widenTypeFiles(deps.files.graph, files, carried, out.warnings)) await writeFile(join(dir, ...path.split("/")), text);
    }
    return { added, forked: found.forked, deleted: found.deleted, warnings: out.warnings };
  };

  /** Where each page's file goes, given the key-based name a build would
   *  give it (`keyed`): the file the commit holds it in; else, for a page
   *  stamped from a file the commit holds under ANOTHER name — a page
   *  renamed here — a new file (`from` is the old one), named after the page
   *  as the old one was after the old name, else by its key; else the file
   *  its stamp names; else, a page new to the package, `keyed`. */
  const pageFiles = async (rec: RepoRecord, baseline: CachedPackage | undefined): Promise<(name: string, keyed: string) => { path: string; from?: string }> => {
    const pages = (baseline?.items ?? []).filter((i) => i.kind === "concept");
    const byName = new Map(pages.map((i) => [i.name, i.path]));
    const byPath = new Map(pages.map((i) => [i.path, i.name]));
    const stamped = new Map((await packageConcepts(deps.files.graph, rec.package)).map((c) => [c.name, `concepts/${c.file}`]));
    return (name, keyed) => {
      const own = byName.get(name);
      if (own) return { path: own };
      const was = stamped.get(name);
      if (!was) return { path: keyed };
      const oldName = byPath.get(was);
      if (oldName === undefined) return { path: was };
      const namedByPage = basename(was).replace(/\.md$/i, "") === oldName && /^[^/\\.][^/\\]*$/.test(name);
      const path = namedByPage ? `concepts/${name}.md` : keyed;
      return path === was ? { path } : { path, from: was };
    };
  };

  const diffOf = (work: string, range: string[], spec: string): Promise<RepoDiff> => gitDiff((args) => ok(args, work), range, spec);

  const view = async (rec: RepoRecord): Promise<RepoView> => {
    const work = workdirOf(rec.package);
    const { added, forked, deleted } = await edits(rec);
    const waiting = existsSync(join(work, ".git")) && (await merging(work)) ? await unmerged(work) : undefined;
    return { ...rec, workdir: work, ...(await placeOf(rec)), added, forked, deleted, ...(waiting?.length ? { conflict: waiting } : {}) };
  };

  /** Where the commit installed is, from the cache's refs (no fetch): on
   *  the followed branch — Commit's own test of nothing to push — or else
   *  on which branch of the remote. */
  const placeOf = async (rec: RepoRecord): Promise<Pick<RepoView, "onBranch" | "pushedTo">> => {
    const cacheDir = cachePath(deps.dataDir, parsedOf(rec).repo);
    const on = await run(["merge-base", "--is-ancestor", rec.commit, `refs/remotes/origin/${rec.branch}`], cacheDir);
    if (on.code === 0) return { onBranch: true };
    if (on.code !== 1) return {};
    const held = await run(["for-each-ref", "--contains", rec.commit, "--format=%(refname:lstrip=3)", "refs/remotes/origin/"], cacheDir);
    const branch = held.stdout.split("\n").find((b) => b && b !== "HEAD");
    return { onBranch: false, ...(branch ? { pushedTo: branch } : {}) };
  };

  /** Apply the working copy's HEAD through the repo door and put it on file. */
  const apply = async (rec: RepoRecord, actor: string | undefined): Promise<{ rec: RepoRecord; install: InstallResult }> => {
    const work = workdirOf(rec.package);
    const parsed = parsedOf(rec);
    const cacheDir = cachePath(deps.dataDir, parsed.repo);
    const head = (await ok(["rev-parse", "HEAD"], work)).trim();
    const tree = await withLock(cacheDir, () => treeOf(parsed, head, cacheDir));
    if (tree.manifest.package !== rec.package) {
      throw refusal("package_name_mismatch", `the working copy now holds the package ${tree.manifest.package}, not ${rec.package} — a repo is one package; strut.yaml's package must stay`);
    }
    const install = await deps.install(rec.ref, { digest: tree.digest, commit: head, ...(actor ? { actor } : {}) });
    const { merge: _m, ...kept } = rec;
    const next = { ...kept, commit: head, digest: tree.digest };
    await save(next);
    return { rec: next, install };
  };

  /** Open a repo. Create's open passes the `originals` it was built from
   *  (and takes what was made under the prefix: `adoptLocal`); Adopt's, the
   *  package installed here it moves (`takeOver`), its edits kept. */
  const open = async (input: OpenInput, opts: { originals?: RepoItem[]; takeOver?: InstalledPackage; message?: string } = {}): Promise<RepoView & { install: InstallResult }> => {
    const { originals, takeOver } = opts;
    const asked = parseGitRef(`git+${input.url.trim().replace(/\/+$/, "")}${input.ref ? `@${input.ref}` : ""}${input.path ? `#${input.path}` : ""}`);
    if (typeof asked === "string") throw refusal("package_source_invalid", asked);
    const { auth } = await authOf(asked.repo.url, input.actor);
    return masked(auth?.token, async () => {
      const cacheDir = cachePath(deps.dataDir, asked.repo);
      const o = { ...access(auth), timeoutMs: GIT_TIMEOUT };
      const { branch, commit, path, tree } = await withLock(cacheDir, async () => {
        try {
          await fetchCache(shell, cacheDir, asked.repo.url, o);
        } catch (err) {
          throw refusal("package_repo_unreachable", `could not fetch ${asked.repo.url}: ${err instanceof Error ? err.message.slice(-500) : String(err)}`);
        }
        const branch = asked.rev ?? (await remoteDefaultBranch(shell, cacheDir, o));
        if (!branch) throw refusal("package_repo_empty", `${asked.repo.url} has no branch yet — Create repo pushes a package to an empty repository`);
        const commit = await commitOf(shell, cacheDir, [`refs/remotes/origin/${branch}`], o);
        if (!commit) throw refusal("package_repo_branch", `${branch} is not a branch of ${asked.repo.url}: a repo is opened on a branch, which Commit and Pull follow`);
        // No folder named: the root, or the one folder that holds strut.yaml, recorded on the repo.
        const at = async (c: string) => {
          const path = await packageFolder({ ref: asked, commit: c, cacheDir }, { shell, timeoutMs: GIT_TIMEOUT });
          return { branch, commit: c, path, tree: await treeOf(path ? { ...asked, path } : asked, c, cacheDir) };
        };
        if (!takeOver) return at(commit);
        // Moving a package here to a repo: the repository holds it as it was
        // installed — at the tip, or at the commit it was installed from,
        // in the branch's history. The working copy starts there.
        const tip = await at(commit).catch(() => undefined);
        if (tip && tip.tree.digest === takeOver.digest) return tip;
        const from = takeOver.commit;
        const inHistory = !!from && /^[0-9a-f]{7,64}$/.test(from) && (await run(["merge-base", "--is-ancestor", from, `refs/remotes/origin/${branch}`], cacheDir)).code === 0;
        const base = inHistory ? await at(from!).catch(() => undefined) : undefined;
        if (base && base.tree.digest === takeOver.digest) return base;
        throw refusal(
          "package_repo_unrelated",
          `${asked.repo.url} (${branch}) does not hold ${takeOver.package} as it is installed here (${takeOver.version ?? ""} ${takeOver.digest?.replace(/^sha256:/, "").slice(0, 12) ?? ""}): ` +
            `neither its branch's tip${from ? ` nor the commit it was installed from (${from.slice(0, 7)}) in that branch's history` : ""} — pick the package's own repository, a fork of it, or an empty repository`.replace("  ", " "),
        );
      });
      const pkg = tree.manifest.package;
      if ((await readAll()).some((r) => r.package === pkg)) throw refusal("package_repo_open", `${pkg} is opened here already — one repo per package`);
      const ref = `git+${asked.repo.url}@${branch}${path ? `#${path}` : ""}`;
      const parent = await forkOf(asked.repo, auth?.token);
      const work = workdirOf(pkg);
      const local = localBranch(pkg);
      await withLock(cacheDir, async () => {
        // A working copy left by a repo closed or opened halfway goes first.
        await run(["worktree", "remove", "--force", "--force", work], cacheDir);
        await rm(work, { recursive: true, force: true });
        await run(["worktree", "prune"], cacheDir);
        await mkdir(dirname(work), { recursive: true });
        await ok(["worktree", "add", "--quiet", "-B", local, work, commit], cacheDir);
        await ok(["branch", "--quiet", `--set-upstream-to=origin/${branch}`, local], work);
      });
      const rec: RepoRecord = {
        package: pkg,
        url: asked.repo.url,
        branch,
        ...(path ? { path } : {}),
        ref,
        commit,
        digest: tree.digest,
        openedAt: (deps.now?.() ?? new Date()).toISOString(),
        ...(input.actor ? { by: input.actor } : {}),
        ...(parent ? { forkOf: parent } : {}),
        ...(originals?.length ? { originals } : {}),
        ...(opts.message ? { message: opts.message } : {}),
      };
      let install: InstallResult;
      try {
        // Create repo's own open takes what it was built from (the same
        // items and pages); a first Open of someone's repo never takes one.
        install = await deps.install(ref, {
          digest: tree.digest,
          commit,
          ...(input.actor ? { actor: input.actor } : {}),
          ...(originals ? { adoptLocal: true } : {}),
          ...(takeOver ? { takeOver: true } : {}),
        });
      } catch (err) {
        await removeWorkdir(pkg, cacheDir);
        throw err;
      }
      await save(rec);
      if (opts.message) await writeMessage(pkg, undefined);
      return { ...(await view(rec)), install };
    });
  };

  const removeWorkdir = async (pkg: string, cacheDir: string) => {
    const work = workdirOf(pkg);
    await withLock(cacheDir, async () => {
      if (existsSync(join(cacheDir, "HEAD"))) {
        await run(["worktree", "remove", "--force", "--force", work], cacheDir);
        await run(["worktree", "prune"], cacheDir);
        await run(["branch", "-D", localBranch(pkg)], cacheDir);
      }
      await rm(work, { recursive: true, force: true });
    });
  };

  return {
    async isOpen(pkg) {
      return (await readAll()).some((r) => r.package === pkg);
    },
    async list() {
      return Promise.all((await readAll()).map(view));
    },
    records: () => readAll(),
    forks: (url, opts = {}) => forks(url, opts.actor),
    async get(pkg) {
      const rec = (await readAll()).find((r) => r.package === pkg);
      return rec ? view(rec) : undefined;
    },
    open: (input) => open(input),

    async create(input) {
      if (!deps.build) throw refusal("package_unsupported", "this strut server builds no packages");
      if (!PACKAGE_NAME.test(input.package ?? "")) throw refusal("package_build_refused", "a package is named publisher/name: two lowercase segments, [a-z][a-z0-9-]*");
      const repo = parseRepo(input.url);
      const branch = input.branch ?? "main";
      const asked = parseGitRef(`git+${repo.url}@${branch}${input.path ? `#${input.path}` : ""}`);
      if (typeof asked === "string") throw refusal("package_source_invalid", asked);
      if ((await readAll()).some((r) => r.package === input.package)) throw refusal("package_repo_open", `${input.package} is opened here already`);
      // What the open after the push would refuse, refused before anything
      // is pushed: the name installed here already, or items made here under it.
      const here = (await listInstalledPackages(deps.files)).find((p) => p.package === input.package);
      if (here) {
        throw refusal(
          "package_conflict",
          `${input.package} is installed here already (${here.door === "repo" ? "from a repo that was closed" : here.door === "distro" ? "by the distro" : `from ${here.source?.ref ?? "a package"}`}) — Create repo makes a NEW package: pick another name, or open that package's own repo`,
        );
      }
      // Items made here under the prefix (a package started here as itself)
      // are what the build carries as they are, and the open takes them.
      const prefix = `${input.package}/`;
      const { url: _u, branch: _b, path: _p, actor: _a, ...req } = input;
      const built = await deps.build(req);
      const { auth } = await authOf(repo.url, input.actor);
      await masked(auth?.token, async () => {
        const scratch = join(deps.cache.root, ".scratch", `create-${randomBytes(8).toString("hex")}`);
        await mkdir(scratch, { recursive: true });
        try {
          const remote = await run(["ls-remote", "--heads", "--tags", repo.url], scratch, auth);
          if (remote.code !== 0) throw refusal("package_repo_unreachable", `could not reach ${repo.url}: ${(remote.stderr || remote.stdout).trim().slice(-500)}`);
          if (remote.stdout.trim()) throw refusal("package_repo_not_empty", `${repo.url} has commits already — Create repo pushes to an EMPTY repository; open one that holds a package with Open repo`);
          await ok(["init", "--quiet", "-b", branch], scratch);
          const into = input.path ? join(scratch, ...input.path.split("/")) : scratch;
          for (const rel of built.files) {
            const to = join(into, ...rel.split("/"));
            await mkdir(dirname(to), { recursive: true });
            await copyFile(join(built.dir, ...rel.split("/")), to);
          }
          await ok(["add", "-A"], scratch);
          await commitAs(scratch, await identityOf(repo, auth?.token, input.actor), `${input.package} ${input.version}\n\nCreated from a strut server.`);
          const push = await run(["push", "--quiet", repo.url, `HEAD:refs/heads/${branch}`], scratch, auth);
          if (push.code !== 0) throw refusal("push_rejected", `the push to ${repo.url} failed — ${(push.stderr || push.stdout).trim().slice(-500)}`);
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      });
      // The bare items the package was built from: what the person may retire.
      const originals: RepoItem[] = [];
      for (const i of built.items) {
        if (i.kind !== "workflow" && i.kind !== "step" && i.kind !== "app") continue;
        const bare = i.name.slice(prefix.length);
        const ws = deps.files.workspace;
        const exists = i.kind === "workflow" ? !!(await ws.getWorkflowMetadata(bare)) : i.kind === "step" ? !!(await ws.getStepMetadata(bare)) : !!(await ws.getApp(bare));
        if (exists && !packagePrefixOf(bare)) originals.push({ kind: i.kind, name: bare });
      }
      const opened = await open({ url: repo.url, ref: branch, ...(input.path ? { path: input.path } : {}), ...(input.actor ? { actor: input.actor } : {}) }, { originals });
      return { ...opened, originals };
    },

    async diff(pkg) {
      const rec = await record(pkg);
      const work = workdirOf(pkg);
      const cacheDir = cachePath(deps.dataDir, parsedOf(rec).repo);
      return withLock(cacheDir, async () => {
        if (rec.merge || (await merging(work))) throw refusal("package_repo_merging", `a pull's merge waits in the working copy (${(await unmerged(work)).join(", ") || "resolved"}) — resolve it and Pull`);
        // Read-only: the edits are written into a scratch worktree at HEAD,
        // which is where a Commit starts too (`toHead`), and staged there.
        // The working copy and its index are never touched.
        const scratch = join(deps.cache.root, ".scratch", `diff-${randomBytes(8).toString("hex")}`);
        await ok(["worktree", "add", "--quiet", "--detach", scratch, "HEAD"], work);
        try {
          await writeEdits(rec, rec.path ? join(scratch, ...rec.path.split("/")) : scratch);
          await ok(["add", "-A", "--", pathspec(rec)], scratch);
          return await diffOf(scratch, ["--cached", "HEAD"], pathspec(rec));
        } finally {
          await run(["worktree", "remove", "--force", "--force", scratch], work);
          await rm(scratch, { recursive: true, force: true });
          await run(["worktree", "prune"], work);
        }
      });
    },

    async commit(pkg, input) {
      const message = input.message?.trim();
      if (!message) throw refusal("package_repo_message", "a commit has a message: what changed");
      const rec = await record(pkg);
      const parsed = parsedOf(rec);
      const work = workdirOf(pkg);
      const cacheDir = cachePath(deps.dataDir, parsed.repo);
      const { auth, secret } = await authOf(rec.url, input.actor);
      const straight = input.branch === rec.branch;
      return masked(auth?.token, async () => {
        const done = await withLock(cacheDir, async () => {
          if (rec.merge || (await merging(work))) throw refusal("package_repo_merging", `a pull's merge waits in the working copy (${(await unmerged(work)).join(", ") || "resolved"}) — resolve it and Pull first`);
          await toHead(rec, work);
          const found = await writeEdits(rec);
          await unwrapLocal(work);
          await ok(["add", "-A", "--", pathspec(rec)], work);
          const staged = await run(["diff", "--cached", "--quiet"], work);
          if (staged.code !== 0 && staged.code !== 1) throw new Error(`git diff --cached failed: ${(staged.stderr || staged.stdout).trim().slice(-2000)}`);
          if (staged.code === 1) await commitAs(work, await identityOf(parsed.repo, auth?.token, input.actor), message);
          const head = (await ok(["rev-parse", "HEAD"], work)).trim();
          const base = `refs/remotes/origin/${rec.branch}`;
          const ahead = (await run(["merge-base", "--is-ancestor", "HEAD", base], work)).code !== 0;
          const diff = await diffOf(work, [`${base}...HEAD`], pathspec(rec));
          if (!ahead) return { head, diff, found, pushed: false as const };
          const fresh = `strut/${pkg.split("/")[1]}-${head.slice(0, 8)}`;
          let target = straight ? rec.branch : (input.branch ?? fresh);
          if ((await run(["check-ref-format", "--branch", target], work)).code !== 0) throw refusal("package_repo_branch", `"${target}" is not a valid branch name`);
          let push = await run(["push", "--quiet", "origin", `HEAD:refs/heads/${target}`], work, auth);
          // The followed branch is protected: the commit goes to a new
          // branch with a pull request into it, as a person would push it.
          let refusedBy: string | undefined;
          if (push.code !== 0 && straight && PROTECTED_PUSH.test(push.stderr || push.stdout)) {
            refusedBy = rec.branch;
            target = fresh;
            push = await run(["push", "--quiet", "origin", `HEAD:refs/heads/${target}`], work, auth);
          }
          if (push.code !== 0) {
            const detail = (push.stderr || push.stdout).trim().slice(-1000);
            if (/\b(401|403)\b|authentication failed|permission .*denied|could not read username/i.test(detail)) throw refusal("no_push_permission", `the push to ${rec.url} was refused — ${detail}`);
            throw refusal(
              "push_rejected",
              `the push to ${target} on ${rec.url} failed${straight && /non-fast-forward|fetch first|rejected/i.test(detail) ? ` — ${rec.branch} moved on the remote: Pull, then Commit again` : ""} — ${detail}`,
            );
          }
          // (git moves origin/<target> with the push: the cache tracks refs/heads/*.)
          return { head, diff, found, pushed: true as const, target, ...(refusedBy ? { protectedBranch: refusedBy } : {}) };
        });
        if (!done.pushed && done.head === rec.commit) {
          return { package: pkg, committed: false, commit: done.head, diff: done.diff, stamped: [] };
        }
        let pr: CommitResult["pr"];
        let prSkipped: string | undefined;
        if (done.pushed && (!straight || done.protectedBranch) && input.pr !== false) {
          const a = { head: done.target!, base: rec.branch, title: message.split("\n")[0]!, body: message.split("\n").slice(1).join("\n").trim() || `From ${pkg}, committed in strut.` };
          if (parsed.repo.host !== "github.com") {
            // Any other forge: the `pull_request` step its host names
            // (src/git-hosts.ts), as the person. The branch is pushed either
            // way, so no step for the host, or one that fails, is a pull
            // request not opened, never a commit that failed.
            try {
              if (!deps.forgePullRequest) throw new Error("pr_no_provider: no forge steps here");
              pr = await deps.forgePullRequest({ url: parsed.repo.url, ...a }, input.actor);
            } catch (err) {
              const text = err instanceof Error ? err.message : String(err);
              const why = /^pr_(no_provider|bad_url):/.test(text)
                ? `nothing here opens a pull request on ${tokenHost(parsed.repo.url) ?? "this repository's host"}`
                : (auth ? text.split(auth.token).join("***") : text).replace(/^[a-z_]+: /, "");
              prSkipped = `${why} — open it on ${parsed.repo.url} from the branch ${done.target}`;
            }
          } else if (!auth) prSkipped = `no token in ${secret ?? "a secret that serves github.com"} to open a pull request with`;
          else {
            const open = deps.pullRequest ?? githubPullRequest;
            if (!rec.forkOf) pr = await open({ owner: parsed.repo.owner, repo: parsed.repo.name, ...a }, auth.token);
            else {
              // A fork's pull request goes to the repository it was forked
              // from. The token that pushed to the fork may have no right to
              // open one there: the branch is pushed either way, so that is
              // a pull request not opened, never a commit that failed.
              const [owner, repo] = rec.forkOf.split("/") as [string, string];
              try {
                pr = await open({ owner, repo, headOwner: parsed.repo.owner, ...a }, auth.token);
              } catch (err) {
                const why = (err instanceof Error ? err.message : String(err)).split(auth.token).join("***").replace(/^[a-z_]+: /, "");
                prSkipped = `${why} — open it on ${rec.forkOf} from the branch ${done.target}`;
              }
            }
          }
        }
        // The commit applied through the repo door: every item stamped with
        // it. The saved message described these edits: it goes.
        const { install } = await apply(said(rec), input.actor);
        return {
          package: pkg,
          committed: true,
          commit: done.head,
          ...(done.pushed ? { branch: done.target, pushed: true } : { pushed: false }),
          ...(done.pushed && done.protectedBranch ? { protectedBranch: done.protectedBranch } : {}),
          ...(pr ? { pr } : {}),
          ...(prSkipped ? { prSkipped } : {}),
          diff: done.diff,
          stamped: [...done.found.added, ...done.found.forked],
          install,
        };
      });
    },

    async adopt(input) {
      if (!PACKAGE_NAME.test(input.package ?? "")) throw refusal("package_source_invalid", "a package is named publisher/name");
      if ((await readAll()).some((r) => r.package === input.package)) throw refusal("package_repo_open", `${input.package} is opened here already`);
      const here = (await listInstalledPackages(deps.files)).find((p) => p.package === input.package);
      if (!here) throw refusal("package_not_installed", `${input.package} is not installed here — Create repo makes a package of what was made here`);
      if (here.door === "repo") throw refusal("package_repo_open", `${input.package} came from a repo that was closed — open that repo again (Open repo)`);
      if (here.door === "distro") throw refusal("package_distro_owned", `${input.package} is followed here (a subscription keeps it up to date), so it is not moved to a repo — a change to it is a code change in the repository it follows`);
      const release = here.digest ? await deps.cache.get(here.digest).catch(() => undefined) : undefined;
      if (!here.digest || !release) throw refusal("package_cache_missing", `${input.package} as installed here is not in the package cache, so what was edited here cannot be told — install it again first`);
      const repo = parseRepo(input.url);
      const { auth } = await authOf(repo.url, input.actor);
      // An EMPTY repository first gets the release as installed: the commit
      // the edits made here are pending against.
      const seeded = await masked(auth?.token, async () => {
        const scratch = join(deps.cache.root, ".scratch", `adopt-${randomBytes(8).toString("hex")}`);
        await mkdir(scratch, { recursive: true });
        try {
          const remote = await run(["ls-remote", "--heads", repo.url], scratch, auth);
          if (remote.code !== 0) throw refusal("package_repo_unreachable", `could not reach ${repo.url}: ${(remote.stderr || remote.stdout).trim().slice(-500)}`);
          if (remote.stdout.trim()) return false;
          const branch = input.ref ?? "main";
          await ok(["init", "--quiet", "-b", branch], scratch);
          const into = input.path ? join(scratch, ...input.path.split("/")) : scratch;
          for (const rel of release.files) {
            const to = join(into, ...rel.split("/"));
            await mkdir(dirname(to), { recursive: true });
            await copyFile(join(release.dir, ...rel.split("/")), to);
          }
          await ok(["add", "-A"], scratch);
          await commitAs(scratch, await identityOf(repo, auth?.token, input.actor), `${input.package} ${here.version ?? ""}`.trim() + `\n\nThe package as installed on a strut server, before its edits there.`);
          const push = await run(["push", "--quiet", repo.url, `HEAD:refs/heads/${branch}`], scratch, auth);
          if (push.code !== 0) throw refusal("push_rejected", `the push to ${repo.url} failed — ${(push.stderr || push.stdout).trim().slice(-500)}`);
          return true;
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      });
      const message = (await readMessages())[input.package];
      const opened = await open(
        { url: repo.url, ...(input.ref ? { ref: input.ref } : seeded ? { ref: "main" } : {}), ...(input.path ? { path: input.path } : {}), ...(input.actor ? { actor: input.actor } : {}) },
        { takeOver: here, ...(message ? { message } : {}) },
      );
      if (opened.package !== input.package) throw refusal("package_name_mismatch", `${repo.url} holds ${opened.package}, not ${input.package}`);
      return { ...opened, seeded };
    },

    async setMessage(pkg, message) {
      const text = message.trim();
      const rec = (await readAll()).find((r) => r.package === pkg);
      if (!rec) {
        // Not opened: kept for the first Commit once it is moved to a repo.
        const here = (await listInstalledPackages(deps.files)).find((p) => p.package === pkg);
        if (!here) await record(pkg);
        if (here?.door === "distro") throw refusal("package_distro_owned", `${pkg} is followed here (a subscription keeps it up to date): it is never moved to a repo, so no commit message waits for one — a change to it is a code change in the repository it follows`);
        return writeMessage(pkg, text || undefined);
      }
      await save(text ? { ...said(rec), message: text } : said(rec));
    },

    async pendingMessage(pkg) {
      return (await readMessages())[pkg];
    },

    async pull(pkg, opts = {}) {
      const rec = await record(pkg);
      const parsed = parsedOf(rec);
      const work = workdirOf(pkg);
      const cacheDir = cachePath(deps.dataDir, parsed.repo);
      const { auth } = await authOf(rec.url, opts.actor);
      return masked(auth?.token, async () => {
        const step = await withLock(cacheDir, async (): Promise<{ conflict?: string[]; local?: string }> => {
          const identity = await identityOf(parsed.repo, auth?.token, opts.actor);
          if (await merging(work)) {
            // A merge a person resolved: concluded, never written over.
            const left = await unmerged(work);
            if (left.length) return { conflict: left };
            await commitAs(work, identity, `Merge ${rec.branch} of ${rec.url}`, ["--no-verify"]);
          }
          // The workspace's edits first, as a commit of their own — unless a
          // merge stopped on them already: then the working copy holds them,
          // and the merge (concluded above, or by hand) is what goes on.
          let local: string | undefined;
          if (!rec.merge) {
            await toHead(rec, work);
            await writeEdits(rec);
            await ok(["add", "-A", "--", pathspec(rec)], work);
            if ((await run(["diff", "--cached", "--quiet"], work)).code === 1) {
              await commitAs(work, identity, rec.message || `Edits in strut before pulling ${rec.branch}`);
              local = (await ok(["rev-parse", "HEAD"], work)).trim();
            }
          }
          try {
            await fetchCache(shell, cacheDir, rec.url, { ...access(auth), timeoutMs: GIT_TIMEOUT });
          } catch (err) {
            throw refusal("package_repo_unreachable", `could not fetch ${rec.url}: ${err instanceof Error ? err.message.slice(-500) : String(err)}`);
          }
          const merge = await shell({ cmd: "git", args: [...identity, "merge", "--no-edit", `refs/remotes/origin/${rec.branch}`], cwd: work, timeoutMs: GIT_TIMEOUT });
          if (merge.code !== 0) {
            const left = await unmerged(work);
            if (left.length) return { conflict: left, ...(local ? { local } : {}) };
            throw new Error(`git merge failed: ${(merge.stderr || merge.stdout).trim().slice(-2000)}`);
          }
          return local ? { local } : {};
        });
        // The edits committed here took the saved message: it goes.
        const kept = step.local ? said(rec) : rec;
        if (step.conflict) {
          const head = (await ok(["rev-parse", "HEAD"], work)).trim();
          if (!rec.merge) await save({ ...kept, merge: head });
          return { package: pkg, commit: head, conflict: step.conflict, ...(step.local ? { local: step.local } : {}) };
        }
        const { rec: next, install } = await apply(kept, opts.actor);
        return { package: pkg, commit: next.commit, ...(step.local ? { local: step.local } : {}), install };
      });
    },

    async retire(pkg, items) {
      const rec = await record(pkg);
      if (!deps.retire) throw refusal("package_unsupported", "this strut server retires nothing");
      const offered = new Set((rec.originals ?? []).map((i) => `${i.kind}:${i.name}`));
      const retired: RepoItem[] = [];
      const failed: Array<RepoItem & { error: string }> = [];
      for (const item of items) {
        if (!offered.has(`${item.kind}:${item.name}`)) {
          failed.push({ ...item, error: `not one of the items ${pkg} was created from` });
          continue;
        }
        try {
          await deps.retire(item);
          retired.push(item);
        } catch (err) {
          failed.push({ ...item, error: err instanceof Error ? err.message : String(err) });
        }
      }
      const gone = new Set(retired.map((i) => `${i.kind}:${i.name}`));
      const left = (rec.originals ?? []).filter((i) => !gone.has(`${i.kind}:${i.name}`));
      const { originals: _o, ...rest } = rec;
      await save(left.length ? { ...rest, originals: left } : rest);
      return { retired, failed };
    },

    async close(pkg) {
      const rec = (await readAll()).find((r) => r.package === pkg);
      if (!rec) return false;
      await removeWorkdir(pkg, cachePath(deps.dataDir, parsedOf(rec).repo));
      await writeAll((await readAll()).filter((r) => r.package !== pkg));
      return true;
    },
  };
}

/** Open (or find) a pull request with the token, as github/create-pr does. */
async function githubPullRequest(a: PullRequestArgs, token: string) {
  const { Octokit } = await import("@octokit/rest");
  const { openPullRequest } = await import("../steps/lib/github/create-pr.js");
  const r = await openPullRequest(new Octokit({ auth: token }) as never, a);
  return { url: r.url, number: r.number, created: r.created };
}
