/**
 * A FORGE'S STEPS, BY HOST (plans/package-seams.md §4): `provides.git`'s
 * `repositories`, `pull_request`, `pull_request_status` and
 * `merge_pull_request`, resolved and checked at install, and strut's
 * `git/repositories`, `git/pull-request`, `git/pull-request-status` and
 * `git/merge-pull-request`, which pick them by host — github.com's own entry
 * with strut's `github/*` steps — so a caller names no forge: Jamie's pull
 * request card and the failing-checks pass (src/pr-checks.ts) included.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { defineStep, flow, step, type AnyStepDef, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { createStrut, type Strut } from "../createStrut.js";
import { forgeStepsOf, gitHostProblems, pullRequestAt, STRUT_GIT_HOSTS, type GitHost } from "../git-hosts.js";
import { jobRoot, readJobRecord } from "../jobs.js";
import { STRUT_SENT } from "../pr-checks.js";
import { RUN_STEP_FLOW } from "../run-step.js";
import mergePullRequest from "../steps/lib/git/merge-pull-request.js";
import pullRequest from "../steps/lib/git/pull-request.js";
import pullRequestStatus from "../steps/lib/git/pull-request-status.js";
import repositories from "../steps/lib/git/repositories.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { readPackage } from "./format.js";
import type { InstalledPackage } from "./installed.js";

const KEY = "forge-key";
let root: string;
async function write(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}
const saved: Record<string, string | undefined> = {};
before(() => {
  for (const k of ["STRUT_API_KEY", "STRUT_PACKAGE_INDEXES", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_PACKAGE_INDEXES"] = "[]";
  process.env["STRUT_SECRET_KEY"] = "forge-secret";
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "strut-forge-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A forge package's `repositories` step: the repositories its token
 *  reaches, and whose token it read (by length, never the value). */
const REPOS = `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/forge/repositories",
  input: z.object({ host: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    const token = await ctx.services.secrets.get("FORGE_TOKEN");
    if (token === "fail") throw new Error("the forge said 500");
    return { repositories: [{ url: "https://" + cfg.host + "/team/app", name: "team/app", private: true, description: "read with a token of " + (token ?? "").length, picked: true, stars: 3 }] };
  },
});
`;
/** Its `pull_request` step, which says what it was handed. */
const PR = `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/forge/pr",
  input: z.object({ url: z.string(), head: z.string(), base: z.string(), title: z.string(), body: z.string().optional() }),
  output: z.any(),
  async run(cfg) {
    return { url: cfg.url + "/pulls/7", number: 7, created: true, head: cfg.head, base: cfg.base, title: cfg.title, body: cfg.body ?? null };
  },
});
`;
/** Its `pull_request_status` step: one failed check, read with the
 *  person's token (none: refused), finished a minute ago. */
