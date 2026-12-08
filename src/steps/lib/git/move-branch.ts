import { z } from "zod";
import { defineStep } from "../../../core.js";
import { adminClick } from "../_admin-click.js";
import { AUTH_FAIL_RE, cancelSignal, commitOf, git, gitAccessOf, parseRepo, remoteDefaultBranch, shellOf, withLock, type GitCtx, type GitOpts } from "./_shared.js";
import { commitsCacheOf, fetchCommits, NO_LAZY_FETCH } from "./compare.js";

const EXAMPLE = `- id: promote
  type: git/move-branch
  config:
    repo: "{{ input.url }}"
    branch: stable
    to: "{{ input.stagingCommit }}"
    from: "{{ input.prodCommit }}"`;

/** A full commit id, as git prints one. */
const FULL_SHA = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i, "a full commit id (40 or 64 hex characters)");

/** A branch name: never starting with `-`, since it is an argument; git's
 *  own `check-ref-format --branch` says the rest. */
const BRANCH = z
  .string()
  .min(1)
  .max(255)
  .refine((n) => !n.startsWith("-") && !n.startsWith("refs/"), "a branch's name, never starting with - or refs/");

/** GitHub's words when a token may not change the repository's workflows. */
const WORKFLOWS_RE = /refusing to allow .*\bworkflows?\b/i;

/**
 * Move a branch of a remote to a commit the remote already has, as the
 * run's person: what promoting an environment that follows a branch is
 * (stakwork/strut-code PLAN.md item 7: Promote moves `stable` to what
 * staging runs, with the token of whoever presses the button). With git
 * alone, so on any git host.
 *
 * Only from `from`, the commit the caller read the branch at: the push is
 * `--force-with-lease=refs/heads/<branch>:<from>`, so a branch someone
 * moved since is refused, never overwritten, and a move back (a rollback)
 * works as well as one forward. `to` must be on one of the remote's
 * branches or tags, so the push sends the ref and no files: it goes from
 * git/compare's commits-only cache, fetched first as the run's person (the
 * access check, as git/compare's is). Never the remote's default branch,
 * as git/push never pushes it.
 *
 * A person's act, as `github/dispatch-workflow` is: an accepted proposal
 * (`ctx.proposal`) or an admin's click in an app (`adminClick`), never an
 * agent's own call. The token is the run's for the URL's host (`gitAuth`),
 * so a package's step calls it past its fence, handed to git as every git
 * step hands it. On GitHub a move across a change to the repository's
 * workflows needs a token that may change them (a GitHub App's Workflows
 * permission, a token's `workflow` scope); a workflow's own token never may.
 */
