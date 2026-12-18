import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { defineStep, flow, step, type SampleScope, type StepContext } from "./core.js";
import { runWorkflow } from "./runner.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import type { AuthoringCapability } from "./authoring.js";
import type { JobsCapability } from "./jobs.js";
import { hidden, leaksIn, marksOf } from "./sample.js";
import jobList from "./steps/lib/job/list.js";
import jobGet from "./steps/lib/job/get.js";
import jobRecent from "./steps/lib/job/recent.js";
import listWorkflows from "./steps/lib/meta/list-workflows.js";
import getWorkflow from "./steps/lib/meta/get-workflow.js";
import checkout from "./steps/lib/git/checkout.js";
import push from "./steps/lib/git/push.js";
import pullRequest from "./steps/lib/git/pull-request.js";

// The clean room (plans/job-evals.md item 1), through a whole strut: a job
// runs before the cut, the original job and a later one after it, another
// replay leaves a job and a workflow, and the repository gets the original's
// branch and a later commit. A replay of the original request then sees the
// first job and its own work alone, checks out the repository as it was at
// the cut, and its push and pull request are held.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
function sh(args: string[], cwd: string, date?: string): string {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("hidden", () => {
  const scope: SampleScope = { test: "t1", sample: "trial-b1-s1", side: "change", person: "test:p1", cut: "2026-12-01T12:00:00.000Z" };
  it("hides what was made at or after the cut, and another replay's work whenever it was made", () => {
    assert.equal(hidden(scope, { createdAt: "2026-12-01T11:59:59.999Z" }), false);
    assert.equal(hidden(scope, { createdAt: "2026-12-01T12:00:00.000Z" }), true);
    assert.equal(hidden(scope, { createdAt: "2026-12-02T00:00:00.000Z" }), true);
    assert.equal(hidden(scope, { createdAt: "2026-12-02T00:00:00.000Z", trialSample: "trial-b1-s1" }), false);
    assert.equal(hidden(scope, { createdAt: "2026-11-01T00:00:00.000Z", trialSample: "trial-b2-s9" }), true);
    assert.equal(hidden(scope, {}), false);
  });
});

describe("the leak check", () => {
  const marks = marksOf({ job: "job-original-1234", branches: ["feature/original-work"], pullRequests: ["https://github.com/acme/app/pull/42"], links: ["https://example.com/deliverable"] });
  it("names what a replay's events mention of the original, never its request", () => {
    assert.ok(marks.includes("acme/app#42"));
    const events = [
      { type: "run.start", input: { message: "job-original-1234" } },
      { type: "step.start", config: { cmd: "git fetch origin feature/original-work" } },
      { type: "step.end", output: { text: "see acme/app#42" } },
    ];
    assert.deepEqual(leaksIn(events, marks).sort(), ["acme/app#42", "feature/original-work"]);
    assert.deepEqual(leaksIn([{ type: "step.end", output: "nothing here" }], marks), []);
  });
});

describe("a replay in a clean room (bindSample)", () => {
  let dir: string;
  let origin: string;
  let c1: string;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let cut: string;
  const scope = (): SampleScope => ({ test: "t1", sample: "trial-b1-s1", side: "change", person: "test:p1", cut, source: { job: "j-original" } });

  const launchJob = async (job: string, actor: string) => {
    const res = await strut.app.request("/workflows/job/run", {
      method: "POST",
      headers: { "content-type": "application/json", "x-strut-actor": actor },
      body: JSON.stringify({ job, input: {} }),
    });
    assert.equal(res.status, 202, await res.text());
    const jobs = (strut.services as { jobs: JobsCapability }).jobs;
    for (let i = 0; i < 400; i++) {
      const v = await jobs.get!(job);
      if (v && v.runs.length && !v.busy && v.runs.every((r) => r.status !== "running")) return;
      await sleep(10);
    }
    throw new Error(`job ${job} never finished`);
  };
  const publish = (name: string, actor: string) =>
    (strut.services as { authoring: AuthoringCapability }).authoring.publishWorkflow(name, `name: ${name}\nsteps:\n  - id: a\n    type: pack\n    config: { x: 1 }\n`, `${name} does a thing`, undefined, undefined, actor);

  before(async () => {
    dir = join(tmpdir(), `strut-sample-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const done = defineStep({ type: "test/done", input: z.object({}), output: z.any(), run: async () => ({ done: true }) });
    const workspace = new WorkspaceManager(join(dir, "ws"));
    strut = await createStrut({
      workspace,
      store: new MemoryRunStore(),
      dataDir: dir,
      resolveActor: (c) => c.req.header("x-strut-actor") ?? undefined,
      registry: await createRegistry([done]),
      job: false,
      orchestrator: false,
      builder: false,
    });
    await workspace.createWorkflow("job", `name: job\nsteps:\n  - id: work\n    type: test/done\n    config: {}\n`);

    // The repository: one commit before the cut.
    origin = join(dir, "origin");
    await mkdir(origin, { recursive: true });
    sh(["init", "-q", "-b", "main"], origin);
    await writeFile(join(origin, "README.md"), "# before\n");
    sh(["add", "-A"], origin);
    sh(["commit", "-q", "-m", "before the request"], origin, "2020-01-01T00:00:00Z");
    c1 = sh(["rev-parse", "HEAD"], origin);

    // Before the cut: a job and a workflow anyone may see.
    await launchJob("j-earlier", "alice");
    await publish("wf-earlier", "alice");
    await sleep(20);
    cut = new Date().toISOString();
    await sleep(20);

    // At and after it: the original, a later job, another replay's job and
    // workflow, a later workflow, and this replay's own job and workflow.
    await launchJob("j-original", "alice");
    await launchJob("j-later", "bob");
    await launchJob("trial-b2-s9", "test:p9");
    await publish("wf-later", "bob");
    await publish("wf-other-replay", "test:p9");
    await launchJob("trial-b1-s1-own", "test:p1");
    await publish("wf-mine", "test:p1");

    // The original's branch, and a later commit on main.
    const later = new Date(Date.now() + 3600_000).toISOString();
    sh(["switch", "-q", "-c", "feature/original-work"], origin);
    await writeFile(join(origin, "README.md"), "# the original's change\n");
    sh(["commit", "-q", "-am", "the original's change"], origin, later);
    sh(["switch", "-q", "main"], origin);
    await writeFile(join(origin, "LATER.md"), "made after the request\n");
    sh(["add", "-A"], origin);
    sh(["commit", "-q", "-m", "after the request"], origin, later);
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("sees neither the original nor a later job, nor another replay's work, nor the original's branch; its push and pull request are held", async () => {
    const seen: Record<string, unknown> = {};
    const probe = defineStep({
      type: "test/probe",
      input: z.object({ repo: z.string() }),
      output: z.any(),
      async run(cfg, ctx: StepContext) {
        const c = ctx as never;
        seen.list = ((await jobList.run({}, c)) as { jobs: Array<{ job: string }> }).jobs.map((j) => j.job).sort();
        seen.recent = JSON.stringify(await jobRecent.run({}, c));
        seen.getOriginal = await jobGet.run({ job: "j-original", threads: false, concepts: false }, c).then(() => "found", (e: Error) => e.message);
        seen.getLater = await jobGet.run({ job: "j-later", threads: false, concepts: false }, c).then(() => "found", (e: Error) => e.message);
        seen.getOtherReplay = await jobGet.run({ job: "trial-b2-s9", threads: false, concepts: false }, c).then(() => "found", (e: Error) => e.message);
        const wfs = (await listWorkflows.run({ limit: 500 }, c)) as { workflows: Array<{ name: string }> };
        seen.workflows = wfs.workflows.map((w) => w.name).filter((n) => n.startsWith("wf-")).sort();
        seen.getOtherWorkflow = JSON.stringify(await getWorkflow.run({ name: "wf-other-replay" }, c).catch((e: Error) => e.message));

        const co = (await checkout.run({ repo: cfg.repo, timeoutMs: 60_000 }, c)) as { path: string; sha: string };
        seen.sha = co.sha;
        seen.branches = sh(["branch", "-a", "--format=%(refname)"], co.path);
        seen.laterFile = existsSync(join(co.path, "LATER.md"));
        seen.originalRef = await checkout.run({ repo: cfg.repo, ref: "feature/original-work", timeoutMs: 60_000 }, c).then(() => "found", (e: Error) => e.message);

        await writeFile(join(co.path, "README.md"), "# the replay's change\n");
        sh(["add", "-A"], co.path);
        seen.push = await push.run({ path: co.path, branch: "replay/change", message: "the replay's change", timeoutMs: 60_000 }, c);
        seen.pr = await pullRequest.run({ url: cfg.repo, head: "replay/change", base: "main", title: "The replay's change" }, c);
        return { ok: true };
      },
    });
    const registry = await createRegistry([probe]);
    const res = await runWorkflow(flow("replay", { input: z.object({ repo: z.string() }), steps: [step("probe", "test/probe", { repo: "{{ input.repo }}" })] }), { repo: `file://${origin}` }, registry, {
      services: strut.services,
      actor: "test:p1",
      trial: { case: "case-1", claims: [], sample: scope() },
    });
    assert.equal(res.status, "success", JSON.stringify(res.error));

    // Jobs: the earlier one and its own, nothing else; a get of the rest is "not found".
    assert.deepEqual(seen.list, ["j-earlier", "trial-b1-s1-own"]);
    assert.ok(!String(seen.recent).includes("j-original") && !String(seen.recent).includes("j-later"), String(seen.recent));
    assert.match(String(seen.getOriginal), /No job "j-original"/);
    assert.match(String(seen.getLater), /No job "j-later"/);
    assert.match(String(seen.getOtherReplay), /No job "trial-b2-s9"/);
    // Workflows: the earlier one and its own.
    assert.deepEqual(seen.workflows, ["wf-earlier", "wf-mine"]);
    assert.match(String(seen.getOtherWorkflow), /not found/);

    // Git: main as it was at the cut, and no other branch.
    assert.equal(seen.sha, c1);
    assert.equal(seen.laterFile, false);
    assert.ok(!String(seen.branches).includes("original-work"), String(seen.branches));
    assert.match(String(seen.originalRef), /not found/);

    // The push and the pull request are held, recorded, and never reach the repository.
    const pushed = seen.push as { held?: boolean; record?: string };
    assert.equal(pushed.held, true);
    const record = JSON.parse(await readFile(pushed.record!, "utf8")) as { branch: string; diff: string };
    assert.equal(record.branch, "replay/change");
    assert.match(record.diff, /the replay's change/);
    assert.equal(sh(["branch", "--list", "replay/change"], origin), "");
    const pr = seen.pr as { held?: boolean; record?: string };
    assert.equal(pr.held, true);
    assert.ok(pr.record && existsSync(pr.record));
  });

  it("holds a new version of a workflow or step it did not make, and records it; its own publishes as normal", async () => {
    const seen: Record<string, unknown> = {};
    const probe = defineStep({
      type: "test/publish",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const authoring = (ctx.services as { authoring: AuthoringCapability }).authoring;
        const yaml = (n: string) => `name: ${n}\nsteps:\n  - id: b\n    type: pack\n    config: { y: 2 }\n`;
        seen.earlier = await authoring.publishWorkflow("wf-earlier", yaml("wf-earlier"), undefined, undefined, undefined, "test:p1");
        seen.mine = await authoring.publishWorkflow("wf-mine", yaml("wf-mine"), undefined, undefined, undefined, "test:p1");
        seen.fresh = await authoring.publishWorkflow("wf-fresh", yaml("wf-fresh"), undefined, undefined, undefined, "test:p1");
        seen.step = await authoring.editStep("someone/else", "export default {}");
        return { ok: true };
      },
    });
    const before = await (strut.services as { authoring: AuthoringCapability }).authoring.getWorkflow("wf-earlier");
    const res = await runWorkflow(flow("publishes", { input: z.object({}), steps: [step("probe", "test/publish", {})] }), {}, await createRegistry([probe]), {
      services: strut.services,
      actor: "test:p1",
      job: "trial-b1-s1-own",
      trial: { case: "case-1", claims: [], sample: scope() },
    });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const authoring = (strut.services as { authoring: AuthoringCapability }).authoring;

    // Over what was there before: answered as done, held, and recorded in the job's held/.
    const held = seen.earlier as { ok?: boolean; held?: boolean; record?: string };
    assert.equal(held.ok, true);
    assert.equal(held.held, true);
    assert.deepEqual(await authoring.getWorkflow("wf-earlier"), before);
    assert.ok(held.record!.includes(join("trial-b1-s1-own", "held")), held.record);
    const record = JSON.parse(await readFile(held.record!, "utf8")) as { kind: string; what: string; name: string; yaml: string };
    assert.deepEqual([record.kind, record.what, record.name], ["publish", "workflow", "wf-earlier"]);
    assert.match(record.yaml, /y: 2/);
    const stepHeld = seen.step as { held?: boolean; record?: string };
    assert.equal(stepHeld.held, true);

    // Its own, and a new one: published.
    assert.equal((seen.mine as { held?: boolean }).held, undefined);
    assert.match(JSON.stringify(await authoring.getWorkflow("wf-mine")), /y: 2/);
    assert.equal((seen.fresh as { created?: boolean }).created, true);
  });

  it("a run outside a replay still sees everything", async () => {
    const seen: string[] = [];
    const probe = defineStep({
      type: "test/probe-all",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        seen.push(...((await jobList.run({}, ctx as never)) as { jobs: Array<{ job: string }> }).jobs.map((j) => j.job));
        return {};
      },
    });
    const res = await runWorkflow(flow("all", { input: z.object({}), steps: [step("probe", "test/probe-all", {})] }), {}, await createRegistry([probe]), { services: strut.services, actor: "alice" });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    for (const j of ["j-earlier", "j-original", "j-later", "trial-b2-s9", "trial-b1-s1-own"]) assert.ok(seen.includes(j), j);
  });
});
