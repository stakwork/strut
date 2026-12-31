import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { callForgeStep, forgeStepFor, pullRequestStatusOutput } from "./_forge.js";

const EXAMPLE = `- id: status
  type: git/pull-request-status
  config:
    url: "{{ pr.url }}"`;

/**
 * A pull request as its forge has it now, whichever forge holds it
 * (plans/package-seams.md §4): the `pull_request_status` step the URL's host
 * names on its `provides.git` entry — strut's `github/pr-status` for
 * github.com — called as the run's person. What Jamie's pull request card
 * and the server's failing-checks pass (src/pr-checks.ts) read.
 */
export default defineStep({
  type: "git/pull-request-status",
  effect: "read",
  description:
    `A pull request as it is now, whichever forge holds it: the pull_request_status step its host names on its package's provides.git entry is called with { url, logs? } (github.com: strut's github/pr-status), as the run's person — so a caller names no forge. ` +
    `The step answers, and this returns, { url, repo, number, title, state (open | draft | merged | closed), author?, head, base, headSha, body?, mergeable, mergeableState?, checks: [{ name, status (failed | running | passed | skipped), url?, finishedAt?, log?, logError? }], counts: { passed, failed, running, skipped, total } }: ` +
    `headSha is the commit the checks are of (what git/merge-pull-request's sha names), mergeable is null while the forge has not worked it out, checks come failed first, and other fields pass through. ` +
    `With logs: true, a failed check may carry log: { path, lines, end } — its whole log in a file of the run's to search, and its end — or logError, why not. ` +
    `Fails with "pr_bad_url: …" for a URL that is not https (or http to this machine), "pr_no_provider: …" when no package names a pull_request_status step for the URL's host, and with the step's own error.\n\n${EXAMPLE}`,
  input: z.object({
    url: z.string().min(1).describe("the pull request's page, https://<host>/…"),
    logs: z.boolean().optional().describe("also read each failed check's log into a file to search: why a check failed"),
    files: z.boolean().optional().describe("also list changed file paths in the pull request"),
  }),
  output: pullRequestStatusOutput,
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const step = forgeStepFor(ctx, cfg.url, "pull_request_status", "reads a pull request");
    return pullRequestStatusOutput.parse(
      await callForgeStep(ctx, step, {
        url: cfg.url,
        ...(cfg.logs !== undefined ? { logs: cfg.logs } : {}),
        ...(cfg.files !== undefined ? { files: cfg.files } : {}),
      }),
    );
  },
});
