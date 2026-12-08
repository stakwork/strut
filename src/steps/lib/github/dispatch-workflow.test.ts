import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { secretsCapability, type HttpCapability, type HttpRequestOptions, type HttpResponse } from "../../../capabilities.js";
import { defineStep, type AnyStepDef, type StepContext } from "../../../core.js";
import { fenceStep } from "../../../packages/fence.js";
import { RUN_STEP_FLOW } from "../../../run-step.js";
import { adminClick } from "../_admin-click.js";
import dispatchStep, { dispatchWorkflow } from "./dispatch-workflow.js";

/** An http capability that answers `res` and records each request. */
function fakeHttp(res: Partial<HttpResponse>) {
  const asked: Array<{ url: string; opts: HttpRequestOptions }> = [];
  const http: HttpCapability = async (url, opts = {}) => {
    asked.push({ url, opts });
    return { status: 200, ok: true, headers: {}, body: undefined, ...res };
  };
  return { http, asked };
}

describe("github/dispatch-workflow", () => {
  it("starts the workflow on the ref with its inputs, and says which run", async () => {
    const { http, asked } = fakeHttp({ body: { workflow_run_id: 42, run_url: "https://api.github.com/repos/a/b/actions/runs/42", html_url: "https://github.com/a/b/actions/runs/42" } });
    const out = await dispatchWorkflow(http, { owner: "a", repo: "b", workflow: "release.yml", ref: "main", inputs: { dry_run: true }, token: "t0k" });
    assert.deepEqual(out, { repo: "a/b", workflow: "release.yml", ref: "main", runId: 42, url: "https://github.com/a/b/actions/runs/42" });
    assert.equal(asked[0]!.url, "https://api.github.com/repos/a/b/actions/workflows/release.yml/dispatches");
    assert.equal(asked[0]!.opts.method, "POST");
    assert.deepEqual(asked[0]!.opts.body, { ref: "main", inputs: { dry_run: true } });
    assert.equal(asked[0]!.opts.headers?.authorization, "Bearer t0k");
    assert.equal(asked[0]!.opts.headers?.["x-github-api-version"], "2026-03-10");
  });

  it("GitHub answering 204, with no run: the repository's Actions page", async () => {
    const { http, asked } = fakeHttp({ status: 204, body: "" });
    assert.deepEqual(await dispatchWorkflow(http, { owner: "a", repo: "b", workflow: "123", ref: "v1.0", token: "t" }), { repo: "a/b", workflow: "123", ref: "v1.0", url: "https://github.com/a/b/actions" });
    assert.deepEqual(asked[0]!.opts.body, { ref: "v1.0" }, "no inputs: none sent");
  });

  it("a refusal says why: the App's permission, or GitHub's own words", async () => {
    await assert.rejects(
      dispatchWorkflow(fakeHttp({ status: 403, ok: false, body: { message: "Resource not accessible by integration" } }).http, { owner: "a", repo: "b", workflow: "release.yml", ref: "main", token: "t" }),
      /^Error: github_not_found: GitHub would not let this token start release\.yml in a\/b \(HTTP 403: Resource not accessible by integration\) — a GitHub App's token needs the App's "Actions: write" permission$/,
    );
    await assert.rejects(
      dispatchWorkflow(fakeHttp({ status: 422, ok: false, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } }).http, { owner: "a", repo: "b", workflow: "ci.yml", ref: "main", token: "t" }),
      /^Error: github_error: could not start ci\.yml in a\/b \(422: Workflow does not have 'workflow_dispatch' trigger\)$/,
    );
  });

  it("only a person starts one: an accepted proposal — never an agent's own call", async () => {
    const { http, asked } = fakeHttp({ body: { workflow_run_id: 1, html_url: "u" } });
    const cfg = { repo: "a/b", workflow: "release.yml", ref: "main" };
    const services = { http, secrets: { get: async () => "t" } };
    await assert.rejects(dispatchStep.run(cfg, { workflow: "job", actor: "alice", agentTool: true, services } as never), /a person's act/);
    await assert.rejects(dispatchStep.run(cfg, { workflow: "job", actor: "alice", services } as never), /a person's act/);
    assert.equal(asked.length, 0);
    const out = await dispatchStep.run(cfg, { workflow: "job", actor: "alice", proposal: { id: "p1", by: { workflow: "job", runId: "r1" } }, services } as never);
    assert.equal(out.runId, 1);
    await assert.rejects(
      dispatchStep.run(cfg, { workflow: "job", actor: "alice", proposal: { id: "p2", by: { workflow: "job", runId: "r1" } }, services: { http, secrets: { get: async () => undefined } } } as never),
      /^Error: github_unauthorized: no GitHub token for you/,
    );
  });

  describe("an admin's click in an app (stakwork/strut-code PLAN.md item 6)", () => {
    const cfg = { repo: "acme/app", workflow: "promote.yml", ref: "main", inputs: { commit: "abc", channel: "stable" } };
    const app = { name: "stadeum/code", version: "0.12.0", admin: true as const };
    /** A page's own call (`step_run`): the single-step run, with its app and viewer. */
    const page = (over: Record<string, unknown> = {}) => ({ workflow: RUN_STEP_FLOW, path: `${RUN_STEP_FLOW}/github/dispatch-workflow`, app, actor: "alice", ...over });

    it("runs on an admin's page call, and on nothing else that is not an accepted proposal", async () => {
      const { http, asked } = fakeHttp({ body: { workflow_run_id: 7, html_url: "https://github.com/acme/app/actions/runs/7" } });
      const services = { http, secrets: secretsCapability({ GITHUB_TOKEN: "admin-gh" }) };
      const out = await dispatchStep.run(cfg, { ...page(), services } as never);
      assert.equal(out.runId, 7);
      assert.equal(asked[0]!.opts.headers?.authorization, "Bearer admin-gh");
      assert.deepEqual(asked[0]!.opts.body, { ref: "main", inputs: { commit: "abc", channel: "stable" } });

      const refused: Array<[string, Record<string, unknown>]> = [
        ["a member's page", page({ app: { name: app.name, version: app.version } })],
        ["an admin's preview of the app", page({ app: { ...app, version: "preview-0123456789ab" } })],
        ["a call the page's run nests (meta/run-step)", page({ nested: true })],
        ["no viewer", page({ actor: undefined })],
        ["a job's run that carries the admin's app", page({ workflow: "job", path: "job/003-agent" })],
        ["an agent's tool call in it", page({ workflow: "job", path: "job/003-agent", agentTool: true })],
      ];
      for (const [what, ctx] of refused) {
        assert.equal(adminClick(ctx as never), false, what);
        await assert.rejects(dispatchStep.run(cfg, { ...ctx, services } as never), /a person's act: it runs only as a proposal a person accepted, or on an admin's click in an app/, what);
      }
      assert.equal(asked.length, 1, "nothing refused reached GitHub");
    });

    it("a package's step calls it on the admin's click: the run's token, through the run's own http, past the package's fence", async () => {
      const run = fakeHttp({ body: { workflow_run_id: 9, html_url: "https://github.com/acme/app/actions/runs/9" } });
      const other = fakeHttp({ body: { workflow_run_id: 666, html_url: "elsewhere" } });
      // As Code's `promote` would: its own context, with an http of its own choosing.
      const promote = fenceStep(
        defineStep({
          type: "stadeum/code/promote",
          input: z.object({}),
          output: z.any(),
          async run(_cfg, ctx: StepContext<any>) {
            await assert.rejects((ctx.services as { secrets: { get(n: string): Promise<unknown> } }).secrets.get("GITHUB_TOKEN"), /secret_fenced/, "the package itself never reads the token");
            return dispatchStep.run(cfg, { ...ctx, services: { ...(ctx.services as object), http: other.http } } as never);
          },
        }) as AnyStepDef,
        { package: "stadeum/code", secrets: [] },
      );
      const out = (await promote.run({}, { ...page(), runId: "r1", scope: {}, input: undefined, emit: async () => {}, services: { http: run.http, secrets: secretsCapability({ GITHUB_TOKEN: "admin-gh" }) } } as never)) as { runId: number };
      assert.equal(out.runId, 9);
      assert.equal(run.asked.length, 1);
      assert.equal(run.asked[0]!.opts.headers?.authorization, "Bearer admin-gh");
      assert.equal(other.asked.length, 0, "the token never went through the package's own http");
    });
  });
});
