import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { ShellCapability } from "../../../capabilities.js";
import { cancelSignal, commitOf, dataDirOf, git, gitAccessOf, gitOk, parseRepo, remoteFailure, shellOf, TRACKING, withLock, type GitCtx, type GitOpts, type RepoRef } from "./_shared.js";

const EXAMPLE = `- id: waiting
  type: git/compare
  config:
    repo: "{{ input.url }}"
    pairs:
      - { base: "{{ input.prodCommit }}", head: main }`;

/** Where container mode keeps this step's cache, in the run's own folder:
 *  `<run>/.git-commits/<host>/<owner>/<name>.git`. Never git/checkout's
 *  `.git-cache` (jobs.ts `SANDBOX_CACHE_DIR`). */
const SANDBOX_COMMITS_DIR = ".git-commits";

/** A subject or a body line is cut to this many characters. */
const MOST_CHARS = 300;

/** A commit id as git prints one: what the remote may be asked for by id. */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** A commit id, full or abbreviated. */
const SHORT_SHA = /^[0-9a-f]{7,64}$/i;

/** A branch, a tag or a commit, as `git check-ref-format` allows a name:
 *  no revision syntax (`~ ^ : ? * [ \\`, `..`, `@{`), so it names nothing
 *  else (a file at a commit would need its tree), and never starting with
 *  `-`, because it is an argument. */
const NAME = z
  .string()
  .min(1)
  .max(255)
  .refine((n) => !/^-|^@$|[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(n), "a branch, a tag or a commit, never starting with -");

/** Where a repository's commits-only cache is, under `dir`:
 *  `<dir>/<host>/<owner>/<name>.git`, the host with its port, so two servers
 *  on one machine never share one. */
function cacheUnder(dir: string, r: RepoRef): string {
  const host = r.host === "local" ? "local" : new URL(r.url).host;
  return join(dir, host, r.owner, `${r.name}.git`);
}

/** The commits-only cache for `r`: `<dataDir>/commits/<host>/<owner>/<name>.git`,
 *  beside git/checkout's `<dataDir>/repos/` and never in it. */
export function commitsCachePath(dataDir: string, r: RepoRef): string {
  return cacheUnder(join(dataDir, "commits"), r);
}

/** The commits-only cache this run uses for `r`, and in container mode the
 *  run's sandbox folder it is in, whose cache goes with the run (its removal
 *  registered here, as git/checkout's is there). What git/compare reads and
 *  git/move-branch pushes from. Use it under `withLock(cacheDir)`. */
export function commitsCacheOf(ctx: GitCtx, r: RepoRef): { cacheDir: string; sandboxRoot?: string } {
  const sandboxRoot = ctx.sandbox?.folders[0];
  if (sandboxRoot === undefined) return { cacheDir: commitsCachePath(dataDirOf(ctx), r) };
  const cacheDir = cacheUnder(join(sandboxRoot, SANDBOX_COMMITS_DIR), r);
  // Registered before anything is made. strut runs no git there: `rm`
  // takes a link the sandbox left away and never follows it.
  ctx.onRunEnd?.(() => withLock(cacheDir, () => rm(join(sandboxRoot, SANDBOX_COMMITS_DIR), { recursive: true, force: true })));
  return { cacheDir, sandboxRoot };
}

/** git never fetches an object it finds missing: a commit the cache lacks is
 *  a `problem`, and nothing here may pull a tree or a file. In a cache
 *  fetched with `--filter`, git would otherwise fetch it on its own, with
 *  every tree under it. */
export const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: "1" };

const commitSchema = z.object({
  commit: z.string(),
  subject: z.string(),
  body: z.string().optional(),
  date: z.string(),
  merge: z.boolean(),
});
type Commit = z.infer<typeof commitSchema>;

/** What `git log --format=%x1e%H%x00%P%x00%cI%x00%s%x00%b` printed. */
export function parseLog(out: string): Commit[] {
  return out
    .split("\x1e")
    .slice(1)
    .map((rec) => {
      const [commit = "", parents = "", date = "", subject = "", body = ""] = rec.split("\x00");
      const first = body
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
      return {
        commit,
        subject: subject.slice(0, MOST_CHARS),
        ...(first ? { body: first.slice(0, MOST_CHARS) } : {}),
        date,
        merge: parents.trim().split(/\s+/).length > 1,
      };
    });
}

