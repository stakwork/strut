import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { callForgeStep, forgeStepFor, pullRequestOutput } from "./_forge.js";
import { SAMPLE_HELD, recordHeld } from "./_shared.js";

const EXAMPLE = `- id: pr
  type: git/pull-request
  config:
    url: "{{ input.repo }}"
    head: "{{ push.branch }}"
    base: "{{ checkout.branch }}"
    title: "{{ input.title }}"
    body: "{{ input.body }}"`;

/**
 * Open a pull request on whatever forge holds the repository
 * (plans/package-seams.md §4; stadeum plans/software.md §5, item 17): the
 * `pull_request` step the URL's host names on its `provides.git` entry —
 * strut's `github/create-pr` for github.com — called as the run's person.
 */
export default defineStep({
  type: "git/pull-request",
  effect: "write",
  description:
    `Open a pull request from head to base on the repository at url, whichever forge holds it: the pull_request step its host names on its package's provides.git entry is called with { url, head, base, title, body } (github.com: strut's github/create-pr), as the run's person — so a caller names no forge. ` +
    `The step answers, and this returns, { url, number?, created? }: the pull request's page, its number, and whether this call opened it (false: the open one for head already existed). ` +
    `In a test's replay nothing is opened: what would have been is recorded (held: true, record). ` +
    `Fails with "pr_bad_url: …" for a URL that is not https (or http to this machine), "pr_no_provider: …" when no package names a pull_request step for the URL's host, and with the step's own error.\n\n${EXAMPLE}`,
  input: z.object({
    url: z.string().min(1).describe("the repository's URL, https://<host>/<owner>/<repo>"),
    head: z.string().min(1).describe("the branch with the change (a git/push step's `branch`)"),
    base: z.string().min(1).describe("the branch to merge into"),
    title: z.string().min(1).describe("pull request title"),
    body: z.string().optional().describe("pull request description (markdown)"),
  }),
  output: pullRequestOutput,
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    // A test's replay opens nothing: what it would have opened is recorded
    // as part of its deliverable.
    if (ctx.trial?.sample) {
      const record = await recordHeld(ctx, "pull-request", { url: cfg.url, head: cfg.head, base: cfg.base, title: cfg.title, ...(cfg.body !== undefined ? { body: cfg.body } : {}) });
      return pullRequestOutput.parse({ url: SAMPLE_HELD, created: false, held: true, record });
    }
    const step = forgeStepFor(ctx, cfg.url, "pull_request", "opens a pull request");
    return pullRequestOutput.parse(await callForgeStep(ctx, step, { url: cfg.url, head: cfg.head, base: cfg.base, title: cfg.title, ...(cfg.body !== undefined ? { body: cfg.body } : {}) }));
  },
});
