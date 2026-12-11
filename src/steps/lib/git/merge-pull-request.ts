import { z } from "zod";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { pageCall } from "../../../run-step.js";
import { callForgeStep, forgeStepFor, mergePullRequestOutput } from "./_forge.js";

/**
 * Merge a pull request, whichever forge holds it (plans/package-seams.md
 * §4): the `merge_pull_request` step the URL's host names on its
 * `provides.git` entry — strut's `github/merge-pr` for github.com — called
 * as the run's person. A person's act, held here whatever the forge's step
 * does: strut's own app's call for its viewer (Jamie's Merge button,
 * plans/jamie-app.md §5), or a proposal a person accepted — never an
 * agent's tool.
 */
export default defineStep({
  type: "git/merge-pull-request",
  effect: "write",
  description:
    `Merge a pull request, whichever forge holds it: the merge_pull_request step its host names on its package's provides.git entry is called with { url, sha? } (github.com: strut's github/merge-pr), as the run's person — so a caller names no forge. ` +
    `Only a person merges: from strut's own app, or as a proposal a person accepted. ` +
    `The step merges at sha — the head the person looked at, git/pull-request-status's headSha — and refuses, with the reason, when it is not open, is a draft, has conflicts or has commits newer than sha. ` +
    `It answers, and this returns, { merged: true, url, sha }: the pull request's page and the commit the merge made; other fields pass through. ` +
    `Fails with "pr_bad_url: …" for a URL that is not https (or http to this machine), "pr_no_provider: …" when no package names a merge_pull_request step for the URL's host, and with the step's own error.`,
  input: z.object({
    url: z.string().min(1).describe("the pull request's page, https://<host>/…"),
    sha: z.string().optional().describe("the head commit the person looked at (git/pull-request-status's headSha): refused when the branch moved past it"),
  }),
  output: mergePullRequestOutput,
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const page = isFirstParty(ctx.app) && !!ctx.actor && pageCall(ctx);
    if (!page && !ctx.proposal) {
      throw new Error(
        "git/merge-pull-request is a person's act: it runs only from strut's own app (its Merge button) or as a proposal a person accepted. Propose it; never merge on your own.",
      );
    }
    const step = forgeStepFor(ctx, cfg.url, "merge_pull_request", "merges a pull request");
    return mergePullRequestOutput.parse(await callForgeStep(ctx, step, { url: cfg.url, ...(cfg.sha ? { sha: cfg.sha } : {}) }));
  },
});
