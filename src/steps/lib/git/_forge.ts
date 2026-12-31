/**
 * A FORGE'S STEPS, BY HOST (plans/package-seams.md §4): the box's git hosts
 * (`ctx.services.gitHosts`, src/git-hosts.ts) and the steps each names, which
 * `git/repositories`, `git/pull-request`, `git/pull-request-status` and
 * `git/merge-pull-request` call so a caller names no forge. The input and
 * output each provider step takes and answers are strut's, held here and
 * written on those steps' descriptions.
 */
import { z } from "zod";
import type { AnyStepDef, StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { forgeStepsOf, STRUT_GIT_HOSTS, tokenHost, type ForgeStep, type GitHost } from "../../../git-hosts.js";
import { packagePrefixOf } from "../../../package-lookup.js";
import { unfencedServicesOf } from "../../../packages/fence.js";

/** One repository a token reaches, as a `repositories` step answers it.
 *  Fields beyond these pass through. */
export const forgeRepository = z
  .object({
    url: z.string().min(1),
    name: z.string().min(1),
    private: z.boolean().optional(),
    /** When it was last pushed to, ISO 8601. */
    pushed: z.string().optional(),
    description: z.string().optional(),
    /** The person picked it for the token one by one (a GitHub App's
     *  installation on selected repositories), rather than all of an owner's. */
    picked: z.boolean().optional(),
  })
  .passthrough();

/** What a `repositories` step answers for `{ host }`. */
export const repositoriesOutput = z.object({ repositories: z.array(forgeRepository) });

/** What a `pull_request` step answers for `{ url, head, base, title, body }`:
 *  the pull request's page, its number and whether this call opened it. */
export const pullRequestOutput = z
  .object({ url: z.string().min(1), number: z.number().optional(), created: z.boolean().optional() })
  .passthrough();

const checkStatus = z.enum(["failed", "running", "passed", "skipped"]);

/** What a `pull_request_status` step answers for `{ url, logs? }`: the pull
 *  request now. `headSha` is the commit the checks are of, what a merge
 *  names; `mergeable` is null while the forge has not worked it out; checks
 *  come failed first. With `logs`, a failed check may carry its log in a
 *  file of the run's (`log`), or why not (`logError`). Fields beyond these
 *  pass through. */
export const pullRequestStatusOutput = z
  .object({
    url: z.string().min(1),
    repo: z.string().min(1),
    number: z.number(),
    title: z.string(),
    state: z.enum(["open", "draft", "merged", "closed"]),
    author: z.string().optional(),
    head: z.string(),
    base: z.string(),
    headSha: z.string(),
    body: z.string().optional(),
    mergeable: z.boolean().nullable(),
    mergeableState: z.string().optional(),
    checks: z.array(
      z
        .object({
          name: z.string(),
          status: checkStatus,
          url: z.string().optional(),
          finishedAt: z.string().optional(),
          log: z.object({ path: z.string(), lines: z.number(), step: z.string().optional(), end: z.string() }).optional(),
          logError: z.string().optional(),
        })
        .passthrough(),
    ),
    counts: z.object({ passed: z.number(), failed: z.number(), running: z.number(), skipped: z.number(), total: z.number() }),
    files: z.array(z.string()).optional(),
    filesTruncated: z.boolean().optional(),
  })
  .passthrough();
export type PullRequestStatus = z.infer<typeof pullRequestStatusOutput>;

/** What a `merge_pull_request` step answers for `{ url, sha? }`: the pull
 *  request's page and the commit the merge made. Fields beyond these pass
 *  through. */
export const mergePullRequestOutput = z.object({ merged: z.literal(true), url: z.string().min(1), sha: z.string() }).passthrough();

/** The box's hosts, strut's own entry when the bag keeps none. */
export const boxHostsOf = (ctx: StepContext<StrutCapabilities> | undefined): readonly GitHost[] => ctx?.services?.gitHosts?.hosts() ?? STRUT_GIT_HOSTS;

/** Run the provider step `type` on `input` as the run's person: with the
 *  run's own bag, never a calling package step's fenced one — the provider's
 *  own fence holds it to what ITS package declares — and in its own package. */
export async function callForgeStep(ctx: StepContext<StrutCapabilities> | undefined, type: string, input: unknown): Promise<unknown> {
  const def = ctx?.registry?.[type] as AnyStepDef | undefined;
  if (!def || !ctx) throw new Error(`forge_step_missing: the step ${type} is not on this strut server`);
  const { package: _caller, ...rest } = ctx;
  const pkg = packagePrefixOf(type);
  return def.run(def.input.parse(input), { ...rest, services: unfencedServicesOf(ctx.services), ...(pkg ? { package: pkg } : {}) } as StepContext<unknown>);
}

/** The step `url`'s host names as its `field`: refused with `pr_bad_url:`
 *  for a URL no token may be sent to (https, or http to this machine), and
 *  `pr_no_provider:` when nothing here names one — `does` says what it
 *  would have done ("opens a pull request"). */
export function forgeStepFor(ctx: StepContext<StrutCapabilities> | undefined, url: string, field: ForgeStep, does: string): string {
  const host = tokenHost(url);
  if (!host) throw new Error(`pr_bad_url: ${url} is not on a git host — https://<host>/…`);
  const step = forgeStepsOf(boxHostsOf(ctx), host)[field];
  if (!step) throw new Error(`pr_no_provider: nothing here ${does} on ${host} — a package that serves it names a ${field} step on its provides.git entry`);
  return step;
}