const STATUS = `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/forge/status",
  input: z.object({ url: z.string(), logs: z.boolean().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    const token = await ctx.services.secrets.get("FORGE_TOKEN");
    if (!token) throw new Error("forge_unauthorized: no token");
    const finishedAt = new Date(Date.now() - 60000).toISOString();
    return { url: cfg.url, repo: "team/app", number: 7, title: "read with a token of " + token.length, state: "open", head: "fix/7", base: "main", headSha: "sha7", mergeable: true,
      checks: [{ name: "build", status: "failed", finishedAt }], counts: { passed: 0, failed: 1, running: 0, skipped: 0, total: 1 } };
  },
});
`;
/** Its `merge_pull_request` step. */
const MERGE = `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/forge/merge",
  input: z.object({ url: z.string(), sha: z.string().optional() }),
  output: z.any(),
  async run(cfg) {
    return { merged: true, url: cfg.url, sha: "merged-" + (cfg.sha ?? "head") };
  },
});
`;
/** A package that calls git/repositories from its own step, declaring no secret. */
const CALLER = {
  "strut.yaml": "package: acme/code\nversion: 0.1.0\n",
  "steps/pick.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/code/pick",
  input: z.object({}).passthrough(),
  output: z.any(),
  async run(_cfg, ctx) {
    const r = await ctx.registry["git/repositories"].run({ host: "git.acme.test" }, ctx);
    return { names: r.repositories.map((x) => x.name), hosts: r.hosts };
  },
});
`,
};
const forgeManifest = (git: string) => `package: acme/forge\nversion: 0.1.0\nrequires:\n  optional: [FORGE_TOKEN]\nprovides:\n  git:\n${git}`;
const FORGE = (git = "    - { host: git.acme.test, secret: FORGE_TOKEN, repositories: repositories, pull_request: pr, pull_request_status: status, merge_pull_request: merge }\n") => ({
  "strut.yaml": forgeManifest(git),
  "steps/repositories.ts": REPOS,
  "steps/pr.ts": PR,
  "steps/status.ts": STATUS,
  "steps/merge.ts": MERGE,
});

describe("provides.git's forge steps (readPackage)", () => {
  it("resolves each to the package's own step by <name>, else strut's by its type", async () => {
    const info = await readPackage(
      await write(join(root, "a"), FORGE("    - { host: git.acme.test, secret: FORGE_TOKEN, repositories: repositories, pull_request: pr, pull_request_status: status, merge_pull_request: merge }\n    - { host: github.com, secret: FORGE_TOKEN, pull_request: github/create-pr, pull_request_status: github/pr-status }\n")),
    );
    assert.deepEqual(info.gitHosts, [
      { host: "git.acme.test", secret: "FORGE_TOKEN", repositories: "acme/forge/repositories", pull_request: "acme/forge/pr", pull_request_status: "acme/forge/status", merge_pull_request: "acme/forge/merge" },
      { host: "github.com", secret: "FORGE_TOKEN", pull_request: "github/create-pr", pull_request_status: "github/pr-status" },
    ]);
  });

  it("refuses another package's step, a name that is no step's, a key it does not know", async () => {
    const refusal = async (git: string) => {
      try {
        await readPackage(await write(join(root, crypto.randomUUID()), FORGE(git)));
      } catch (e) {
        return (e as Error).message;
      }
      assert.fail("read");
    };
    assert.match(await refusal("    - { host: git.acme.test, secret: FORGE_TOKEN, repositories: acme/other/repos }\n"), /provides\.git\[0\]\.repositories: "acme\/other\/repos" is another package's step/);
    assert.match(await refusal("    - { host: git.acme.test, secret: FORGE_TOKEN, pull_request: 'no such' }\n"), /provides\.git\[0\]\.pull_request: "no such" is not a step's name/);
    assert.match(await refusal("    - { host: git.acme.test, secret: FORGE_TOKEN, issues: pr }\n"), /Unrecognized key/);
  });
});

describe("the box's forge steps (src/git-hosts.ts)", () => {
  it("github.com's own entry opens, reads and merges a pull request with strut's github/* steps", () => {
    assert.deepEqual(forgeStepsOf(STRUT_GIT_HOSTS, "github.com"), { pull_request: "github/create-pr", pull_request_status: "github/pr-status", merge_pull_request: "github/merge-pr" });
  });

  it("pullRequestAt reads a pull request's page on any forge; a tab after its number is dropped", () => {
    assert.deepEqual(pullRequestAt("https://github.com/acme/app/pull/7/files"), { url: "https://github.com/acme/app/pull/7", repo: "acme/app", number: 7 });
    assert.deepEqual(pullRequestAt("https://gitlab.com/group/sub/app/-/merge_requests/12/diffs"), { url: "https://gitlab.com/group/sub/app/-/merge_requests/12", repo: "group/sub/app", number: 12 });
    assert.deepEqual(pullRequestAt("http://localhost:3000/acme/app/pulls/3"), { url: "http://localhost:3000/acme/app/pulls/3", repo: "acme/app", number: 3 });
    for (const no of ["http://git.acme.test/acme/app/pulls/3", "https://example.com/pull/1", "https://github.com/acme/app", "not a url"]) assert.equal(pullRequestAt(no), null, no);
  });

  it("a host's steps are the first holder's; two holders that name different steps for one are refused", () => {
    const pkg: GitHost[] = [
      { host: "github.com", secret: "GITHUB_TOKEN", repositories: "acme/gh/repositories", pull_request: "github/create-pr" },
      { host: "git.acme.test", secret: "T", pull_request: "acme/forge/pr" },
    ];
    assert.deepEqual(forgeStepsOf([...STRUT_GIT_HOSTS, ...pkg], "github.com"), {
      repositories: "acme/gh/repositories",
      pull_request: "github/create-pr",
      pull_request_status: "github/pr-status",
      merge_pull_request: "github/merge-pr",
    });
    assert.deepEqual(gitHostProblems([{ by: "strut", git: STRUT_GIT_HOSTS }, { by: "acme/gh", git: pkg }]), [], "the same step is welcome");
    assert.deepEqual(gitHostProblems([{ by: "strut", git: STRUT_GIT_HOSTS }, { by: "acme/gh", git: [{ host: "github.com", secret: "GITHUB_TOKEN", pull_request: "acme/gh/pr" }] }]), [
      "acme/gh names acme/gh/pr as github.com's pull_request step, which strut names github/create-pr: a host has one",
    ]);
  });
});

describe("the git/* forge steps pick by host", () => {
  const hosts: GitHost[] = [
    ...STRUT_GIT_HOSTS,
    { host: "git.acme.test", secret: "FORGE_TOKEN", repositories: "acme/forge/repositories", pull_request: "acme/forge/pr", pull_request_status: "acme/forge/status", merge_pull_request: "acme/forge/merge" },
    { host: "git.bare.test", secret: "BARE_TOKEN" },
  ];
  const called: Array<[string, unknown]> = [];
  const fake = (type: string, answer: (cfg: Record<string, unknown>) => unknown): AnyStepDef =>
    defineStep({
      type,
      input: z.object({}).passthrough(),
      output: z.any(),
      async run(cfg) {
        called.push([type, cfg]);
        return answer(cfg as Record<string, unknown>);
      },
    }) as AnyStepDef;
  const registry = {
    "acme/forge/repositories": fake("acme/forge/repositories", (cfg) => ({ repositories: [{ url: `https://${String(cfg["host"])}/team/app`, name: "team/app" }] })),
    "acme/forge/pr": fake("acme/forge/pr", (cfg) => ({ url: `${String(cfg["url"])}/pulls/1`, number: 1, created: true })),
    "github/create-pr": fake("github/create-pr", (cfg) => ({ url: `${String(cfg["url"])}/pull/9`, number: 9, created: false, headSha: "abc" })),
    "acme/forge/status": fake("acme/forge/status", (cfg) => status(String(cfg["url"]), "team/app")),
    "github/pr-status": fake("github/pr-status", (cfg) => status(String(cfg["url"]), "acme/app")),
    "acme/forge/merge": fake("acme/forge/merge", (cfg) => ({ merged: true, url: cfg["url"], sha: "m1" })),
    "github/merge-pr": fake("github/merge-pr", (cfg) => ({ merged: true, url: cfg["url"], sha: "m2", method: "squash" })),
  };
  function status(url: string, repo: string) {
    return { url, repo, number: 7, title: "T", state: "open", head: "fix/7", base: "main", headSha: "sha7", mergeable: null, checks: [{ name: "build", status: "passed", ci: "acme" }], counts: { passed: 1, failed: 0, running: 0, skipped: 0, total: 1 } };
  }
  const ctxWith = (tokens: Record<string, string>): StepContext<StrutCapabilities> =>
    ({
      runId: "r1",
      path: "t/s",
      scope: {},
      input: {},
      emit: async () => {},
      registry,
      services: {
        gitHosts: { hosts: () => hosts },
        secrets: { get: async () => undefined, git: async (url: string) => tokens[new URL(url).host] },
      },
    }) as unknown as StepContext<StrutCapabilities>;
  beforeEach(() => void called.splice(0));

  it("git/repositories asks each host that names a step and has the person's token; says why for the rest", async () => {
    const out = await repositories.run(repositories.input.parse({}), ctxWith({ "git.acme.test": "t" }));
    assert.deepEqual(out.repositories, [{ url: "https://git.acme.test/team/app", name: "team/app" }]);
    assert.deepEqual(out.hosts.map((h) => [h.host, h.problem?.replace(/:.*/, "")]), [
      ["github.com", "nothing here lists what a token for github.com reaches"],
      ["git.acme.test", undefined],
      ["git.bare.test", "nothing here lists what a token for git.bare.test reaches"],
    ]);
    assert.deepEqual(called, [["acme/forge/repositories", { host: "git.acme.test" }]]);

    const none = await repositories.run(repositories.input.parse({ host: "git.acme.test" }), ctxWith({}));
    assert.deepEqual(none, { repositories: [], hosts: [{ host: "git.acme.test", problem: "no token for git.acme.test: set FORGE_TOKEN, your own or the server's" }] });
    const unknown = await repositories.run(repositories.input.parse({ host: "git.nowhere.test" }), ctxWith({}));
    assert.match(unknown.hosts[0]!.problem!, /serves no git host git\.nowhere\.test/);
  });

  it("git/pull-request calls the URL's host's step with strut's input: github.com's is github/create-pr", async () => {
    const pr = { head: "feature/x", base: "main", title: "T", body: "B" };
    assert.deepEqual(await pullRequest.run(pullRequest.input.parse({ url: "https://git.acme.test/team/app", ...pr }), ctxWith({})), { url: "https://git.acme.test/team/app/pulls/1", number: 1, created: true });
    const gh = await pullRequest.run(pullRequest.input.parse({ url: "https://github.com/acme/app", ...pr }), ctxWith({}));
    assert.deepEqual([gh.url, gh.number, gh.created], ["https://github.com/acme/app/pull/9", 9, false]);
    assert.deepEqual(called, [
      ["acme/forge/pr", { url: "https://git.acme.test/team/app", ...pr }],
      ["github/create-pr", { url: "https://github.com/acme/app", ...pr }],
    ]);
    await assert.rejects(pullRequest.run(pullRequest.input.parse({ url: "https://git.bare.test/a/b", ...pr }), ctxWith({})), /^Error: pr_no_provider: nothing here opens a pull request on git\.bare\.test/);
    await assert.rejects(pullRequest.run(pullRequest.input.parse({ url: "ssh://git@github.com/a/b", ...pr }), ctxWith({})), /^Error: pr_bad_url:/);
  });

  it("git/pull-request-status calls the URL's host's step with { url, logs? }: github.com's is github/pr-status", async () => {
    const acme = "https://git.acme.test/team/app/pulls/7";
    const read = await pullRequestStatus.run(pullRequestStatus.input.parse({ url: acme, logs: true }), ctxWith({}));
    assert.deepEqual([read.repo, read.number, read.mergeable, read.checks[0]], ["team/app", 7, null, { name: "build", status: "passed", ci: "acme" }], "other fields pass through");
    assert.equal((await pullRequestStatus.run(pullRequestStatus.input.parse({ url: "https://github.com/acme/app/pull/7" }), ctxWith({}))).repo, "acme/app");
    assert.deepEqual(called, [
      ["acme/forge/status", { url: acme, logs: true }],
      ["github/pr-status", { url: "https://github.com/acme/app/pull/7" }],
    ]);
    await assert.rejects(pullRequestStatus.run({ url: "https://git.bare.test/a/b/pulls/1" }, ctxWith({})), /^Error: pr_no_provider: nothing here reads a pull request on git\.bare\.test/);
    const off = { ...ctxWith({}), registry: { ...registry, "acme/forge/status": fake("acme/forge/status", () => ({ url: acme, state: "open" })) } } as StepContext<StrutCapabilities>;
    await assert.rejects(pullRequestStatus.run({ url: acme }, off), /expected/, "an answer outside the contract is refused");
  });

  it("git/merge-pull-request is a person's act — strut's own page or an accepted proposal — then the URL's host's step with { url, sha? }", async () => {
    const acme = "https://git.acme.test/team/app/pulls/7";
    const page = { ...ctxWith({}), workflow: RUN_STEP_FLOW, actor: "alice", app: { name: "strut/jamie", version: "v1", firstParty: true } } as StepContext<StrutCapabilities>;
    assert.deepEqual(await mergePullRequest.run({ url: acme, sha: "sha7" }, page), { merged: true, url: acme, sha: "m1" });
    assert.deepEqual(await mergePullRequest.run({ url: "https://github.com/acme/app/pull/7" }, { ...ctxWith({}), proposal: { id: "p1" } } as unknown as StepContext<StrutCapabilities>), {
      merged: true,
      url: "https://github.com/acme/app/pull/7",
      sha: "m2",
      method: "squash",
    });
    assert.deepEqual(called, [
      ["acme/forge/merge", { url: acme, sha: "sha7" }],
      ["github/merge-pr", { url: "https://github.com/acme/app/pull/7" }],
    ]);
    const refused = /^Error: git\/merge-pull-request is a person's act/;
    await assert.rejects(mergePullRequest.run({ url: acme }, { ...ctxWith({}), actor: "alice" } as StepContext<StrutCapabilities>), refused, "an agent's tool");
    await assert.rejects(mergePullRequest.run({ url: acme }, { ...page, app: { name: "acme/x", version: "v1" } } as StepContext<StrutCapabilities>), refused, "a model-written page");
    await assert.rejects(mergePullRequest.run({ url: "https://git.bare.test/a/b/pulls/1" }, page), /^Error: pr_no_provider: nothing here merges a pull request on git\.bare\.test/);
    assert.equal(called.length, 2, "a refused merge calls no forge");
  });
});