export default defineStep({
  type: "git/move-branch",
  effect: "write",
  description:
    `Move a branch of a remote to a commit it already has, only from the commit you read it at, as the run's person: promoting an environment that follows a branch. With git alone, any host. ` +
    `A person's act: it runs only as a proposal the person accepted, or on an admin's click in an app. Propose it; never move a branch on your own. ` +
    `from and to are full commit ids; to must be on one of the remote's branches or tags; never the remote's default branch. ` +
    `Auth as git/push: the run's token for the URL's host. ` +
    `Fails with "branch_moved: …" (the branch is not at from now: read it again), "move_refused: …" (no such branch, the default branch, a commit on no branch or tag, a bad name), "no_workflow_permission: …" (GitHub: the move changes the repository's workflows and the token may not), "no_push_permission: …", "push_rejected: …" (a protected branch, a remote error), or "remote_denied: …" / "remote_not_found: …" / "remote_unreachable: …" as git/compare does. ` +
    `Output: { repo, branch, from, to }.\n\n${EXAMPLE}`,
  input: z.object({
    repo: z.string().min(1).describe("repository URL, e.g. https://github.com/owner/repo — no credentials in the URL"),
    branch: BRANCH.describe("the branch to move, e.g. stable — never the remote's default branch"),
    to: FULL_SHA.describe("the full commit id to move it to, one on a branch or tag of the remote"),
    from: FULL_SHA.describe("the full commit id the branch is at, as you read it: refused when it moved since"),
    timeoutMs: z.number().int().positive().default(120_000).describe("per git command (default 2 min)"),
  }),
  output: z.object({
    repo: z.string(),
    branch: z.string(),
    from: z.string(),
    to: z.string(),
  }),
  async run(cfg, ctx: GitCtx) {
    if (!ctx?.proposal && !adminClick(ctx)) {
      throw new Error("git/move-branch is a person's act: it runs only as a proposal a person accepted, or on an admin's click in an app. Propose it; never move a branch on your own.");
    }
    const shell = shellOf(ctx);
    const r = parseRepo(cfg.repo);
    const from = cfg.from.toLowerCase();
    const to = cfg.to.toLowerCase();
    const access = await gitAccessOf(ctx, r.url);
    const { cacheDir, sandboxRoot } = commitsCacheOf(ctx, r);
    const short = (c: string) => c.slice(0, 7);

    const cancel = cancelSignal(ctx);
    try {
      return await withLock(cacheDir, async () => {
        const o: Omit<GitOpts, "cwd"> = { ...access, timeoutMs: cfg.timeoutMs, signal: cancel.signal, env: NO_LAZY_FETCH };
        const at = { cwd: cacheDir, ...o };
        await fetchCommits(shell, cacheDir, r.url, o, sandboxRoot);
        const name = await git(shell, ["check-ref-format", "--branch", cfg.branch], at);
        if (name.code !== 0) throw new Error(`move_refused: "${cfg.branch}" is not a branch name`);

        const base = await remoteDefaultBranch(shell, cacheDir, o);
        if (base && base.toLowerCase() === cfg.branch.toLowerCase()) {
          throw new Error(`move_refused: ${cfg.branch} is ${r.url}'s default branch — git/move-branch moves an environment's branch, never the default one`);
        }
        const now = await commitOf(shell, cacheDir, [`refs/remotes/origin/${cfg.branch}`], o);
        if (!now) throw new Error(`move_refused: ${r.url} has no branch ${cfg.branch}`);
        if (now !== from) throw new Error(`branch_moved: ${cfg.branch} is at ${short(now)} now, not ${short(from)} — read it again`);
        // On a branch or tag of the remote: the push then sends no objects,
        // and the cache holds no files to send.
        const on = await git(shell, ["for-each-ref", "--count=1", "--format=%(refname)", "--contains", to, "refs/remotes/origin", "refs/tags"], at);
        if (on.code !== 0 || !on.stdout.trim()) throw new Error(`move_refused: ${short(to)} is on no branch or tag of ${r.url}`);
        await ctx.control?.checkpoint();

        const push = await git(shell, ["push", "--porcelain", `--force-with-lease=refs/heads/${cfg.branch}:${from}`, "origin", `${to}:refs/heads/${cfg.branch}`], at);
        if (push.code !== 0) {
          // --porcelain says a refused ref's reason on stdout; git's own errors are on stderr.
          const said = `${push.stdout}\n${push.stderr}`.trim();
          const detail = (access.auth ? said.split(access.auth.token).join("***") : said).slice(-2000);
          const why = push.timedOut ? "timed out" : detail || `exit ${push.code ?? push.signal}`;
          if (/\bstale info\b/.test(detail)) throw new Error(`branch_moved: ${cfg.branch} moved from ${short(from)} while it was being moved — read it again`);
          if (WORKFLOWS_RE.test(detail)) {
            throw new Error(
              `no_workflow_permission: moving ${cfg.branch} to ${short(to)} changes ${r.url}'s workflows, and the token may not: a GitHub App needs the Workflows permission, a person's token the workflow scope — ${why}`,
            );
          }
          if (AUTH_FAIL_RE.test(detail)) throw new Error(`no_push_permission: ${r.url} refused the move — ${why}`);
          throw new Error(`push_rejected: ${r.url} refused the move — ${why}`);
        }
        return { repo: r.url, branch: cfg.branch, from, to };
      });
    } finally {
      cancel.stop();
    }
  },
});