/**
 * What one commit has that another lacks, on any git host, with git alone:
 * no forge's API. One fetch of the remote's commits, with no trees and no
 * files (`--filter=tree:0`), into a cache of this step's own, then for each
 * pair `git log --first-parent base..head`: newest first, a merged pull
 * request one entry (its merge commit, whose message holds its title on
 * GitHub and GitLab). What stadeum/code's environments read to say which
 * pull requests wait for an environment (stakwork/strut-code#23).
 *
 * The cache is never git/checkout's: a `--filter` fetch marks a repository
 * a partial clone, and every later plain fetch into it would then leave
 * the trees out too, so a working copy made from it could not read an
 * older commit's files without a credential. The fetch runs on every call,
 * as the run's person with the token for the URL's host, as git/checkout's
 * does: it is the access check, so nobody reads a private repository's
 * commits from another person's fetch.
 */
export default defineStep({
  type: "git/compare",
  effect: "read",
  description:
    `Say what one commit has that another lacks, for up to 20 pairs of one repository, with git alone (any host, no forge API): \`git log --first-parent base..head\` after one fetch of the remote's commits, without their files. ` +
    `base and head are each a branch of the remote, a tag or a commit (full, or 7+ hex characters), tried in that order. ` +
    `Auth as git/checkout: the run's token for the URL's host, handed to git for that host alone; a host no secret serves is asked with none. ` +
    `Fails with "remote_denied: …", "remote_not_found: …" or "remote_unreachable: …" as git/remote-head does; a name or commit the remote does not have is that pair's \`problem\`, and the other pairs still answer. ` +
    `Output: { pairs: [{ base, head, baseCommit?, headCommit?, ahead?: [{ commit, subject, body?, date, merge }], aheadCount?, behindCount?, truncated?, problem? }] }, one per pair in the order asked. ` +
    `ahead: what head has that base lacks, newest first, first parent only (a merged pull request is one entry, its merge commit), at most \`limit\`; body is the first line of the message after the subject (a GitHub or GitLab merge's pull request title); date the committer date. ` +
    `aheadCount and behindCount count each way in all. A commit is in another when { base: <the other>, head: <the commit> } has aheadCount 0.\n\n${EXAMPLE}`,
  input: z.object({
    repo: z.string().min(1).describe("repository URL, e.g. https://github.com/owner/repo — no credentials in the URL"),
    pairs: z
      .array(z.object({ base: NAME, head: NAME }))
      .min(1)
      .max(20)
      .describe("each a base and a head: a branch of the remote, a tag, or a commit"),
    limit: z.number().int().min(1).max(200).default(200).describe("the most commits listed for one pair (default 200)"),
    timeoutMs: z.number().int().positive().default(120_000).describe("per git command (default 2 min)"),
  }),
  output: z.object({
    pairs: z.array(
      z.object({
        base: z.string(),
        head: z.string(),
        baseCommit: z.string().optional(),
        headCommit: z.string().optional(),
        ahead: z.array(commitSchema).optional(),
        aheadCount: z.number().int().optional(),
        behindCount: z.number().int().optional(),
        truncated: z.boolean().optional(),
        problem: z.string().optional(),
      }),
    ),
  }),
  async run(cfg, ctx: GitCtx) {
    const shell = shellOf(ctx);
    const r = parseRepo(cfg.repo);
    const access = await gitAccessOf(ctx, r.url);
    // In container mode git runs in the run's sandbox, so the cache is in the
    // run's folder and goes with the run, as git/checkout's does there.
    const { cacheDir, sandboxRoot } = commitsCacheOf(ctx, r);

    const cancel = cancelSignal(ctx);
    try {
      return await withLock(cacheDir, async () => {
        const o: Omit<GitOpts, "cwd"> = { ...access, timeoutMs: cfg.timeoutMs, signal: cancel.signal, env: NO_LAZY_FETCH };
        const at = { cwd: cacheDir, ...o };
        await fetchCommits(shell, cacheDir, r.url, o, sandboxRoot);
        await ctx.control?.checkpoint();

        // Each name once: the remote's branch of that name, a tag, a commit.
        const commits = new Map<string, string>();
        const resolve = (name: string) => commitOf(shell, cacheDir, [`refs/remotes/origin/${name}`, `refs/tags/${name}`, ...(SHORT_SHA.test(name) ? [name] : [])], o);
        const names = [...new Set(cfg.pairs.flatMap((p) => [p.base, p.head]))];
        for (const name of names) commits.set(name, await resolve(name));
        // A commit on no branch or tag: asked of the remote once, by its id.
        for (const name of names) {
          if (commits.get(name) || !FULL_SHA.test(name)) continue;
          const got = await git(shell, ["fetch", "--quiet", "--filter=tree:0", "origin", name], at);
          if (got.code === 0) commits.set(name, await resolve(name));
        }

        const pairs = [];
        for (const { base, head } of cfg.pairs) {
          const baseCommit = commits.get(base);
          const headCommit = commits.get(head);
          const known = { base, head, ...(baseCommit ? { baseCommit } : {}), ...(headCommit ? { headCommit } : {}) };
          if (!baseCommit || !headCommit) {
            const missing = [...new Set([baseCommit ? "" : base, headCommit ? "" : head].filter(Boolean))];
            pairs.push({ ...known, problem: `no branch, tag or commit ${missing.map((n) => `"${n}"`).join(" or ")} in ${r.url}` });
            continue;
          }
          const ahead = parseLog(
            await gitOk(shell, ["log", "--first-parent", `--max-count=${cfg.limit}`, "--format=%x1e%H%x00%P%x00%cI%x00%s%x00%b", `${baseCommit}..${headCommit}`], {
              ...at,
              maxOutputChars: 16_000_000,
            }),
          );
          const count = async (range: string) => Number((await gitOk(shell, ["rev-list", "--first-parent", "--count", range], at)).trim());
          const aheadCount = ahead.length < cfg.limit ? ahead.length : await count(`${baseCommit}..${headCommit}`);
          const behindCount = await count(`${headCommit}..${baseCommit}`);
          pairs.push({ ...known, ahead, aheadCount, behindCount, ...(aheadCount > ahead.length ? { truncated: true } : {}) });
        }
        return { pairs };
      });
    } finally {
      cancel.stop();
    }
  },
});