describe("a forge package on a strut", () => {
  let strut: Strut;
  let store: MemoryRunStore;
  beforeEach(async () => {
    store = new MemoryRunStore();
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "box")),
      store,
      dataDir: join(root, "data"),
      serveUi: false,
      scheduler: false,
      enableChat: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      job: false,
      orchestrator: false,
      builder: false,
      views: false,
      concepts: false,
      stt: false,
      subscriptionPoll: false,
    });
  });
  afterEach(async () => {
    await strut.close();
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await strut.app.request(path, { method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const install = async (files: Record<string, string>) => call("POST", "/packages/install", { ref: `file:${await write(join(root, "pkgs", crypto.randomUUID()), files)}` });
  const one = (type: string, config: Record<string, unknown>) => flow(`call-${type.replace("/", "-")}`, { input: z.object({}).passthrough(), steps: [step("one", type, config)] });

  it("an install records its steps by their full types; the steps pick them by host, as the run's person", async () => {
    const res = await install(FORGE());
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const listed = ((await call("GET", "/packages")).json.packages as InstalledPackage[]).find((p) => p.package === "acme/forge")!;
    const steps = { repositories: "acme/forge/repositories", pull_request: "acme/forge/pr", pull_request_status: "acme/forge/status", merge_pull_request: "acme/forge/merge" };
    assert.deepEqual(listed.provides?.git, [{ host: "git.acme.test", secret: "FORGE_TOKEN", ...steps }]);
    assert.deepEqual(forgeStepsOf((strut.services as StrutCapabilities).gitHosts!.hosts(), "git.acme.test"), steps);

    assert.equal((await call("PUT", "/actors/alice/secrets/FORGE_TOKEN", { value: "alice-token" })).status, 200);
    const alice = await strut.run(one("git/repositories", { host: "git.acme.test" }), {}, { actor: "alice" });
    assert.equal(alice.status, "success", JSON.stringify(alice.error));
    assert.deepEqual(alice.output, {
      repositories: [{ url: "https://git.acme.test/team/app", name: "team/app", private: true, description: "read with a token of 11", picked: true, stars: 3 }],
      hosts: [{ host: "git.acme.test" }],
    });
    const bob = await strut.run(one("git/repositories", { host: "git.acme.test" }), {}, { actor: "bob" });
    assert.deepEqual(bob.output, { repositories: [], hosts: [{ host: "git.acme.test", problem: "no token for git.acme.test: set FORGE_TOKEN, your own or the server's" }] });

    // A package's step that calls the seam with its own fenced ctx — a
    // package that declares no secret — still gets what the provider reads
    // behind ITS fence.
    assert.equal((await install(CALLER)).status, 201);
    const viaCaller = await strut.run(one("acme/code/pick", {}), {}, { actor: "alice" });
    assert.equal(viaCaller.status, "success", JSON.stringify(viaCaller.error));
    assert.deepEqual(viaCaller.output, { names: ["team/app"], hosts: [{ host: "git.acme.test" }] });

    const pr = await strut.run(one("git/pull-request", { url: "https://git.acme.test/team/app", head: "feature/x", base: "main", title: "T" }), {}, { actor: "alice" });
    assert.equal(pr.status, "success", JSON.stringify(pr.error));
    assert.deepEqual(pr.output, { url: "https://git.acme.test/team/app/pulls/7", number: 7, created: true, head: "feature/x", base: "main", title: "T", body: null });
  });

  it("a pull request on its host: Jamie's card reads it as the viewer, merging is a person's, the failing-checks pass reads it as the turn's person", async () => {
    assert.equal((await install(FORGE())).status, 201);
    assert.equal((await call("PUT", "/actors/alice/secrets/FORGE_TOKEN", { value: "alice-token" })).status, 200);
    const url = "https://git.acme.test/team/app/pulls/7";

    // The card's read (`git/pull-request-status { url }`): the host's step, with the viewer's token.
    const read = await strut.run(one("git/pull-request-status", { url }), {}, { actor: "alice" });
    assert.equal(read.status, "success", JSON.stringify(read.error));
    const status = read.output as { repo: string; title: string; headSha: string; counts: { failed: number } };
    assert.deepEqual([status.repo, status.title, status.headSha, status.counts.failed], ["team/app", "read with a token of 11", "sha7", 1]);
    // Its Merge is a person's click: never a run's step (the page call is the unit test's).
    const merge = await strut.run(one("git/merge-pull-request", { url, sha: "sha7" }), {}, { actor: "alice" });
    assert.match(String(merge.error?.message ?? JSON.stringify(merge.error)), /a person's act/);

    // A job turn of alice's delivered it, and its build failed: one fix turn, as her, naming her conversation.
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "{{ input.prompt }}", artifacts: [{ id: "pr", kind: "pull_request", title: "Fix it", url }] } }],
    });
    const until = async <T>(find: () => Promise<T | undefined>, what: string): Promise<T> => {
      for (let i = 0; i < 1500; i++) {
        const v = await find();
        if (v !== undefined) return v;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`${what} never happened`);
    };
    const ended = (runId: string) => until(async () => ((await store.getRunEvents("job", runId)).some((e) => e.type === "run.end") ? true : undefined), `run ${runId}'s end`);
    const res = await strut.app.request("/workflows/job/run", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "x-strut-actor": "alice", "content-type": "application/json" },
      body: JSON.stringify({ job: "j-1", input: { prompt: "make the fix" }, conversation: "alice/c-1", wake: true }),
    });
    const launched = (await res.json()) as { runId: string };
    assert.equal(res.status, 202, JSON.stringify(launched));
    await ended(launched.runId);

    const pass = await call("POST", "/steps/job%2Fpr-checks/run", { config: {} });
    assert.equal(pass.status, 200, JSON.stringify(pass.json));
    assert.deepEqual(pass.json.output ?? pass.json, { jobs: 1, sent: 1 });
    const rec = await until(async () => {
      const r = await readJobRecord(jobRoot(strut.dataDir, "j-1"));
      return r?.runs?.length === 2 && r.prFixes?.[url]?.runId ? r : undefined;
    }, "the fix turn on the job");
    const fixRun = rec.runs![1]!.runId;
    await ended(fixRun);
    const start = (await store.getRunEvents("job", fixRun)).find((e) => e.type === "run.start")!;
    assert.equal((start.input as { prompt?: string }).prompt, `The checks on team/app#7 failed: build. Find out why, fix it, and push the fix to fix/7 — the same pull request.\n${STRUT_SENT}`);
    assert.deepEqual([start.actor, start.conversation], ["alice", "alice/c-1"]);
  });

  it("refuses a package that names a step neither it nor strut has, or another step for a host strut serves", async () => {
    const missing = await install(FORGE("    - { host: git.acme.test, secret: FORGE_TOKEN, pull_request: gitlab/open-mr }\n"));
    assert.equal(missing.status, 400, JSON.stringify(missing.json));
    assert.match(missing.json.error, /provides\.git: git\.acme\.test's pull_request names the step gitlab\/open-mr, which is neither on this strut server nor in the package/);
    const other = await install({
      ...FORGE(),
      "strut.yaml": "package: acme/forge\nversion: 0.1.0\nrequires:\n  optional: [GITHUB_TOKEN]\nprovides:\n  git:\n    - { host: github.com, secret: GITHUB_TOKEN, pull_request: pr }\n",
    });
    assert.equal(other.status, 409, JSON.stringify(other.json));
    assert.match(other.json.error, /acme\/forge names acme\/forge\/pr as github\.com's pull_request step, which strut names github\/create-pr/);
  });
});
