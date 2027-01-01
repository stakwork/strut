/**
 * Kept trials (src/trials.ts `TrialRecord`, plans/datasets-and-training.md
 * items 2, 4 and 5): a task set's cases on two arms, each a branch, `n`
 * samples of every case on each; each sample's end heard and kept; a sample
 * lost to its provider left out of every count; the compare of each arm
 * with the first; a restart that runs again what it cut short; the job that
 * started one told once when it ends; one stopped part way; and, asked to,
 * every model call of its samples kept and a dataset built from the ones
 * that passed.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { defineStep, type StepContext, type StepRegistry } from "../core.js";
import { recording } from "../model-calls.js";
import { coreRegistry } from "../steps/registry.js";
import { runWorkflow } from "../runner.js";
import { MemoryRunStore, generateRunId } from "../store.js";
import { buildClaimsAuthoring, type ClaimsAuthoring } from "../claims-authoring.js";
import { createVerifier } from "../verify.js";
import { createBranches } from "../branches.js";
import { createTrials, lostOf, trialView, type TrialRecord, type TrialsCapability, type TrialsDeps } from "../trials.js";
import type { ClaimSet } from "../claims-schemas.js";
import type { GraphBackend } from "./backend.js";
import { findNodes } from "./find.js";
import { createFollowUps } from "../follow-ups.js";
import { jobRoot, jobsCapability, setJobBudget, trialJobId } from "../jobs.js";
import { RunController } from "../run-control.js";
import trialStep from "../steps/lib/knowledge/trial.js";
import trialsStep from "../steps/lib/knowledge/trials.js";
import { withEval } from "./scope.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { seedConceptSchema, testBackends } from "./test-util.js";

/** What a mood says sample by sample: `flaky` crashes on 11 of 20 and is good on the rest, `steady` is good on 12. */
const MOODS: Record<string, (n: number) => string> = { flaky: (n) => (n < 9 ? "good" : "crash"), steady: (n) => (n < 12 ? "good" : "bad") };
const said = new Map<string, number>();

/** The work: says its mood, fails as a provider that did not answer would,
 *  or crashes on an error of its own. In a run that keeps its model calls (`ctx.calls`) it asks a model
 *  first, which answers the mood and a key it should not have. */