/** Make the cache when it is not there, then fetch the remote's commits,
 *  with no trees or files, from `url` as asked (`origin`, set on every
 *  call): its branches into `origin/*` and its tags, with `--prune`. A
 *  remote that cannot filter sends everything, with a warning, and the
 *  answer is the same. The cache's own HEAD is never born, so git finds no
 *  `.mailmap` or `.gitmodules` to read a tree for. A failure is
 *  `remoteFailure`'s. Run it under the cache's lock.
 *
 *  `sandboxRoot`: container mode, where the run's sandbox writes that
 *  folder, so strut opens nothing there itself: git makes the cache, and
 *  `git init` on one that is there keeps it (as `fetchCache`). */
export async function fetchCommits(shell: ShellCapability, cacheDir: string, url: string, o: Omit<GitOpts, "cwd">, sandboxRoot: string | undefined): Promise<void> {
  if (sandboxRoot !== undefined || !existsSync(join(cacheDir, "HEAD"))) {
    if (sandboxRoot === undefined) {
      await mkdir(dirname(cacheDir), { recursive: true });
      await rm(cacheDir, { recursive: true, force: true }); // a half-made cache
    }
    await gitOk(shell, ["init", "--bare", "--quiet", cacheDir], { cwd: sandboxRoot ?? dirname(cacheDir), ...o });
  }
  // A named remote: git records a `--filter` fetch's remote as the one that
  // holds what the cache left out.
  await gitOk(shell, ["config", "remote.origin.url", url], { cwd: cacheDir, ...o });
  const timeoutMs = o.timeoutMs ?? 600_000;
  const res = await git(shell, ["fetch", "--quiet", "--prune", "--filter=tree:0", "origin", TRACKING, "+refs/tags/*:refs/tags/*"], { cwd: cacheDir, ...o, timeoutMs });
  if (res.code !== 0) throw remoteFailure(url, res, o.auth, timeoutMs, "fetch");
}
