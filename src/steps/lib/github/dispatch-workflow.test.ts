import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HttpCapability, HttpRequestOptions, HttpResponse } from "../../../capabilities.js";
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
});