const sayStep = defineStep({
  type: "test/say",
  input: z.object({ mood: z.string(), prompt: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.prompt.includes("outage")) throw new Error("agent failed after 3 step(s) on anthropic/claude-haiku-5-5: Overloaded (HTTP 529: overloaded_error)");
    const n = said.get(cfg.mood) ?? 0;
    said.set(cfg.mood, n + 1);
    const mood = MOODS[cfg.mood]?.(n) ?? cfg.mood;
    if (mood === "crash" || cfg.prompt.includes("crash")) throw new Error(`no tool for "${cfg.prompt}"`);
    if (ctx?.calls) {
      const mock = new MockLanguageModelV4({
        doGenerate: async () =>
          ({
            content: [{ type: "text", text: `${cfg.mood}, with s3cr3t-value-123` }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
          }) as any,
      });
      await generateText({ model: await recording(mock, { calls: ctx.calls, run: ctx.runId, step: ctx.path, model: "test/mock" }), system: "Say how you feel.", prompt: cfg.prompt });
    }
    return { text: mood };
  },
});
/** The runs that wait here until the test lets them go (`gates.shift()!()`): work under way. */
const gates: Array<() => void> = [];
const holdStep = defineStep({
  type: "test/hold",
  input: z.object({}),
  output: z.any(),
  async run() {
    await new Promise<void>((go) => gates.push(go));
    return {};
  },
});
/** The check: the reply is good. */
const goodCheck = defineStep({
  type: "test/good",
  input: z.object({ text: z.any() }),
  output: z.any(),
  async run(cfg) {
    return { supports: cfg.text === "good", content: `it said ${String(cfg.text)}` };
  },
});
/** A check whose claim is not about this work: it answers without `supports`. */
const asideCheck = defineStep({
  type: "test/aside",
  input: z.object({}),
  output: z.any(),
  async run() {
    return { content: "the rule is about plans, and this wrote none" };
  },
});
/** A check that cannot run. */
const brokenCheck = defineStep({
  type: "test/broken",
  input: z.object({ lacks: z.string() }),
  output: z.any(),
  async run(cfg) {
    throw new Error(`the grader has no ${cfg.lacks}`);
  },
});

const SOLVE = `name: solve
params:
  mood: bad
input:
  prompt: { type: string }
steps:
  - id: say
    type: test/say
    config: { mood: "{{ params.mood }}", prompt: "{{ input.prompt }}" }
`;

/** `solve`, held before it says anything. */
const SLOW = SOLVE.replace("name: solve", "name: slow").replace("steps:\n", "steps:\n  - id: hold\n    type: test/hold\n");

const SETS: ClaimSet[] = [
  {
    path: "claims/one.yaml",
    workflow: "solve",
    sealed: true,
    cases: [{ input: { prompt: "Say how you feel" } }],
    claims: [{ text: "One: the reply is good", checks: [{ type: "test/good", config: { text: "{{ input.output.text }}" } }] }],
  },
  {
    path: "claims/two.yaml",
    workflow: "solve",
    cases: [{ input: { prompt: "Say it through an outage" } }],
    claims: [{ text: "Two: the reply is good", checks: [{ type: "test/good", config: { text: "{{ input.output.text }}" } }] }],
  },
];

const settled = async (trials: TrialsCapability, id: string) => {
  for (let i = 0; i < 300; i++) {
    const v = await trials.record(id, { includeSealed: true });
    if (v && v.status !== "running") return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the trial ${id} never ended`);
};

describe("lostOf: a run that says nothing of the work", () => {
  it("is a provider that did not answer, a broken connection, a cancel, the budget or a drain; a failure of the work's own counts", () => {
    assert.equal(lostOf({ status: "success" }), undefined);
    assert.equal(lostOf({ status: "error", error: { message: "agent failed after 1 step(s): Overloaded (HTTP 529: …)" } })?.state, "lost");
    assert.equal(lostOf({ status: "error", error: { message: "x (HTTP 503: upstream)" } })?.state, "lost");
    assert.equal(lostOf({ status: "error", error: { message: "TypeError: fetch failed" } })?.state, "lost");
    assert.equal(lostOf({ status: "error", error: { message: "agent failed after 0 step(s) on anthropic/m: Failed after 3 attempts. Last error: AI_APICallError: Cannot connect to API: getaddrinfo ENOTFOUND api.example.com" } })?.state, "lost", "a network that is down");
    assert.equal(lostOf({ status: "cancelled" })?.state, "lost");
    assert.equal(lostOf({ status: "error", error: { message: "job_budget_spent: …", budget: "job" } })?.state, "unrun");
    assert.equal(lostOf({ status: "error", error: { message: "draining: an update" } })?.state, "queued", "a drain holds it for the restart");
    assert.equal(lostOf({ status: "error", error: { message: "agent failed after 2 step(s): bad request (HTTP 400: tools.0)" } }), undefined, "a 400 is the work's");
    assert.equal(lostOf({ status: "error", error: { message: "the agent stopped at its 60 steps" } }), undefined);
  });
});

describe("trialView: a kept trial read", () => {
  it("tallies each arm over the samples judged, compares each arm with the first, and leaves lost ones out", () => {
    const s = (arm: number, c: string, state: TrialRecord["samples"][number]["state"], verdicts?: Record<string, boolean>, cost = 0.1) => ({ arm, case: c, state, ...(verdicts ? { verdicts } : {}), ms: 1000, cost });
    const rec: TrialRecord = {
      id: "t1",
      at: "2026-12-29T00:00:00.000Z",
      n: 10,
      arms: ["main", "b"],
      cases: { c1: { request: "one", workflow: "solve" } },
      samples: [
        ...Array.from({ length: 10 }, () => s(0, "c1", "done", { k: false })),
        ...Array.from({ length: 9 }, () => s(1, "c1", "done", { k: true })),
        s(1, "c1", "lost"),
      ],
      status: "done",
    };
    const v = trialView(rec, { texts: new Map([["k", { text: "It is good" }]]) });
    assert.deepEqual([v.arms[0]!.passed, v.arms[0]!.judged, v.arms[1]!.passed, v.arms[1]!.judged, v.arms[1]!.lost], [0, 10, 9, 9, 1]);
    assert.equal(v.arms[1]!.compare!.outcome, "better");
    assert.ok(v.arms[1]!.compare!.p! < 0.001);
    assert.equal(v.arms[0]!.compare, undefined);
    assert.equal(v.arms[1]!.cost, 1);
    assert.equal(v.arms[0]!.ms, 10_000);
    assert.deepEqual(v.claims.map((c) => [c.text, c.arms.map((a) => `${a.passed}/${a.judged}`)]), [["It is good", ["0/10", "9/9"]]]);
    assert.deepEqual(v.left.map((l) => [l.arm, l.state]), [["b", "lost"]]);
  });
});

for (const tb of testBackends()) describe(`kept trials of a task set, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let ws: GraphWorkspaceStore;
  let store: MemoryRunStore;
  let claims: ClaimsAuthoring;
  let branches: ReturnType<typeof createBranches>;
  let registry: StepRegistry;
  const budgets = new Map<string, number>();

  before(async () => {
    backend = await tb.open();
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    await seedConceptSchema(backend);
    backend.schemas.invalidate();
  });
  after(async () => {
    await tb.close(backend);
  });
  beforeEach(async () => {
    await tb.clear(backend);
    dir = await mkdtemp(join(tmpdir(), "strut-trial-runs-"));
    ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") });
    store = new MemoryRunStore();
    registry = { ...coreRegistry(), [sayStep.type]: sayStep, [holdStep.type]: holdStep, [goodCheck.type]: goodCheck, [brokenCheck.type]: brokenCheck, [asideCheck.type]: asideCheck } as StepRegistry;
    branches = createBranches({ dataDir: dir, graph: backend });
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, branches, getRegistry: async () => registry });
    await ws.publishWorkflow("solve", "v1", SOLVE, "solve", undefined, "person", { source: "api" });
    await ws.publishWorkflow("slow", "v1", SLOW, "slow", undefined, "person", { source: "api" });
    budgets.clear();
    said.clear();
    gates.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A trials capability over this graph and store: a run on a branch takes its params, as createStrut's does. */
  const trialsOf = (verifies = (v: TrialsDeps["verifier"]) => v, more: Partial<TrialsDeps> = {}): TrialsCapability => {
    const services = { dataDir: dir, graph: backend };
    const verifier = verifies(createVerifier({ graph: backend, store, workspace: ws, branches, services: () => services, getRegistry: async () => registry }));
    const run: TrialsDeps["run"] = async (name, input, opts) => {
      const flow = await ws.getWorkflow(name);
      const on = opts.branch ? (await branches.get(opts.branch))?.params : undefined;
      const controller = new RunController(generateRunId(), name);
      opts.signal?.addEventListener("abort", () => controller.cancel());
      return runWorkflow(flow, input, registry, {
        runId: controller.runId,
        controller,
        store,
        workspace: ws,
        services: { dataDir: dir, graph: backend, branches },
        workflowHash: (await ws.getWorkflowHash(name)) ?? undefined,
        ...(opts.branch ? { branch: opts.branch } : {}),
        ...(on ? { paramOverrides: on } : {}),
        trial: opts.trial,
      });
    };
    return createTrials({
      dataDir: dir,
      graph: backend,
      claims,
      verifier,
      store,
      branches,
      hasWorkflow: async (name) => !!(await ws.getWorkflow(name).catch(() => null)),
      setBudget: async (job, usd) => void budgets.set(job, usd),
      secretValues: async () => ["s3cr3t-value-123"],
      budget: async (job) => (budgets.has(job) ? { usd: budgets.get(job)!, spentUsd: 0, leftUsd: budgets.get(job)! } : undefined),
      run,
      fresh: async () => ({ run, services, close: async () => {} }),
      // A case's person says once what they know.
      person: async ({ knows, thread }) => (thread.includes(knows) ? null : knows),
      ...more,
    });
  };

  it("runs a task set's cases on every arm, keeps one record of how each sample ended, and leaves out the samples its provider lost", async () => {
    const trials = trialsOf();
    assert.deepEqual(await trials.claimSets(SETS, "acme/tasks"), []);
    await branches.create({ name: "better", params: { solve: { mood: "good" } } });
    assert.deepEqual(await trials.taskSets(), [{ package: "acme/tasks", claims: 2, cases: 2, workflows: ["solve"] }]);

    const started = await trials.trial({ package: "acme/tasks", branches: ["main", "better"], n: 2, by: "ann", budgetUsd: 5 });
    assert.ok("ok" in started, JSON.stringify(started));
    const id = started.batch.id;
    assert.equal(started.batch.total, 8, "2 cases × 2 arms × 2 samples");
    assert.deepEqual([...budgets], [[`experiment-${id}`, 5]], "a budget of its own, on a job made for it");

    const v = await settled(trials, id);
    assert.deepEqual(
      v.arms.map((a) => [a.branch, a.samples, a.done, a.lost, a.passed, a.judged]),
      [
        ["main", 4, 2, 2, 0, 2],
        ["better", 4, 2, 2, 2, 2],
      ],
    );
    assert.equal(v.arms[1]!.compare!.outcome, "same", "2 of 2 against 0 of 2 is not yet a difference");
    assert.ok(Math.abs(v.arms[1]!.compare!.p! - 1 / 3) < 1e-9);
    assert.deepEqual(v.budget, { usd: 5, spentUsd: 0, leftUsd: 5, job: `experiment-${id}` });
    assert.equal(v.left.length, 4);
    assert.ok(v.left.every((l) => l.state === "lost" && /provider did not answer/.test(l.why ?? "")), JSON.stringify(v.left));
    // Only the claim its samples were judged on: the lost case's never was.
    assert.deepEqual(v.claims.map((c) => [c.text, c.sealed, c.arms.map((a) => `${a.passed}/${a.judged}`)]), [["One: the reply is good", true, ["0/2", "2/2"]]]);
    assert.equal((await trials.record(id))!.claims[0]!.text, undefined, "a sealed claim's sentence only for a caller who may read it");
    // A lost sample left no verdict anywhere.
    const two = (await claims.reader.workflowClaimsBySpeaker({ speaker: "acme/tasks", includeSealed: true })).find((r) => r.claim.claim_text.startsWith("Two"))!;
    assert.deepEqual(await claims.reader.evidenceFor(two.claim.id, undefined, { includeSealed: true }), []);
    assert.deepEqual((await trials.records()).map((r) => [r.id, r.package, r.arms, r.samples, r.done, r.lost, r.left]), [[id, "acme/tasks", ["main", "better"], 8, 4, 4, 0]]);
  });

  it("names each sample a check failed, with its run and what the check said; of a hidden task, a caller who may not read it has the counts alone", async () => {
    const trials = trialsOf();
    // One task only a sealed claim tests, one an open claim does, and one both do.
    const set = (path: string, prompt: string, sealed?: true): ClaimSet => ({ ...SETS[0]!, path, sealed, cases: [{ input: { prompt } }], claims: [{ ...SETS[0]!.claims[0]!, text: `${path}: the reply is good` }] });
    await trials.claimSets([set("hidden", "A secret question", true), set("open", "An open question"), set("both-sealed", "A shared question", true), set("both-open", "A shared question")], "acme/tasks");
    const started = await trials.trial({ package: "acme/tasks", n: 2, budgetJob: "tuning" });
    assert.ok("ok" in started, JSON.stringify(started));
    const id = started.batch.id;

    const all = await settled(trials, id);
    const caseOf = (v: typeof all, request: string) => all.cases.find((c) => c.request === request) && v.cases.find((c) => c.id === all.cases.find((x) => x.request === request)!.id)!;
    assert.equal(all.failed.length, 6, "an admin: every sample of the three tasks");
    assert.ok(all.failed.every((f) => f.arm === "main" && f.workflow === "solve" && f.run && f.said.length && f.said.every((s) => s.content === "it said bad")), JSON.stringify(all.failed));
    assert.deepEqual(all.cases.map((c) => [c.request, c.sealed ?? false]).sort(), [["A secret question", true], ["A shared question", false], ["An open question", false]]);

    const job = (await trials.record(id))!;
    const hidden = caseOf(job, "A secret question")!;
    assert.deepEqual(hidden, { id: hidden.id, sealed: true, arms: [{ ...hidden.arms[0]!, passed: 0, judged: 2, lost: 0 }] }, "its counts, and nothing of what it asks");
    assert.deepEqual(new Set(job.failed.map((f) => f.case)), new Set(["An open question", "A shared question"].map((r) => caseOf(job, r)!.id)));
    assert.equal(job.failed.length, 4);
    // Of the task both test, the open claim's words alone.
    assert.deepEqual(job.failed.map((f) => f.said), Array(4).fill(0).map((_, i) => [{ claim: job.failed[i]!.said[0]!.claim, content: "it said bad" }]));
    const secrets = all.failed.filter((f) => f.case === hidden.id).map((f) => f.run);
    assert.equal(secrets.length, 2);
    const text = JSON.stringify(job);
    for (const s of ["A secret question", ...secrets]) assert.ok(!text.includes(s), s);

    // One opened: a hidden task's only for who may read it.
    await assert.rejects(trials.sample({ workflow: "solve", run: secrets[0]! }), /hidden task/);
    assert.deepEqual((await trials.sample({ workflow: "solve", run: secrets[0]! }, { includeSealed: true }))!.input, { prompt: "A secret question" });
    assert.deepEqual((await trials.sample({ workflow: "solve", run: job.failed[0]!.run }))!.output, { text: "bad" });

    // The graph as a job's run reads it: no case, and nothing a trial left. Any other reader's is as it was.
    for (const run of ["t-run", "own-run"]) {
      await backend.nodes.write({ type: "StrutRun", data: { run_id: run, workflow_name: "solve", run_status: "success", started_at: 1_761_000_000, ...(run === "t-run" ? { trial: true } : {}) } }, "upsert");
    }
    const sampleJob = trialJobId("t0123456789");
    for (const job_id of ["own-job", sampleJob]) await backend.nodes.write({ type: "StrutArtifact", data: { job_id, artifact_id: "a", title: "The memo" } }, "upsert");
    const read = async (g: GraphBackend) => [
      (await findNodes(g, { node_type: "TestCase" })).returned,
      (await findNodes(g, { node_type: "StrutRun" })).nodes.map((n) => n.properties["run_id"]).sort(),
      (await findNodes(g, { node_type: "StrutArtifact" })).nodes.map((n) => n.properties["job_id"]).sort(),
    ];
    // The six samples' own runs are there too, projected as they were judged.
    assert.deepEqual(await read(backend), [3, [...all.failed.map((f) => f.run), "own-run", "t-run"].sort(), ["own-job", sampleJob]]);
    const asJob = withEval(backend, () => false);
    assert.deepEqual(await read(asJob), [0, ["own-run"], ["own-job"]]);
    const refs = async (g: GraphBackend) => (await g.reader.search({ q: "secret question", types: ["TestCase", "StrutRun"], limit: 50 })).nodes.map((n) => String(n.node_type)).sort();
    assert.ok((await refs(backend)).includes("TestCase"));
    assert.ok(!(await refs(asJob)).includes("TestCase"));
  });

  const GOOD = { type: "test/good", config: { text: "{{ input.output.text }}" } };
  const broken = (lacks: string) => ({ type: "test/broken", config: { lacks } });
  /** A task on `solve`: one claim a check, or a claim with several. */
  const task = (path: string, prompt: string, checks: Array<ClaimSet["claims"][number]["checks"][number] | ClaimSet["claims"][number]["checks"]>, sealed?: true): ClaimSet => ({
    path,
    workflow: "solve",
    ...(sealed ? { sealed } : {}),
    cases: [{ input: { prompt } }],
    claims: checks.map((c, i) => ({ text: `${path} ${i}`, checks: Array.isArray(c) ? c : [c] })),
  });
  type View = Awaited<ReturnType<typeof settled>>;
  const asked = (v: View, id: string) => v.cases.find((c) => c.id === id)!.request ?? "hidden";
  const counts = (v: View) => Object.fromEntries(v.cases.map((c) => [c.request ?? "hidden", `${c.arms[0]!.passed}/${c.arms[0]!.judged}`]));

  it("fails a sample whose run crashed, whatever its check could read, so an arm that crashes on most does not beat a steadier one", async () => {
    const trials = trialsOf();
    await trials.claimSets([task("feel", "Say how you feel", [GOOD])], "acme/tasks");
    for (const mood of ["steady", "flaky"]) await branches.create({ name: mood, params: { solve: { mood } } });
    const started = await trials.trial({ package: "acme/tasks", branches: ["steady", "flaky"], n: 20 });
    assert.ok("ok" in started, JSON.stringify(started));
    const v = await settled(trials, started.batch.id);
    // Over the 9 samples its check could read, flaky was 9 of 9, and better (p 0.03).
    assert.deepEqual(v.arms.map((a) => [a.branch, a.passed, a.judged, a.done, a.compare?.outcome]), [["steady", 12, 20, 20, undefined], ["flaky", 9, 20, 20, "same"]]);
    assert.ok(v.arms[1]!.compare!.shareDelta! < 0);
    assert.deepEqual(v.claims.map((c) => c.arms.map((a) => [a.passed, a.judged, a.compare?.outcome])), [[[12, 20, undefined], [9, 20, "same"]]], "its claim's row too");
    assert.deepEqual(v.cases.map((c) => c.arms.map((a) => [a.passed, a.judged])), [[[12, 20], [9, 20]]]);
    const crashed = v.failed.filter((f) => f.arm === "flaky");
    assert.equal(crashed.length, 11);
    assert.ok(crashed.every((f) => f.run && f.error === 'no tool for "Say how you feel"' && !f.said.length), JSON.stringify(crashed[0]));
    assert.deepEqual(v.left, []);
  });

  it("a crash keeps the word of a claim whose check read it, and one in a later turn counts the same", async () => {
    const trials = trialsOf();
    const reads = { type: "test/good", config: { text: "{{ input.error ? 'good' : 'bad' }}" } };
    const talk = { ...task("talk", "Say how you feel", [GOOD]), cases: [{ input: { prompt: "Say how you feel" }, start: { packages: [] }, person: { knows: "now crash", turns: 2 } }] };
    await branches.create({ name: "better", params: { solve: { mood: "good" } } });
    await trials.claimSets([task("two", "A crash", [GOOD, reads]), talk, task("hidden", "A secret crash", [GOOD], true)], "acme/tasks");
    const started = await trials.trial({ package: "acme/tasks", branches: ["better"], n: 1 });
    assert.ok("ok" in started, JSON.stringify(started));
    const v = await settled(trials, started.batch.id);
    assert.deepEqual(counts(v), { "A crash": "0/1", "Say how you feel": "0/1", "A secret crash": "0/1" });
    assert.deepEqual(Object.fromEntries(v.failed.map((f) => [asked(v, f.case), f.error])), { "A crash": 'no tool for "A crash"', "Say how you feel": 'no tool for "now crash"', "A secret crash": 'no tool for "A secret crash"' });
    assert.deepEqual(Object.fromEntries(v.claims.map((c) => [c.text, `${c.arms[0]!.passed}/${c.arms[0]!.judged}`])), {
      "two 0": "0/1", // its check could not read a run with no output
      "two 1": "1/1", // its check read the error, and held
      "talk 0": "1/1", // its check read the first turn, which was good
      "hidden 0": "0/1",
    });
    const job = (await trials.record(started.batch.id))!;
    assert.deepEqual(counts(job), { "A crash": "0/1", "Say how you feel": "0/1", hidden: "0/1" }, "a hidden task's counts, as anyone's");
    assert.deepEqual(job.failed.map((f) => asked(job, f.case)).sort(), ["A crash", "Say how you feel"]);
    assert.ok(!JSON.stringify(job).includes("secret"));
  });

  it("gives no verdict to a sample one of whose checks could not run, unless another failed it, and says why", async () => {
    // Beside each check, one its policy skipped and a template's later stage the budget refused: they change nothing.
    const trials = trialsOf((v) => ({
      verifyRun: async (...a) => {
        const r = await v.verifyRun(...a);
        return { ...r, checks: r.checks!.flatMap((c) => [c, { ...c, checkId: `${c.checkId}-2`, lastVerify: { skipped: "policy" as const } }, { ...c, checkId: "stage:later", lastVerify: { skipped: "budget" as const, reason: "impact gate" } }]) };
      },
    }));
    const no = { type: "test/good", config: { text: "no" } };
    await branches.create({ name: "better", params: { solve: { mood: "good" } } });
    await trials.claimSets(
      [
        task("held", "All held", [GOOD, GOOD]),
        task("aside", "One held, one not about it", [GOOD, { type: "test/aside", config: {} }]),
        task("half", "One held, one down", [GOOD, broken("key")]),
        task("within", "One claim, half checked", [[GOOD, broken("key")]]),
        task("failed", "One failed, one down", [no, broken("key")]),
        task("split", "One claim, two words", [[no, GOOD], [GOOD, no]]),
        task("down", "All down", [broken("key")]),
        task("nothing", "Not about it", [{ type: "test/aside", config: {} }]),
        task("shared", "A shared question", [GOOD, broken("key")]),
        task("shared-sealed", "A shared question", [broken("answer 42")], true),
        task("hidden", "A secret question", [GOOD, broken("answer 43")], true),
      ],
      "acme/tasks",
    );
    const started = await trials.trial({ package: "acme/tasks", branches: ["better"], n: 1 });
    assert.ok("ok" in started, JSON.stringify(started));
    const all = await settled(trials, started.batch.id);
    assert.deepEqual(counts(all), {
      "All held": "1/1",
      "One held, one not about it": "1/1",
      "One held, one down": "0/0",
      "One claim, half checked": "0/0",
      "One failed, one down": "0/1",
      "One claim, two words": "0/1",
      "All down": "0/0",
      "Not about it": "0/0",
      "A shared question": "0/0",
      "A secret question": "0/0",
    });
    const { samples, done, passed, judged, lost, unrun } = all.arms[0]!;
    assert.deepEqual({ samples, done, passed, judged, lost, unrun }, { samples: 10, done: 10, passed: 2, judged: 4, lost: 0, unrun: 0 });
    const rows = Object.fromEntries(all.claims.map((c) => [c.text, `${c.arms[0]!.passed}/${c.arms[0]!.judged}`]));
    assert.deepEqual([rows["half 0"], rows["half 1"], rows["within 0"], rows["split 0"], rows["split 1"]], ["1/1", undefined, "0/0", "0/1", "0/1"], "a claim's own checks decide its row");

    const whys = (v: View) => Object.fromEntries(v.left.map((x) => [asked(v, x.case), x.why?.split("; ").sort()]));
    assert.deepEqual(whys(all), {
      "One held, one down": ["the grader has no key"],
      "One claim, half checked": ["the grader has no key"],
      "All down": ["the grader has no key"],
      "Not about it": ["no check judged it"],
      "A shared question": ["the grader has no answer 42", "the grader has no key"],
      "A secret question": ["the grader has no answer 43"],
    });
    assert.ok(all.left.every((x) => x.state === "done" && x.workflow === "solve" && x.run), JSON.stringify(all.left));
    assert.deepEqual(all.failed.map((f) => asked(all, f.case)).sort(), ["One claim, two words", "One failed, one down"]);

    const job = (await trials.record(started.batch.id))!;
    assert.deepEqual(whys(job)["A shared question"], ["the grader has no key"], "the open check's words alone");
    const hidden = all.left.find((x) => asked(all, x.case) === "A secret question")!;
    assert.deepEqual(job.left.find((x) => x.case === hidden.case), { arm: "better", case: hidden.case, state: "done" }, "of a hidden task, that one was not judged and no more");
    for (const s of ["secret", "answer 4", hidden.run!]) assert.ok(!JSON.stringify(job).includes(s), s);
    const half = job.left.find((x) => asked(job, x.case) === "One held, one down")!;
    assert.deepEqual((await trials.sample({ workflow: half.workflow!, run: half.run! }))!.input, { prompt: "One held, one down" });
  });

  it("after a restart, runs again each sample it cut short", async () => {
    const first = trialsOf();
    await first.claimSets([SETS[0]!], "acme/tasks");
    const started = await first.trial({ package: "acme/tasks", n: 2 });
    assert.ok("ok" in started);
    const id = started.batch.id;
    await settled(first, id);
    // As a restart leaves it: still running, one sample in flight and nothing of it kept.
    const file = join(dir, "trials", "runs", `${id}.json`);
    const rec = JSON.parse(await readFile(file, "utf8")) as TrialRecord;
    assert.equal(rec.status, "done", "a trial read as done is done on disk");
    const was = rec.samples[1]!.run;
    rec.status = "running";
    delete rec.ended;
    rec.samples[1] = { arm: 0, case: rec.samples[1]!.case, state: "running" };
    await writeFile(file, JSON.stringify(rec));

    const again = trialsOf();
    await again.sweep();
    const v = await settled(again, id);
    assert.deepEqual([v.arms[0]!.done, v.arms[0]!.judged, v.arms[0]!.left], [2, 2, 0]);
    const after = JSON.parse(await readFile(file, "utf8")) as TrialRecord;
    assert.ok(after.samples[1]!.run && after.samples[1]!.run !== was, "a new run of the sample");
    assert.equal(after.samples[0]!.run, rec.samples[0]!.run, "what had ended is kept as it was");
  });

  /** The strut a job's turn starts a trial in: the real steps over `trials`, and the follow-ups on a clock of the test's. */
  const turnOn = async (trials: TrialsCapability, job = "tuning") => {
    const jobs = jobsCapability(dir);
    await jobs.recordRun(job, { workflow: "job", runId: `${job}-run`, actor: "bob" });
    await setJobBudget(jobRoot(dir, job), job, 50);
    /** What strut sent the job, and when it is. */
    const turns: string[] = [];
    const clock = { t: Date.now() };
    const ctx = (extra: Partial<StepContext>) => ({ runId: `${job}-run`, path: "job/agent", scope: {}, input: undefined, emit: async () => {}, job, services: { dataDir: dir, trials }, ...extra }) as StepContext;
    const followUps = createFollowUps({
      dataDir: dir,
      person: async () => ({ actor: "bob", principal: "bob" }),
      look: async (_job, f) => trialsStep.run(trialsStep.input.parse(f.look.input), ctx({})),
      busy: () => false,
      launch: async (o) => `turn-${turns.push(o.prompt)}`,
      now: () => clock.t,
    });
    const call = (input: Record<string, unknown>) =>
      trialStep.run(trialStep.input.parse(input), ctx({ budgetJob: job, services: { dataDir: dir, trials, jobs: { ...jobs, followUp: followUps.ask } } })) as Promise<{ batch: { id: string }; followUp?: boolean; note?: string; stopped?: string[] }>;
    /** A minute passes, and strut looks. */
    const minute = async () => {
      clock.t += 60_000;
      await followUps.tick();
      return turns.length;
    };
    return { call, turns, minute, followUps };
  };
  /** The trial a turn carries: whole, since an answer cut short is no JSON. */
  const told = (turn: string) => JSON.parse(turn.slice(turn.indexOf("\n") + 1, turn.indexOf("\n\n"))) as Record<string, any>;
  /** Once `n` runs wait in `test/hold`. */
  const held = async (n: number) => {
    for (let i = 0; gates.length < n; i++) {
      if (i > 200) throw new Error(`${gates.length} of ${n} runs are under way`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const letGo = () => gates.splice(0).forEach((go) => go());
  const slow = (path: string, prompt: string): ClaimSet => ({ ...task(path, prompt, [GOOD]), workflow: "slow" });

  it("gives the job that started it one turn when it ends, with an answer that is not cut and says nothing of a hidden task", async () => {
    const trials = trialsOf();
    await trials.claimSets([slow("slow", "A slow question"), task("open", "An open question", [GOOD]), task("hidden", "A secret question", [GOOD], true)], "acme/tasks");
    await branches.create({ name: "better", params: { solve: { mood: "good" }, slow: { mood: "good" } } });
    const turn = await turnOn(trials);
    const started = await turn.call({ package: "acme/tasks", branches: ["main", "better"], n: 1 });
    assert.equal(started.followUp, true, JSON.stringify(started));
    await held(2);
    assert.equal(await turn.minute(), 0, "it has not ended: no turn");
    letGo();
    const all = await settled(trials, started.batch.id);
    assert.equal(await turn.minute(), 1);
    for (let i = 0; i < 5; i++) await turn.minute();
    assert.equal(turn.turns.length, 1, "one turn, never again");

    const [text] = turn.turns;
    assert.ok(text!.startsWith(`knowledge/trials {"trial":"${started.batch.id}","brief":true} settled. Its answer:\n`), text);
    const said = told(text!);
    assert.equal(said["status"], "done");
    assert.deepEqual(said["arms"].map((a: any) => [a.branch, a.passed, a.judged, a.compare?.outcome]), [["main", 0, 3, undefined], ["better", 3, 3, "same"]], "a hidden task is in the counts");
    assert.equal(said["failed"].count, 3);
    assert.deepEqual(said["failed"].first.map((f: any) => [f.arm, f.workflow, f.why]).sort(), [["main", "slow", "it said bad"], ["main", "solve", "it said bad"]], "the two it may read");
    assert.deepEqual(said["noVerdict"], { count: 0, why: [] });
    const hidden = all.failed.find((f) => all.cases.find((c) => c.id === f.case)!.request === "A secret question")!;
    for (const s of ["secret", hidden.run, hidden.case]) assert.ok(!text!.includes(s), s);
  });

  it("gives that turn once after a restart in the middle, when the trial really ends", async () => {
    // The process that goes: nothing it has under way ever ends.
    const dead = trialsOf(undefined, { run: () => new Promise(() => {}) });
    await dead.claimSets([slow("slow", "A slow question")], "acme/tasks");
    const before = await turnOn(dead);
    const started = await before.call({ package: "acme/tasks", n: 2 });
    assert.equal(started.followUp, true);
    assert.equal(await before.minute(), 0);
    await before.followUps.stop();

    const trials = trialsOf();
    const turn = await turnOn(trials);
    // Before the sweep has read it, on the first look of the new process.
    await turn.followUps.tick();
    await trials.sweep();
    await held(2);
    assert.equal(await turn.minute(), 0, "a trial cut short has not ended");
    letGo();
    await settled(trials, started.batch.id);
    for (let i = 0; i < 5; i++) await turn.minute();
    assert.equal(turn.turns.length, 1);
    assert.deepEqual(told(turn.turns[0]!)["arms"].map((a: any) => [a.done, a.judged]), [[2, 2]]);
    await turn.followUps.stop();
  });

  it("stopped, keeps the verdicts it has, cancels what runs, leaves the rest unrun, says who stopped it, and tells the job; a job stops only its own", async () => {
    const trials = trialsOf(undefined, { env: { STRUT_TRIAL_CONCURRENCY: "2" } });
    await trials.claimSets([slow("slow", "A slow question")], "acme/tasks");
    const turn = await turnOn(trials);
    const { batch } = await turn.call({ package: "acme/tasks", n: 6 });
    await held(2);
    letGo();
    await held(2);
    const other = await turnOn(trials, "another");
    await assert.rejects(other.call({ stop: batch.id }), new RegExp(`the trial "${batch.id}" is not this job's`));
    await assert.rejects(turn.call({ stop: "tnope" }), /no trial "tnope" here/);
    assert.equal((await trials.record(batch.id))!.status, "running", "neither stopped it");

    assert.deepEqual(await turn.call({ stop: batch.id }), { ok: true, stopped: [batch.id] });
    const stopping = (await trials.record(batch.id))!;
    assert.deepEqual([stopping.status, stopping.stopped, stopping.arms[0]!.unrun], ["running", "the job stopped it", 2], "what was queued never runs; what runs is ending");
    assert.equal(await turn.minute(), 0);
    letGo();
    const v = await settled(trials, batch.id);
    const { samples, done, passed, judged, lost, unrun, left } = v.arms[0]!;
    assert.deepEqual({ samples, done, passed, judged, lost, unrun, left }, { samples: 6, done: 2, passed: 0, judged: 2, lost: 2, unrun: 2, left: 0 });
    assert.deepEqual([v.status, v.stopped, !!v.ended], ["stopped", "the job stopped it", true]);
    assert.deepEqual(new Set(v.left.map((l) => `${l.state}: ${l.why}`)), new Set(["lost: the run was cancelled", "unrun: the job stopped it"]));
    assert.equal(gates.length, 0, "nothing more started");
    for (let i = 0; i < 3; i++) await turn.minute();
    assert.equal(turn.turns.length, 1, "the job is told, once");
    const said = told(turn.turns[0]!);
    assert.deepEqual([said["status"], said["stopped"], said["failed"].count, said["noVerdict"].count], ["stopped", "the job stopped it", 2, 4]);
    await assert.rejects(turn.call({ stop: batch.id }), /has ended/);

    // After a restart it is as it was: nothing of it runs again.
    const again = trialsOf();
    await again.sweep();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gates.length, 0);
    assert.deepEqual(await again.record(batch.id, { includeSealed: true }), v);
  });

  it("stays stopped when strut goes before what it cancelled has ended, and one behind another trial in line ends at once", async () => {
    const dead = trialsOf(undefined, { run: () => new Promise(() => {}), env: { STRUT_TRIAL_CONCURRENCY: "1" } });
    await dead.claimSets([slow("slow", "A slow question")], "acme/tasks");
    const turn = await turnOn(dead);
    const first = await turn.call({ package: "acme/tasks", n: 2 });
    const behind = await turn.call({ package: "acme/tasks", n: 2 });
    await turn.call({ stop: behind.batch.id });
    assert.deepEqual((await settled(dead, behind.batch.id)).arms[0]!.unrun, 2, "it waits for no place in the line");
    await turn.call({ stop: first.batch.id });
    assert.equal((await dead.record(first.batch.id))!.status, "running", "a run of it never ends");
    await turn.followUps.stop();

    const again = trialsOf();
    await again.sweep();
    const v = await settled(again, first.batch.id);
    assert.deepEqual([v.status, v.stopped, v.arms[0]!.unrun], ["stopped", "the job stopped it", 2]);
    assert.equal(gates.length, 0, "nothing of it ran again");
    const after = await turnOn(again);
    await after.followUps.tick();
    assert.equal(after.turns.length, 1, "both ends, as one turn");
    for (const b of [first, behind]) assert.ok(after.turns[0]!.includes(b.batch.id), b.batch.id);
  });

  it("keeps its samples' model calls when asked, and builds a dataset of the samples whose checks all passed", async () => {
    const trials = trialsOf();
    await trials.claimSets(SETS, "acme/tasks");
    await branches.create({ name: "better", params: { solve: { mood: "good" } } });
    const plain = await trials.trial({ package: "acme/tasks", n: 1 });
    assert.ok("ok" in plain);
    await settled(trials, plain.batch.id);
    assert.match((await trials.dataset(plain.batch.id) as { error: string }).error, /kept no model calls/);

    const started = await trials.trial({ package: "acme/tasks", branches: ["main", "better"], n: 2, record: true });
    assert.ok("ok" in started);
    const id = started.batch.id;
    assert.equal((await settled(trials, id)).record, true);
    const built = await trials.dataset(id, { holdOut: 1, by: "ann" });
    assert.ok("ok" in built, JSON.stringify(built));
    // main said "bad" (its check failed), the outage case was lost on both arms, better passed.
    assert.deepEqual(built.dataset.left, { failed: 2, unjudged: 0, unended: 4, unrecorded: 0 });
    assert.deepEqual([built.dataset.samples, built.dataset.heldOut, built.dataset.conversations, built.dataset.trained, built.dataset.by], [2, 1, 2, 2, "ann"]);
    const file = await trials.datasetFile(id);
    assert.ok(file);
    const lines = (await readFile(file!, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.arm), ["better", "better"]);
    assert.deepEqual(lines.map((l) => l.split).sort(), ["test", "train"], "one whole sample held out");
    assert.equal(new Set(lines.map((l) => l.sample)).size, 2);
    assert.deepEqual(lines[0].messages, [
      { role: "user", content: "Say how you feel" },
      { role: "assistant", content: "good, with [MASKED_SECRET]", trainable: true },
    ]);
    assert.equal(lines[0].system, "Say how you feel.");
    assert.equal(lines[0].step, "solve/say");
    assert.deepEqual((await trials.record(id))!.dataset!.conversations, 2, "the trial says what it holds");

    // Which arms and cases are in are the caller's.
    const onMain = await trials.dataset(id, { arms: ["main"] });
    assert.ok("ok" in onMain);
    assert.deepEqual([onMain.dataset.samples, onMain.dataset.conversations, onMain.dataset.left.failed], [0, 0, 2]);
    assert.match((await trials.dataset(id, { arms: ["nope"] }) as { error: string }).error, /no arm "nope"/);
    assert.match((await trials.dataset(id, { cases: ["nope"] }) as { error: string }).error, /no case "nope"/);
    assert.match((await trials.dataset(id, { holdOut: -1 }) as { error: string }).error, /holdOut/);
  });

  it("refuses what it cannot run: neither a claim nor a task set, an arm twice, a branch that is not there", async () => {
    const trials = trialsOf();
    await trials.claimSets([SETS[0]!], "acme/tasks");
    assert.match((await trials.trial({ n: 1 }) as { error: string }).error, /name one/);
    assert.match((await trials.trial({ package: "acme/none", n: 1 }) as { error: string }).error, /no task set "acme\/none"/);
    assert.match((await trials.trial({ package: "acme/tasks", n: 1, branches: ["main", "main"] }) as { error: string }).error, /named twice/);
    assert.match((await trials.trial({ package: "acme/tasks", n: 1, branches: ["main", "nope"] }) as { error: string }).error, /no branch "nope"/);
  });
});
