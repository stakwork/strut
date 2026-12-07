import { z } from "zod";
import { defineStep } from "../../../core.js";
import { lsRemote, parseRepo, parseSymref, type GitCtx } from "./_shared.js";

const EXAMPLE = `- id: head
  type: git/remote-head
  config:
    repo: "{{ input.url }}"`;

/**
 * Ask a remote for its default branch and the commit it points at, the way
 * `git ls-remote --symref <url> HEAD` does: one request, no clone, no
 * cache, nothing written. What a list of repositories checks on a schedule
 * (stadeum/code's `check`, every 15 minutes for each repository).
 *
 * The token is the run's for the URL's host (`secrets.git`, src/git-hosts.ts
 * — its person's), handed to git as `git/checkout` hands it: the child env
 * and an inline credential helper that answers for that host alone. A host
 * no secret serves is asked with none, so a public repository anywhere
 * works. Neither the output nor an error ever holds the token (`lsRemote`).
 */
export default defineStep({
  type: "git/remote-head",
  effect: "read",
  description:
    `Ask a git remote for its default branch and the commit at its head, as \`git ls-remote --symref <url> HEAD\` does: no clone, nothing written, one request. ` +
    `Auth: the run's token for the URL's host — the secret that serves it (GITHUB_TOKEN for github.com; a package's provides.git for another host), the person's own first — handed to git for that host alone; a host no secret serves is asked with none, so any public repository works. ` +
    `Fails with "remote_denied: …" when the remote wants a credential (private, or no repository there) or refuses the token, "remote_not_found: …", "remote_unreachable: …", and "remote_empty: …" when it has no commit yet. ` +
    `Output: { branch, head } — head is the full commit id.\n\n${EXAMPLE}`,
  input: z.object({
    repo: z.string().min(1).describe("repository URL, e.g. https://github.com/owner/repo — no credentials in the URL"),
    timeoutMs: z.number().int().positive().default(30_000).describe("for the one git command (default 30 s)"),
  }),
  output: z.object({
    branch: z.string(),
    head: z.string(),
  }),
  async run(cfg, ctx: GitCtx) {
    const r = parseRepo(cfg.repo);
    const { branch, head } = parseSymref(await lsRemote(ctx, r.url, ["--symref"], ["HEAD"], cfg.timeoutMs));
    if (!head) throw new Error(`remote_empty: ${r.url} has no commits yet: its remote names no head`);
    if (!branch) throw new Error(`remote_empty: ${r.url} does not say which branch is its default`);
    return { branch, head };
  },
});
