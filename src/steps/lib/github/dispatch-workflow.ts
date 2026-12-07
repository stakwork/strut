import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { gitTokens, gitVia, type HttpCapability, type StrutCapabilities } from "../../../capabilities.js";
import { pageCall } from "../../../run-step.js";
import { isPreviewLabel } from "../../../apps/files.js";
import { parseGithubRepo } from "./create-pr.js";
import { githubError } from "./pr-status.js";

const API = "https://api.github.com";

type Query = Record<string, string | number | boolean>;

/** The API version whose dispatch answers with the run it started (200:
 *  `workflow_run_id`, `html_url`); an older one answers 204 and no run. */
const API_VERSION = "2026-03-10";

export interface Dispatched {
  repo: string;
  workflow: string;
  ref: string;
  /** The run GitHub started, when it says. */
  runId?: number;
  /** The run's page, else the repository's Actions page. */
  url: string;
}

/** Start `workflow` (its file name or id) on `ref` with `inputs`, as the
 *  token's owner. */
export async function dispatchWorkflow(
  http: HttpCapability,
  a: { owner: string; repo: string; workflow: string; ref: string; inputs?: Query; token: string },
): Promise<Dispatched> {
  const name = `${a.owner}/${a.repo}`;
  const res = await http(`${API}/repos/${a.owner}/${a.repo}/actions/workflows/${encodeURIComponent(a.workflow)}/dispatches`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "strut", authorization: `Bearer ${a.token}`, "x-github-api-version": API_VERSION },
    body: { ref: a.ref, ...(a.inputs && Object.keys(a.inputs).length ? { inputs: a.inputs } : {}) },
    timeout: 60_000,
  });
  if (res.status >= 400) {
    const message = (res.body as { message?: unknown } | undefined)?.message;
    const text = typeof message === "string" ? message : typeof res.body === "string" ? res.body : "";
    const err = githubError({ status: res.status, message: text }, `start ${a.workflow} in ${name}`);
    // Not a rate limit: the token reaches the repository but may not start a run.
    if (res.status === 403 && err.message.startsWith("github_not_found")) {
      throw new Error(`${err.message} — a GitHub App's token needs the App's "Actions: write" permission`);
    }
    throw err;
  }
  const run = res.body as { workflow_run_id?: unknown; html_url?: unknown } | undefined;
  const runId = typeof run?.workflow_run_id === "number" ? run.workflow_run_id : undefined;
  const url = typeof run?.html_url === "string" ? run.html_url : `https://github.com/${name}/actions`;
  return { repo: name, workflow: a.workflow, ref: a.ref, ...(runId !== undefined ? { runId } : {}), url };
}

/**
 * An ADMIN's click on an app's page (stakwork/strut-code PLAN.md, item 6:
 * an admin promotes from the Code app): the page's own call (`pageCall`),
 * by a signed-in viewer who is an admin of this server (`AppRef.admin`, set
 * by the app door alone, never for a member, a visitor or a host), and not
 * a preview's. Strut cannot tell a click from the page's own script, as
 * with `github/merge-pr`'s Merge: what it trusts is the app, whose grants
 * name this step, in front of an admin. A call the page's step makes with
 * its context (a package's `promote`) is still the page's call.
 */
export function adminClick(ctx: Pick<StepContext, "app" | "actor" | "nested" | "path" | "workflow"> | undefined): boolean {
  const app = ctx?.app;
  return !!app && app.admin === true && !!ctx.actor && !isPreviewLabel(app.version) && pageCall(ctx);
}

/**
 * Start a GitHub Actions workflow as the person who asked — their token, on
 * the run that applies their yes. A person's act, as a merge is: it runs
 * only as a proposal a person accepted (`ctx.proposal`), never as an
 * agent's own call, so a host grants it to an agent in `approve:` — or on
 * an admin's click in an app (`adminClick`).
 *
 * Its token is the run's for github.com, read as strut's git steps read
 * theirs (`gitTokens`) and sent only through the run's own http (`gitVia`),
 * so a package's step that calls it (Code's `promote`) needs no
 * `GITHUB_TOKEN` among its own secrets, which its fence would refuse.
 */
export default defineStep({
  type: "github/dispatch-workflow",
  secrets: ["GITHUB_TOKEN"],
  effect: "write",
  description:
    `Start a GitHub Actions workflow that runs on workflow_dispatch, on a branch or tag, with its inputs, as the person whose GitHub token it is. ` +
    `A person's act: it runs only as a proposal the person accepted, or on an admin's click in an app. Propose it; never start one on your own. ` +
    `Output: { repo, workflow, ref, runId, url }: the run it started and its page. ` +
    `Fails with "github_unauthorized: …", "github_not_found: …" (no such workflow, or the token cannot start it: a GitHub App's token needs "Actions: write") or "github_error: …" (HTTP 422: the workflow has no workflow_dispatch trigger, or the ref or an input is wrong).`,
  input: z.object({
    repo: z.string().min(1).describe('"owner/repo" or https://github.com/owner/repo'),
    workflow: z.string().min(1).describe('the workflow\'s file name in .github/workflows ("release.yml") or its id'),
    ref: z.string().min(1).describe("the branch or tag to run it on"),
    inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("the workflow's workflow_dispatch inputs, by name"),
  }),
  output: z.object({
    repo: z.string(),
    workflow: z.string(),
    ref: z.string(),
    runId: z.number().optional(),
    url: z.string(),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx?.proposal && !adminClick(ctx)) {
      throw new Error("github/dispatch-workflow is a person's act: it runs only as a proposal a person accepted, or on an admin's click in an app. Propose it; never start a workflow on your own.");
    }
    const { owner, repo } = parseGithubRepo(cfg.repo);
    const secrets = ctx.services?.secrets;
    const http = gitVia(secrets)?.http ?? ctx.services?.http;
    if (!http) throw new Error("github/dispatch-workflow: no http capability");
    const token = secrets ? await gitTokens(secrets)(`https://github.com/${owner}/${repo}`) : undefined;
    if (!token) throw new Error("github_unauthorized: no GitHub token for you on this server — connect GitHub, then ask again");
    return dispatchWorkflow(http, { owner, repo, workflow: cfg.workflow, ref: cfg.ref, ...(cfg.inputs ? { inputs: cfg.inputs } : {}), token });
  },
});
