import { z } from "zod";
import { defineStep } from "../../../core.js";
import { lsRemote, parseRepo, type GitCtx } from "./_shared.js";

const EXAMPLE = `- id: tags
  type: git/remote-refs
  config:
    repo: "{{ input.url }}"
    patterns: ["refs/tags/*"]`;

/** The most refs one call answers; past it, `truncated`. */
export const MOST_REFS = 5000;

/** A pattern as `git ls-remote` takes one: a glob over a ref's name, never
 *  an option (it is an argument). */
const PATTERN = /^[A-Za-z0-9._/*][A-Za-z0-9._/*+-]*$/;

/** What `git ls-remote` printed, each ref once: an annotated tag as the
 *  commit it points at (its `^{}` line), not the tag object. */
export function parseRefs(out: string): Array<{ name: string; commit: string }> {
  const refs = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64})\t(refs\/\S+?)(\^\{\})?$/.exec(line.trim());
    if (!m) continue;
    const [, commit, name, peeled] = m;
    if (peeled || !refs.has(name!)) refs.set(name!, commit!);
  }
  return [...refs].map(([name, commit]) => ({ name, commit }));
}

/**
 * A remote's branches and tags and the commit each points at, the way
 * `git ls-remote --heads --tags <url> [patterns…]` lists them: one request,
 * no clone, nothing written. A branch other than the default one, or the
 * tags a release is named by, read as `git/remote-head` reads the default
 * branch (stadeum/code's environments: a package's `stable` branch, a
 * repository's newest release). Asked as the run's person, with the token
 * for the URL's host (`lsRemote`).
 */
export default defineStep({
  type: "git/remote-refs",
  effect: "read",
  description:
    `List a git remote's branches and tags with the commit each points at, as \`git ls-remote --heads --tags <url> [patterns…]\` does: no clone, nothing written, one request. ` +
    `patterns narrow it, each a glob matched against the end of a ref's name, as git matches them: "refs/heads/stable", "refs/tags/v*", or "stable" (a branch or a tag of that name). ` +
    `An annotated tag is given as the commit it points at. Auth as git/remote-head: the run's token for the URL's host, handed to git for that host alone; a host no secret serves is asked with none. ` +
    `Fails with "remote_denied: …", "remote_not_found: …" or "remote_unreachable: …" as git/remote-head does; a remote with no commits answers no refs. ` +
    `Output: { refs: [{ name, commit }], truncated? } — name is the full ref (refs/heads/main, refs/tags/v1.4.0), commit the full commit id, in git's order; truncated when there were more than ${MOST_REFS}.\n\n${EXAMPLE}`,
  input: z.object({
    repo: z.string().min(1).describe("repository URL, e.g. https://github.com/owner/repo — no credentials in the URL"),
    patterns: z
      .array(z.string().regex(PATTERN, "a pattern is a ref's name or a glob over one (refs/tags/v*), never starting with -").max(200))
      .max(20)
      .optional()
      .describe("only the refs matching one of these (default: every branch and tag)"),
    timeoutMs: z.number().int().positive().default(30_000).describe("for the one git command (default 30 s)"),
  }),
  output: z.object({
    refs: z.array(z.object({ name: z.string(), commit: z.string() })),
    truncated: z.boolean().optional(),
  }),
  async run(cfg, ctx: GitCtx) {
    const r = parseRepo(cfg.repo);
    const refs = parseRefs(await lsRemote(ctx, r.url, ["--heads", "--tags"], cfg.patterns ?? [], cfg.timeoutMs));
    return refs.length > MOST_REFS ? { refs: refs.slice(0, MOST_REFS), truncated: true } : { refs };
  },
});
