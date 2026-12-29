import { existsSync } from "node:fs";
import { mkdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { defineStep } from "../../../core.js";
import { shellCapability, type ShellCapability, type StrutCapabilities } from "../../../capabilities.js";
import { idProblem } from "../../../session-store.js";
import { refRepository, repoAddress } from "../../../packages/origin.js";
import { SANDBOX_CACHE_DIR, holdJob, jobRoot, jobTtlMs, readJobRecord, reholdJob, releaseWith, sweepJobs, touchJob } from "../../../jobs.js";
import {
  cacheFor,
  cancelSignal,
  commitOf,
  dataDirOf,
  fetchCache,
  git,
  gitAccessOf,
  gitOk,
  parseRepo,
  remoteDefaultBranch,
  SHA_RE,
  shellOf,
  withLock,
  worktreeRoot,
  type GitCtx,
  type GitOpts,
} from "./_shared.js";

/**
 * A fresh, isolated working copy of a repository at a ref — what an `agent`
 * or `exec` step works in (`cwd`). Internally a credential-free bare cache
 * per remote under `<dataDir>/repos/` (made once, fetched every run; the
 * remote's branches as `origin/<name>`, so a branch an agent makes in a
 * working copy is its own and outlives other runs' fetches) plus a
 * detached worktree per run INSIDE THE RUN'S OWN DIRECTORY — its artifact
 * dir, `<artifacts>/<runId>/<repo>`, the directory `job/dir` hands a run
 * that has no job, so `cwd: "{{ dir.path }}"` holds the repositories either
 * way (plans/jobs.md §2: a run has one directory, the job's or its own) —
 * removed when the run ends (`ctx.onRunEnd`): success, error or cancel. A
 * bare bag with no `artifacts` capability falls back to
 * `<dataDir>/worktrees/<runId>/`.
 *
 * The token is the run's for the repository's host (`secrets.git`,
 * src/git-hosts.ts: GITHUB_TOKEN for github.com, a package's
 * `provides.git` for another host — the person's own first). It reaches
 * git through the child env and an inline credential helper that answers
 * for that host alone; the checkout stores no credential, so the agent's
 * bash cannot push from it. See `_shared.ts`.
 *
 * With `workdir` the working copy is KEPT, inside a JOB's directory
 * (plans/jobs.md §2; jobs.ts): `<dataDir>/jobs/<name>/<repo>`, the same
 * path on every run that names it, left as the last run left it, held by
 * one run at a time, and removed once the job is idle for
 * `STRUT_WORKDIR_TTL_DAYS` — the job's other files stay. What an agent
 * `session` works in; `workdir: "{{ $job }}"` on a run launched with a job.
 */
const EXAMPLE = `- id: checkout
  type: git/checkout
  config:
    repo: "https://github.com/{{ input.owner }}/{{ input.repo }}"
- id: change
  type: agent
  config:
    cwd: "{{ checkout.path }}"
    prompt: "{{ input.prompt }}"`;

export default defineStep({
  type: "git/checkout",
  example: EXAMPLE,
  effect: "read",
  description:
    `Check out a git repository into an isolated working copy and return its path, the cwd for an agent or exec step. ` +
    `The copy is removed when the run ends, unless \`workdir\` keeps it in a job's directory. Private repos use the run's token for the host. ` +
    `When the output has \`package\`, the repo is a package on this server: change it with package/commit, not in this checkout.`,
  input: z.object({
    repo: z.string().min(1).describe("repository URL, no credentials in it"),
    ref: z.string().min(1).optional().describe("branch, tag or sha; default the remote's default branch"),
    workdir: z
      .string()
      .optional()
      .describe(
        'job whose directory keeps the copy (usually "{{ $job }}"; as a tool, your job id): later runs naming it get it as left (reused: true; `ref` applies only on creation). One run per job at a time. Omit for a fresh copy.',
      ),
    timeoutMs: z.number().int().positive().default(600_000).describe("per git command, ms"),
  }),
  output: z.object({
    path: z.string(),
    sha: z.string(),
    ref: z.string(),
    branch: z.string(),
    repo: z.string(),
    host: z.string(),
    url: z.string(),
    reused: z.boolean().optional(),
    package: z.object({ name: z.string(), hint: z.string() }).optional(),
  }),
  async run(cfg, ctx: GitCtx) {
    const shell = shellOf(ctx);
    const dataDir = dataDirOf(ctx);
    const r = parseRepo(cfg.repo);
    const access = await gitAccessOf(ctx, r.url);
    const kept = cfg.workdir;
    if (kept !== undefined) {
      const problem = idProblem(kept);
      if (problem) throw new Error(`git/checkout: workdir "${kept}" ${problem}`);
    }
    // A run has one directory: the job's (kept, `workdir`), or its own — the
    // artifact dir, where `job/dir` points a run with no job, so a workflow's
    // `cwd: "{{ dir.path }}"` holds the repositories in both cases.
    const artifacts = (ctx.services as Partial<StrutCapabilities> | undefined)?.artifacts;
    const ownRoot = kept === undefined ? await artifacts?.dir(ctx.runId) : undefined;
    const wtRoot = kept !== undefined ? jobRoot(dataDir, kept) : (ownRoot ?? worktreeRoot(dataDir, ctx.runId));
    const wtDir = join(wtRoot, r.name);
    const cacheDir = cacheFor(ctx, dataDir, wtRoot, r);

    if (kept !== undefined) {
      holdJob(ctx, wtRoot, kept);
      // Used now — so the sweep, which runs before this checkout takes its
      // cache's lock (it takes others'), leaves this one alone.
      await touchJob(wtRoot, kept);
      // Other jobs' folders: strut's own commands, never the run's sandbox (§4).
      await sweepJobs(ctx.sandbox ? shellCapability() : shell, dataDir, jobTtlMs(), { release: releaseWith(ctx.registry, ctx.services) });
    } else {
      // Cleanup is registered BEFORE anything is created, so a checkout that
      // fails halfway (or is cancelled mid-clone) still leaves no worktree.
      ctx.onRunEnd?.(async () => {
        await withLock(cacheDir, async () => {
          // A cache of the run's own (container mode) goes with it: no git.
          if (!ctx.sandbox && existsSync(join(cacheDir, "HEAD"))) {
            await git(shell, ["worktree", "remove", "--force", "--force", wtDir], { cwd: cacheDir, timeoutMs: 60_000 });
            await git(shell, ["worktree", "prune"], { cwd: cacheDir, timeoutMs: 60_000 });
          }
          await rm(wtDir, { recursive: true, force: true });
          if (ctx.sandbox) await rm(join(wtRoot, SANDBOX_CACHE_DIR), { recursive: true, force: true });
          // The fallback root is this step's own; the artifact dir is the run's.
          if (ownRoot === undefined) await rmdir(wtRoot).catch(() => {}); // only when this was the run's last working copy
        });
      });
    }

    const cancel = cancelSignal(ctx);
    // A hint, never a refusal: a change only the repository holds (CI, a
    // README) is still made in a checkout.
    const pkg = await packageOfRepo(ctx, r.url);
    try {
      const out = await withLock(cacheDir, async () => {
        const o = { ...access, timeoutMs: cfg.timeoutMs, signal: cancel.signal };
        await fetchCache(shell, cacheDir, r.url, o, ctx.sandbox ? wtRoot : undefined);
        await ctx.control?.checkpoint();

        const branch = await remoteDefaultBranch(shell, cacheDir, o);
        if (!branch) throw new Error(`git/checkout: could not determine the default branch of ${r.url}`);
        const where = { branch, repo: `${r.owner}/${r.name}`, host: r.host, url: r.url };

        // A kept working copy is left exactly as the last run left it.
        if (kept !== undefined && existsSync(join(wtDir, ".git"))) {
          const head = (await gitOk(shell, ["rev-parse", "HEAD"], { cwd: wtDir, ...o })).trim();
          const was = (await readJobRecord(wtRoot))?.repos[wtDir]?.ref ?? cfg.ref ?? branch;
          return { path: wtDir, sha: head, ref: was, ...where, reused: true };
        }

        // A past job's case (`ctx.trial.cut`): the default branch as it was
        // then, in a clone of its own with none of the cache's other refs and
        // no remote, so nothing later is in reach and nothing is pushed.
        const cut = ctx.trial?.cut;
        if (cut) {
          const sha = await commitAtCut(shell, cacheDir, branch, cut, cfg.ref, r.url, o);
          await rm(wtDir, { recursive: true, force: true });
          await mkdir(wtDir, { recursive: true });
          const tmp = `refs/strut-cut/${ctx.runId}`;
          await gitOk(shell, ["update-ref", tmp, sha], { cwd: cacheDir, ...o });
          try {
            await gitOk(shell, ["init", "--quiet", "-b", branch], { cwd: wtDir, ...o });
            await gitOk(shell, ["fetch", "--quiet", "--no-tags", cacheDir, tmp], { cwd: wtDir, ...o });
            await gitOk(shell, ["reset", "--quiet", "--hard", "FETCH_HEAD"], { cwd: wtDir, ...o });
          } finally {
            await git(shell, ["update-ref", "-d", tmp], { cwd: cacheDir, ...o });
          }
          if (kept === undefined) return { path: wtDir, sha, ref: branch, ...where };
          await touchJob(wtRoot, kept, { dir: wtDir, cache: cacheDir, ref: branch });
          return { path: wtDir, sha, ref: branch, ...where, reused: false };
        }

        const ref = cfg.ref ?? branch;
        // The remote's branch of that name first, then a tag or a sha.
        const revParse = () => commitOf(shell, cacheDir, [`refs/remotes/origin/${ref}`, ref], o);
        let sha = await revParse();
        if (!sha && SHA_RE.test(ref)) {
          // A commit not on any branch or tag: GitHub serves reachable shas.
          await git(shell, ["fetch", "--quiet", "origin", ref], { cwd: cacheDir, ...o });
          sha = await revParse();
        }
        if (!sha) throw new Error(`git/checkout: ref "${ref}" not found in ${r.url}`);

        // A retry of this step in the same run starts over.
        await rm(wtDir, { recursive: true, force: true });
        await git(shell, ["worktree", "prune"], { cwd: cacheDir, ...o });
        await mkdir(wtRoot, { recursive: true });
        await gitOk(shell, ["worktree", "add", "--detach", "--quiet", wtDir, sha], { cwd: cacheDir, ...o });

        if (kept === undefined) return { path: wtDir, sha, ref, ...where };
        await touchJob(wtRoot, kept, { dir: wtDir, cache: cacheDir, ref });
        return { path: wtDir, sha, ref, ...where, reused: false };
      });
      return pkg ? { ...out, package: pkg } : out;
    } finally {
      cancel.stop();
    }
  },
  // A resume replays a kept checkout (a wake after a park, a restart): the
  // job's hold went with the park or the process, and is taken again here,
  // after any run that took the job meanwhile (as job/dir's).
  async onReplay(cfg, ctx: GitCtx) {
    if (cfg.workdir === undefined) return;
    await reholdJob(ctx, jobRoot(dataDirOf(ctx), cfg.workdir), cfg.workdir);
  },
});

/**
 * The commit a past job's case checks out: the default branch's own last
 * commit before `cut` (first parents only, so a branch merged later is not
 * it). A `ref` is honoured only when it is that branch, or a commit on it
 * by then; anything else (a branch made later) is "not found", as it was.
 */
async function commitAtCut(
  shell: ShellCapability,
  cacheDir: string,
  branch: string,
  cut: string,
  ref: string | undefined,
  url: string,
  o: Omit<GitOpts, "cwd">,
): Promise<string> {
  const at = (await git(shell, ["rev-list", "-1", "--first-parent", `--before=${cut}`, `refs/remotes/origin/${branch}`], { cwd: cacheDir, ...o })).stdout.trim();
  if (!at) throw new Error(`git/checkout: ${url} had no commit on ${branch} before ${cut}`);
  if (!ref || ref === branch) return at;
  const sha = SHA_RE.test(ref) ? (await git(shell, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: cacheDir, ...o })).stdout.trim() : "";
  if (sha && (await git(shell, ["merge-base", "--is-ancestor", sha, at], { cwd: cacheDir, ...o })).code === 0) return sha;
  throw new Error(`git/checkout: ref "${ref}" not found in ${url} as of ${cut}`);
}

/** The package on this server whose repository `url` is — opened here as a
 *  repo, or installed from it — with what to do instead of editing it in a
 *  checkout. None when it is no package's, or the server says nothing. */
async function packageOfRepo(ctx: GitCtx, url: string): Promise<{ name: string; hint: string } | undefined> {
  const list = (ctx.services as Partial<StrutCapabilities> | undefined)?.packages?.list;
  if (!list) return undefined;
  // A followed package's repository gets no hint: a change to it IS a code
  // change there (the Packages page).
  const same = (other: string | undefined) => !!other && refRepository(other).toLowerCase() === repoAddress(url).toLowerCase();
  const found = (await list().catch(() => [])).find((p) => same(p.repo) || (!!p.source?.startsWith("git+") && same(p.source)));
  if (!found) return undefined;
  return {
    name: found.package,
    hint: found.repo
      ? `This repository is opened on this server as the package ${found.package}: change its workflows, steps, apps and pages HERE, on the server, and commit them with package/commit — not in this checkout (the Packages page).`
      : `The package ${found.package} is installed on this server from this repository: change it HERE, on the server, not in this checkout; to send the change to git, move it to a repo first (package/move-to-repo; the Packages page).`,
  };
}

