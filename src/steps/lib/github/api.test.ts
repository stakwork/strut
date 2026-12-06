import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HttpCapability, HttpRequestOptions, HttpResponse } from "../../../capabilities.js";
import apiStep, { apiUrl, INLINE_CHARS, nextPage, readApi } from "./api.js";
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

describe("github/api", () => {
  it("a path is a URL on api.github.com, never another host", () => {
    assert.equal(apiUrl("/repos/a/b/actions/runs").toString(), "https://api.github.com/repos/a/b/actions/runs");
    assert.equal(apiUrl("repos/a/b").toString(), "https://api.github.com/repos/a/b");
    assert.equal(apiUrl("//evil.example/x").origin, "https://api.github.com", "a protocol-relative path stays on GitHub");
    assert.equal(apiUrl("https://api.github.com/repositories/1/actions/runs?page=2").toString(), "https://api.github.com/repositories/1/actions/runs?page=2");
    assert.equal(apiUrl("/repos/a/b/actions/runs?status=failure", { branch: "main", per_page: 5 }).search, "?status=failure&branch=main&per_page=5");
    assert.throws(() => apiUrl("https://evil.example/repos/a/b"), /is not on https:\/\/api\.github\.com/);
    assert.throws(() => apiUrl("http://api.github.com/repos/a/b"), /is not on/);
  });

  it("the next page from a Link header, as a path", () => {
    const link = '<https://api.github.com/repositories/1/actions/runs?page=2>; rel="next", <https://api.github.com/repositories/1/actions/runs?page=9>; rel="last"';
    assert.equal(nextPage(link), "/repositories/1/actions/runs?page=2");
    assert.equal(nextPage('<https://api.github.com/x?page=1>; rel="prev"'), undefined);
    assert.equal(nextPage(undefined), undefined);
  });

  it("a GET with the token; a short body comes back as it is", async () => {
    const { http, asked } = fakeHttp({ body: { total_count: 1, workflow_runs: [{ id: 7, conclusion: "success" }] }, headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } });
    const out = await readApi(http, { path: "/repos/a/b/actions/runs", query: { per_page: 1 }, token: "t0k" });
    assert.deepEqual(out, { status: 200, body: { total_count: 1, workflow_runs: [{ id: 7, conclusion: "success" }] }, next: "/x?page=2" });
    assert.equal(asked[0]!.url, "https://api.github.com/repos/a/b/actions/runs?per_page=1");
    assert.equal(asked[0]!.opts.method, "GET");
    assert.equal(asked[0]!.opts.headers?.authorization, "Bearer t0k");
    assert.equal(asked[0]!.opts.body, undefined);
  });

  it("no token: what anyone may read, with no authorization header", async () => {
    const { http, asked } = fakeHttp({ body: { id: 1 } });
    await readApi(http, { path: "/repos/a/b" });
    assert.equal(asked[0]!.opts.headers?.authorization, undefined);
  });

  it("a long body goes to a file; the path and size come back", async () => {
    const runs = Array.from({ length: 400 }, (_, i) => ({ id: i, html_url: `https://github.com/a/b/actions/runs/${i}` }));
    const { http } = fakeHttp({ body: { workflow_runs: runs } });
    const written: Record<string, string> = {};
    const out = await readApi(http, { path: "/repos/a/b/actions/runs", write: async (rel, text) => ((written[rel] = text), `/data/runs/1/${rel}`) });
    const [rel] = Object.keys(written);
    assert.match(rel!, /^github-api\/repos-a-b-actions-runs-[0-9a-f]{8}\.json$/);
    assert.ok(written[rel!]!.length > INLINE_CHARS);
    assert.deepEqual(JSON.parse(written[rel!]!), { workflow_runs: runs });
    assert.deepEqual(out, { status: 200, path: `/data/runs/1/${rel}`, bytes: Buffer.byteLength(written[rel!]!) });
  });

  it("a refusal in pr-status's words", async () => {
    await assert.rejects(readApi(fakeHttp({ status: 404, ok: false, body: { message: "Not Found" } }).http, { path: "/repos/a/private" }), /^Error: github_not_found: GitHub would not let this token read \/repos\/a\/private \(HTTP 404: Not Found\)/);
    await assert.rejects(readApi(fakeHttp({ status: 401, ok: false, body: { message: "Bad credentials" } }).http, { path: "/user" }), /^Error: github_unauthorized/);
    await assert.rejects(readApi(fakeHttp({ status: 403, ok: false, body: { message: "API rate limit exceeded" } }).http, { path: "/user" }), /^Error: github_rate_limited/);
  });

  it("the step reads the run's own token and writes a long body to the run's files", async () => {
    const { http, asked } = fakeHttp({ body: "x".repeat(INLINE_CHARS + 1) });
    const ctx = {
      runId: "r1",
      services: {
        http,
        secrets: { get: async (n: string) => (n === "GITHUB_TOKEN" ? "mine" : undefined) },
        artifacts: { write: async (runId: string, rel: string) => `/data/${runId}/${rel}` },
      },
    };
    const out = await apiStep.run({ path: "/repos/a/b/actions/jobs/9/logs" }, ctx as never);
    assert.equal(asked[0]!.opts.headers?.authorization, "Bearer mine");
    assert.match(out.path!, /^\/data\/r1\/github-api\/repos-a-b-actions-jobs-9-logs-[0-9a-f]{8}\.txt$/);
  });
});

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
