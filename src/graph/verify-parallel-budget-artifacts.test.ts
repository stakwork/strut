/**
 * Item 3 (Contract §4):
 *   1. Bounded parallel checking in `verifySubject` and `nodePass` (`verifyNode`)
 *      via `STRUT_VERIFY_CONCURRENCY` (integer 1–32, default 6), with deterministic
 *      `checks` order, race-free spend accounting, and `Evidence` writes.
 *   2. Unified `budgetJob` spend precedence (`verify.ts:runCheck` defers to the
 *      job's `budgetUsd` instead of static `$10/run` / `$100/day` fallbacks) and
 *      lifted `CASES_MAX` / `TRIAL_N_MAX` caps when `budgetJob` is set (while
 *      unbudgeted calls remain capped at 20 / 20).
 *   3. Retained trial deliverables copied into `artifacts/<runId>/` before
 *      `jobs.close(job)` removes the temporary sample job directory (releasing
 *      holds immediately), with `verify.ts` (`filesDirOf` + Concept `dir`),
 *      `knowledge/sample`, and `context/work-file` regrading and inspecting
 *      retained deliverables with zero solver re-execution.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, withUsage, type AnyStepDef, type StepContext, type StepRegistry } from "../core.js";
import { emptyUsage } from "../pricing.js";
import { createStrut, type Strut } from "../createStrut.js";
import { coreRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { fileArtifactsCapability, shellCapability } from "../capabilities.js";
import { buildClaimsAuthoring, type ClaimActor, type ClaimsAuthoring } from "../claims-authoring.js";
import { DEFAULT_VERIFY_CONCURRENCY, verifyConcurrency, type Verifier } from "../verify.js";
import { BUDGETED_MAX, CASES_MAX, DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES, DEFAULT_TRIAL_CONCURRENCY, retainTrialArtifacts, trialArtifactsMaxBytes, trialConcurrency, type TrialsCapability } from "../trials.js";
import { jobRoot, readJobRecord, type JobsCapability } from "../jobs.js";
import { PAGE_CALL } from "./scope.js";
import type { WorkCapability } from "../work.js";
import { parseTypeFile } from "../packages/graph-types.js";
import { registerTypes } from "../apps/graph-types.js";
import contextConcept from "../steps/lib/context/concept.js";
import contextWorkFile from "../steps/lib/context/work-file.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import jobDir from "../steps/lib/job/dir.js";
import knowledgeCases from "../steps/lib/knowledge/cases.js";
import knowledgeSample from "../steps/lib/knowledge/sample.js";
import knowledgeTest from "../steps/lib/knowledge/test.js";
import knowledgeTrial from "../steps/lib/knowledge/trial.js";
import { projectionsSettled } from "./projector.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { testBackends } from "./test-util.js";

const ENVTASK_YAML = `type_description: Self-service RL environment task
attributes:
  name: string
  domain: string
key_spec: name
index: [name, domain]
title_key: name
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Strut's own Knowledge page shown to an admin: who adds a check as a person (`trials.addCheck`'s caller). */
const ADMIN_PAGE = { workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true }, actor: "evan" } as unknown as StepContext;
const ok = <T extends { ok: true }>(r: T | { error: string }): T => {
  assert.ok("ok" in r, (r as { error?: string }).error);
  return r;
};

describe("Item 3 pure helpers: verifyConcurrency, trialArtifactsMaxBytes, retainTrialArtifacts", () => {
  it("parses STRUT_VERIFY_CONCURRENCY (1..32, default 6) and STRUT_TRIAL_ARTIFACTS_MAX_BYTES", () => {
    assert.equal(verifyConcurrency(undefined), DEFAULT_VERIFY_CONCURRENCY);
    assert.equal(verifyConcurrency(""), 6);
    assert.equal(verifyConcurrency("0"), 6);
    assert.equal(verifyConcurrency("-2"), 6);
    assert.equal(verifyConcurrency("2.5"), 6);
    assert.equal(verifyConcurrency("abc"), 6);
    assert.equal(verifyConcurrency("1"), 1);
    assert.equal(verifyConcurrency("6"), 6);
    assert.equal(verifyConcurrency("32"), 32);
    assert.equal(verifyConcurrency("99"), 32);

    assert.equal(trialArtifactsMaxBytes({}), DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES);
    assert.equal(trialArtifactsMaxBytes({ STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "" }), DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES);
    assert.equal(trialArtifactsMaxBytes({ STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "0" }), 0);
    assert.equal(trialArtifactsMaxBytes({ STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "4096" }), 4096);
    assert.equal(trialArtifactsMaxBytes({ STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "-5" }), DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES);
  });

  it("parses STRUT_TRIAL_CONCURRENCY (a whole number from 1, default 4)", () => {
    assert.equal(DEFAULT_TRIAL_CONCURRENCY, 4);
    assert.equal(trialConcurrency({}), 4);
    for (const bad of ["", "0", "-3", "2.5", "eight", " "]) assert.equal(trialConcurrency({ STRUT_TRIAL_CONCURRENCY: bad }), 4, JSON.stringify(bad));
    assert.equal(trialConcurrency({ STRUT_TRIAL_CONCURRENCY: "1" }), 1);
    assert.equal(trialConcurrency({ STRUT_TRIAL_CONCURRENCY: "12" }), 12);
    assert.equal(trialConcurrency({ STRUT_TRIAL_CONCURRENCY: "64" }), 64);
  });

  it("retainTrialArtifacts keeps an app the sample made as its folder, apps/<name>", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-retain-app-"));
    try {
      const job = "trial-unit-app";
      const app = join(jobRoot(dir, job), "apps", "counter");
      await mkdir(join(app, "src"), { recursive: true });
      await writeFile(join(app, "app.yaml"), "title: Counter\n", "utf-8");
      await writeFile(join(app, "src", "App.tsx"), "export default () => null;\n", "utf-8");
      await mkdir(join(jobRoot(dir, job), "apps", "other"), { recursive: true });
      await writeFile(join(jobRoot(dir, job), "apps", "other", "app.yaml"), "title: Other\n", "utf-8");
      const artifacts = fileArtifactsCapability(join(dir, "artifacts"));
      const res = await retainTrialArtifacts(dir, job, "run-app-1", { artifacts: [{ title: "Counter", kind: "app", app: "counter", version: "v1" }, { kind: "app", app: "../escape" }] }, artifacts);
      assert.equal(res.files, 2);
      assert.deepEqual((await artifacts.list("run-app-1")).sort(), ["apps/counter/app.yaml", "apps/counter/src/App.tsx"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retainTrialArtifacts enforces byte cap, priority order, repo skip, and symlink escape protection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-retain-unit-"));
    try {
      const outside = join(dir, "secret-outside.txt");
      await writeFile(outside, "TOP_SECRET", "utf-8");

      const job = "trial-unit-1";
      const jDir = jobRoot(dir, job);
      await mkdir(join(jDir, "_extracted"), { recursive: true });
      await mkdir(join(jDir, "output"), { recursive: true });
      await mkdir(join(jDir, "notes"), { recursive: true });
      await mkdir(join(jDir, "my-repo"), { recursive: true });

      // Mark `my-repo` as a checked-out repository on the job record.
      await writeFile(
        `${jDir}.json`,
        JSON.stringify({ name: job, usedAt: new Date().toISOString(), repos: { "my-repo": { cache: "/tmp/c", ref: "main" } } }),
        "utf-8",
      );

      await writeFile(join(jDir, "_extracted", "doc.txt"), "extract-1234", "utf-8"); // 12 bytes
      await writeFile(join(jDir, "notes", "summary.md"), "summary-1234", "utf-8"); // 12 bytes
      await writeFile(join(jDir, "output", "small.txt"), "small-12", "utf-8"); // 8 bytes
      await writeFile(join(jDir, "output", "huge.bin"), "X".repeat(500), "utf-8"); // 500 bytes (over cap)
      await writeFile(join(jDir, "my-repo", "README.md"), "repo-file", "utf-8");
      await symlink(outside, join(jDir, "output", "leak.txt"));

      const artifacts = fileArtifactsCapability(join(dir, "artifacts"));
      const output = {
        artifacts: [
          { title: "Summary", path: "notes/summary.md" },
          { title: "Escape attempt", path: "../secret-outside.txt" },
          { title: "Repo file", path: "my-repo/README.md" },
        ],
      };

      // Cap at 40 bytes: `_extracted/doc.txt` (12) + `notes/summary.md` (12) + `output/small.txt` (8) = 32 bytes fit;
      // `output/huge.bin` (500) is skipped; symlink + `..` + repo file are excluded.
      const res = await retainTrialArtifacts(dir, job, "run-cap-1", output, artifacts, {
        STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "40",
      });
      assert.equal(res.files, 3);
      assert.equal(res.bytes, 32);
      assert.equal(res.skipped, 1);
      assert.deepEqual(await artifacts.list("run-cap-1"), ["_extracted/doc.txt", "notes/summary.md", "output/small.txt"]);

      // Cap of 0 retains nothing and creates no directory.
      const zero = await retainTrialArtifacts(dir, job, "run-cap-0", output, artifacts, {
        STRUT_TRIAL_ARTIFACTS_MAX_BYTES: "0",
      });
      assert.deepEqual(zero, { files: 0, bytes: 0, skipped: 0 });
      assert.equal(existsSync(join(dir, "artifacts", "run-cap-0")), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

for (const tb of testBackends()) describe(`Item 3 parallel checks, budgetJob & retained trial artifacts on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let ws: GraphWorkspaceStore;
  let store: MemoryRunStore;
  let strut: Strut;
  let claims: ClaimsAuthoring;
  let verifier: Verifier;
  let trials: TrialsCapability;
  let jobs: JobsCapability;
  const admin: ClaimActor = { publisher: "evan", scoped: false, concepts: true };
  const savedEnv: Record<string, string | undefined> = {};

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-item3-"));
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
    for (const k of ["STRUT_VERIFY_CONCURRENCY", "STRUT_VERIFY_BUDGET_USD", "STRUT_VERIFY_BUDGET_USD_PER_DAY", "STRUT_TRIAL_ARTIFACTS_MAX_BYTES", "STRUT_TRIAL_CONCURRENCY"]) {
      savedEnv[k] = process.env[k];
    }
  });

  after(async () => {
    for (const [k, v] of Object.entries(savedEnv)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    await tb.close(backend);
    await rm(dir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await projectionsSettled(backend);
    if (strut) await strut.close();
  });

  beforeEach(async () => {
    await tb.clear(backend);
    delete process.env["STRUT_VERIFY_CONCURRENCY"];
    delete process.env["STRUT_VERIFY_BUDGET_USD"];
    delete process.env["STRUT_VERIFY_BUDGET_USD_PER_DAY"];
    delete process.env["STRUT_TRIAL_ARTIFACTS_MAX_BYTES"];
    delete process.env["STRUT_TRIAL_CONCURRENCY"];
  });

  async function boot(extraSteps: AnyStepDef[] = []): Promise<Strut> {
    ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") });
    store = new MemoryRunStore();
    const registry: StepRegistry = {
      ...coreRegistry(),
      "context/concept": contextConcept,
      "context/work-file": contextWorkFile,
      "graph/graph-get": graphGet,
      "job/dir": jobDir,
      ...Object.fromEntries(extraSteps.map((s) => [s.type, s])),
    };
    strut = await createStrut({
      workspace: ws,
      store,
      registry,
      dataDir: dir,
      serveUi: false,
      enableChat: false,
      stt: false,
      concepts: { claims: false },
    });
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry: async () => registry });
    verifier = strut.verifier!;
    trials = (strut.services as unknown as { trials: TrialsCapability }).trials;
    jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    return strut;
  }

  async function waitTrials(concept: string): Promise<void> {
    for (let i = 0; i < 600; i++) {
      const v = await trials.checks(concept, { includeSealed: true });
      if (v && v.running.length === 0) return;
      await sleep(25);
    }
    throw new Error(`trials on "${concept}" did not settle in time`);
  }

  it("(a) runs 12 checks concurrently up to STRUT_VERIFY_CONCURRENCY (default 6) with deterministic Evidence for both verifySubject and verifyNode", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let targetWave = 6;
    let releaseWave: (() => void) | null = null;
    let wavePromise: Promise<void> = Promise.resolve();
    const resetWave = (target: number) => {
      inFlight = 0;
      maxInFlight = 0;
      targetWave = target;
      wavePromise = new Promise<void>((r) => {
        releaseWave = r;
      });
    };

    const slowCheck = defineStep({
      type: "item3/slow-check",
      input: z.object({ idx: z.number(), delayMs: z.number().default(60) }),
      output: z.any(),
      async run(cfg) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (inFlight >= targetWave && releaseWave) {
          releaseWave();
          releaseWave = null;
        }
        try {
          // Hold until the whole first wave is in: the cap's worth of checks at
          // once, whatever the machine's speed (the long bound only ends a hang,
          // which a cap below the limit would cause, failing the count below).
          await Promise.race([wavePromise, sleep(30_000)]);
          await sleep(cfg.delayMs);
          return { supports: true, content: `check-${cfg.idx} ok` };
        } finally {
          inFlight--;
        }
      },
    });

    await boot([slowCheck] as AnyStepDef[]);
    await ws.publishWorkflowByContent(
      "parallel-wf",
      ["name: parallel-wf", "steps:", "  - id: echo", "    type: pack", '    config: { text: "ready" }', ""].join("\n"),
    );

    const wfSubject = { kind: "workflow" as const, name: "parallel-wf" };
    const wfClaimIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = ok(await claims.addClaim({
        subjects: [wfSubject],
        text: `parallel workflow claim ${String(i).padStart(2, "0")}`,
        checks: [{ type: "item3/slow-check", name: `slow-${i}`, config: { idx: i, delayMs: 60 }, policy: "always" }],
      }, admin));
      wfClaimIds.push(r.id);
    }

    // 1. Default STRUT_VERIFY_CONCURRENCY = 6 on verifySubject.
    resetWave(6);
    const run = await strut.run("parallel-wf", {});
    const res = await verifier.verifyRun("parallel-wf", run.runId, { explicit: true });

    assert.equal(res.evidence, 12);
    assert.equal(res.checks.length, 12);
    assert.ok(res.checks.every((c) => "ran" in c.lastVerify && c.lastVerify.ran === true));
    assert.equal(maxInFlight, 6, `12 checks must run concurrently up to default limit 6 (got ${maxInFlight})`);
    assert.deepEqual(res.checks.map((c) => c.claimId), wfClaimIds, "result.checks preserves deterministic claim order");

    const listedWf = ok(await claims.listClaims(wfSubject));
    assert.equal(listedWf.claims.length, 12);
    assert.ok(listedWf.claims.every((c) => c.status === "supported"));

    // 2. Respects custom STRUT_VERIFY_CONCURRENCY = 3 on verifySubject.
    process.env["STRUT_VERIFY_CONCURRENCY"] = "3";
    resetWave(3);
    const run2 = await strut.run("parallel-wf", {});
    const res2 = await verifier.verifyRun("parallel-wf", run2.runId, { explicit: true });
    assert.equal(res2.evidence, 12);
    assert.equal(maxInFlight, 3, `STRUT_VERIFY_CONCURRENCY=3 must cap concurrency at 3 (got ${maxInFlight})`);
    delete process.env["STRUT_VERIFY_CONCURRENCY"];

    // 3. Default STRUT_VERIFY_CONCURRENCY = 6 on verifyNode (nodePass).
    const envType = parseTypeFile("EnvTask", "graph/EnvTask.yaml", ENVTASK_YAML);
    await registerTypes(backend, [envType.input], []);
    backend.schemas.invalidate();
    await backend.nodes.write({ type: "EnvTask", data: { name: "parallel-node-1", domain: "banking" } }, "upsert");

    const nodeSubject = { kind: "node" as const, name: "EnvTask/parallel-node-1" };
    const nodeClaimIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = ok(await claims.addClaim({
        subjects: [nodeSubject],
        text: `parallel node claim ${String(i).padStart(2, "0")}`,
        checks: [{ type: "item3/slow-check", name: `node-slow-${i}`, config: { idx: i, delayMs: 60 }, policy: "always" }],
      }, admin));
      nodeClaimIds.push(r.id);
    }

    resetWave(6);
    const nodeRes = await verifier.verifyNode("EnvTask/parallel-node-1", {
      version: "v1",
      input: { slug: "parallel-node-1" },
      explicit: true,
    });
    assert.equal(nodeRes.evidence, 12);
    assert.equal(nodeRes.checks.length, 12);
    assert.ok(nodeRes.checks.every((c) => "ran" in c.lastVerify && c.lastVerify.ran === true));
    assert.equal(maxInFlight, 6, `verifyNode must run concurrently up to default limit 6 (got ${maxInFlight})`);
    assert.deepEqual(nodeRes.checks.map((c) => c.claimId), nodeClaimIds, "verifyNode result.checks preserves deterministic order");
    assert.ok(nodeRes.claims.every((c) => c.status === "supported"));

    // 4. A job's checks take turns: they run in its directory and against its pod.
    // The job's turn runs a workflow with no claims of its own, so no pass the
    // run's end schedules runs slow checks beside the job's.
    await ws.publishWorkflowByContent("job-par-wf", ["name: job-par-wf", "steps:", "  - id: echo", "    type: pack", '    config: { text: "turn" }', ""].join("\n"));
    const jobRun = await strut.run("job-par-wf", {}, { job: "j-par" });
    assert.equal(jobRun.status, "success");
    const jobClaims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry: async () => ({ ...coreRegistry(), [slowCheck.type]: slowCheck }) as StepRegistry, jobs });
    for (let i = 0; i < 4; i++) {
      ok(await jobClaims.addClaim({
        subjects: [{ kind: "job", name: "j-par" }],
        text: `job claim ${i}`,
        checks: [{ type: "item3/slow-check", name: `job-slow-${i}`, config: { idx: i, delayMs: 20 }, policy: "manual" }],
      }, admin));
    }
    resetWave(1);
    const jobRes = await verifier.verifyJob("j-par");
    assert.equal(jobRes.evidence, 4);
    assert.equal(maxInFlight, 1, `a job's checks run one at a time (got ${maxInFlight})`);
  });

  it("(b) defers verify budget to budgetJob (> $10 allowed, stops when budgetUsd spent) and lifts CASES_MAX / TRIAL_N_MAX only for budgeted jobs", async () => {
    let paidCalls = 0;
    // Stand-in for a paid `llm` check: reports $1.50 via withUsage (so both runner totals.cost and reportedCost see $1.50).
    const llmStep = defineStep({
      type: "llm",
      input: z.any(),
      output: z.any(),
      async run() {
        paidCalls++;
        await sleep(10);
        return withUsage(
          { supports: true, content: `paid-judge #${paidCalls}`, cost: 1.5 },
          { modelCalls: 1, usage: { ...emptyUsage(), inputTokens: 100, outputTokens: 20 }, cost: 1.5 },
        );
      },
    });

    const fastCheck = defineStep({
      type: "item3/fast-check",
      input: z.object({ ok: z.boolean().default(true) }),
      output: z.any(),
      async run(cfg) {
        return { supports: cfg.ok, content: "fast ok" };
      },
    });

    await boot([llmStep, fastCheck] as AnyStepDef[]);
    await ws.publishWorkflowByContent(
      "budget-wf",
      ["name: budget-wf", "steps:", "  - id: out", "    type: pack", '    config: { text: "ok" }', ""].join("\n"),
    );

    const wfSubject = { kind: "workflow" as const, name: "budget-wf" };
    // 12 paid checks * $1.50 = $18.00 > DEFAULT_BUDGET_USD ($10.00).
    for (let i = 0; i < 12; i++) {
      ok(await claims.addClaim({
        subjects: [wfSubject],
        text: `paid claim ${String(i).padStart(2, "0")}`,
        checks: [{ type: "llm", name: `judge-${i}`, config: { prompt: `check ${i}` }, policy: "always" }],
      }, admin));
    }

    // Paid checks run one at a time in a pass, at the DEFAULT concurrency: the
    // cap is read before each, so a pass spends past it by one check at most.
    // 1. No job: the fixed $10 cap. 7 checks run ($9.00 spent when the 7th starts), 5 skip.
    const unbudgetedRun = await strut.run("budget-wf", {});
    const unbudgetedVerify = await verifier.verifyRun("budget-wf", unbudgetedRun.runId, { explicit: true });
    assert.equal(unbudgetedVerify.evidence, 7, "the fixed $10 cap, never overshot by parallel checks");
    assert.equal(unbudgetedVerify.checks.filter((c) => "skipped" in c.lastVerify && c.lastVerify.skipped === "budget").length, 5);

    // 1b. A job with NO budget is held to the same fixed caps: it fails closed.
    const noBudgetRun = await strut.run("budget-wf", {}, { budgetJob: "no-budget-job" });
    const noBudgetVerify = await verifier.verifyRun("budget-wf", noBudgetRun.runId, { explicit: true });
    assert.equal(noBudgetVerify.evidence, 7, "a job with no budget on file is no budgeted job");

    // 2. Budgeted job with $100 budget runs ALL 12 paid checks ($18 > $10) without tripping DEFAULT_BUDGET_USD.
    await jobs.setBudget!("exp-big", 100);
    const budgetedRun = await strut.run("budget-wf", {}, { budgetJob: "exp-big" });
    const budgetedVerify = await verifier.verifyRun("budget-wf", budgetedRun.runId, { explicit: true });
    assert.equal(budgetedVerify.evidence, 12, "budgeted job must not be blocked by $10 DEFAULT_BUDGET_USD");
    assert.ok(Math.abs(budgetedVerify.costUsd - 18) < 1e-9, `expected $18.00 verify cost, got ${budgetedVerify.costUsd}`);
    const expBudgetAfter = await jobs.budget!("exp-big");
    assert.ok(expBudgetAfter && Math.abs(expBudgetAfter.spentUsd - 18) < 1e-9, `expected $18 on job ledger, got ${JSON.stringify(expBudgetAfter)}`);

    // 3. The job's budget runs out DURING the pass: $5 left is 4 checks ($6, the
    // 4th starting with $0.50 left), and the other 8 skip with `budget`.
    await jobs.setBudget!("exp-small", 5);
    const smallRun = await strut.run("budget-wf", {}, { budgetJob: "exp-small" });
    assert.equal(smallRun.status, "success");
    const smallVerify = await verifier.verifyRun("budget-wf", smallRun.runId, { explicit: true });
    assert.equal(smallVerify.evidence, 4, "the pass stops when the job's budget is spent");
    assert.equal(smallVerify.checks.filter((c) => "skipped" in c.lastVerify && c.lastVerify.skipped === "budget").length, 8);
    assert.ok(Math.abs(((await jobs.budget!("exp-small"))?.spentUsd ?? 0) - 6) < 1e-9);

    // 3b. What the jobs' budgets paid ($24) never counts toward the subject's
    // daily cap: today's capped spend is the $21 of passes 1 and 1b, so under a
    // $35 day an ordinary pass still runs to its $10 run cap (7 checks, the
    // 7th starting at $30). Counted with them, the day would be at $45.
    process.env["STRUT_VERIFY_BUDGET_USD_PER_DAY"] = "35";
    try {
      const afterRun = await strut.run("budget-wf", {});
      const afterVerify = await verifier.verifyRun("budget-wf", afterRun.runId, { explicit: true });
      assert.equal(afterVerify.evidence, 7, "an eval's spend left the subject's day to everyone else");
    } finally {
      delete process.env["STRUT_VERIFY_BUDGET_USD_PER_DAY"];
    }

    // 4. Lifted CASES_MAX (20) & TRIAL_N_MAX (20) for budgeted jobs vs capped for unbudgeted admin calls.
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "EvalRoot", description: "Eval root Concept", docs: "Follow rule V1." } }]);
    await ws.publishWorkflowByContent(
      "trial-wf",
      [
        "name: trial-wf",
        "steps:",
        "  - id: read",
        "    type: context/concept",
        "    config: { name: EvalRoot, frame: false }",
        "  - id: out",
        "    type: pack",
        '    config: { text: "{{ read.text }}" }',
        "",
      ].join("\n"),
    );

    const c = ok(await trials.addCheck({ concept: "EvalRoot", text: "Follows eval root rule", checks: [{ type: "item3/fast-check", config: { ok: true }, policy: "always" }] }, ADMIN_PAGE));

    const mkCtx = (extra: Partial<StepContext> = {}): StepContext =>
      ({
        runId: "step-run-1",
        path: "step",
        emit: async () => {},
        services: strut.services,
        ...extra,
      }) as unknown as StepContext;

    const adminPageCtx = mkCtx({
      workflow: PAGE_CALL,
      path: PAGE_CALL,
      app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
      actor: "evan",
    });
    const budgetJobCtx = mkCtx({ budgetJob: "exp-cases", actor: "evan" });
    await jobs.setBudget!("exp-cases", 100);

    const twentyFiveCases = Array.from({ length: 25 }, (_, i) => ({
      workflow: "trial-wf",
      input: { prompt: `case-${i}` },
    }));

    // A job with no budget on file is no budgeted job: the knowledge steps are refused it,
    // and the trials capability keeps the caps for it.
    const noBudgetCtx = mkCtx({ budgetJob: "no-budget-job", job: "no-budget-job", actor: "evan" });
    await assert.rejects(() => knowledgeCases.run({ claim: c.id, cases: twentyFiveCases }, noBudgetCtx), /admin's, or a budgeted job's/);
    await assert.rejects(() => knowledgeTrial.run({ claim: c.id, n: 22 }, noBudgetCtx), /admin's, or a budgeted job's/);
    const capped = await trials.trial({ claim: c.id, n: 22, budgetJob: "no-budget-job" });
    assert.ok("error" in capped && /1 to 20/.test(capped.error), "the cap holds for a job with no budget");

    // Unbudgeted admin call: >20 cases refused, n > 20 refused for both trial and test.
    await assert.rejects(
      () => knowledgeCases.run({ claim: c.id, cases: twentyFiveCases }, adminPageCtx),
      /at most 20 cases/,
    );
    ok((await knowledgeCases.run({ claim: c.id, cases: [twentyFiveCases[0]!] }, adminPageCtx)) as { ok: true });
    await assert.rejects(
      () => knowledgeTrial.run({ claim: c.id, n: 21 }, adminPageCtx),
      /1 to 20/,
    );
    await assert.rejects(
      () => knowledgeTest.run({ concept: "EvalRoot", docs: "Follow rule V2.", n: 21 }, adminPageCtx),
      /1 to 20/,
    );

    // Budgeted job: >20 cases (25) succeeds!
    const set25 = (await knowledgeCases.run({ claim: c.id, cases: twentyFiveCases }, budgetJobCtx)) as { ok: true; cases: unknown[] };
    assert.equal(set25.ok, true);
    assert.equal(set25.cases.length, 25, "budgeted job must be able to register >20 cases");

    // Budgeted job: n > 20 (22) succeeds on knowledge/trial (reset to 1 case so 22 samples complete quickly).
    ok((await knowledgeCases.run({ claim: c.id, cases: [twentyFiveCases[0]!] }, budgetJobCtx)) as { ok: true });
    const bigTrial = (await knowledgeTrial.run({ claim: c.id, n: 22 }, budgetJobCtx)) as { ok: true; batch: { total: number } };
    assert.equal(bigTrial.ok, true);
    assert.equal(bigTrial.batch.total, 22, "budgeted job must be able to run n > 20 trial samples");
    await waitTrials("EvalRoot");
    const afterBigTrial = (await trials.checks("EvalRoot"))!;
    assert.equal(afterBigTrial.checks[0]!.samples.length, 22);

    // Budgeted job: n > 20 (21) succeeds on knowledge/test (base already has 22 >= 21, so 21 run on changed side).
    const bigTest = (await knowledgeTest.run({ concept: "EvalRoot", docs: "Follow rule V2.", n: 21 }, budgetJobCtx)) as {
      ok: true;
      test: string;
      batch: { total: number };
    };
    assert.equal(bigTest.ok, true);
    assert.equal(bigTest.batch.total, 21, "budgeted job must be able to run n > 20 test samples");
    await waitTrials("EvalRoot");
    const afterBigTest = (await trials.checks("EvalRoot"))!;
    const testEntry = afterBigTest.tests.find((t) => t.id === bigTest.test)!;
    assert.equal(testEntry.change.samples[c.id]!.length, 21);

    // A budget raises the caps to BUDGETED_MAX, never removes them.
    const tooMany = await trials.trial({ claim: c.id, n: BUDGETED_MAX + 1, budgetJob: "exp-cases" });
    assert.ok("error" in tooMany && /to 100 on a job with budget left/.test(tooMany.error), JSON.stringify(tooMany));
    const manyCases = Array.from({ length: BUDGETED_MAX + 1 }, (_, i) => ({ workflow: "trial-wf", input: { prompt: `many-${i}` } }));
    const tooManyCases = await trials.setCases({ claim: c.id, cases: manyCases, budgetJob: "exp-cases" });
    assert.ok("error" in tooManyCases && /at most 20 cases \(100 on a job with budget left\)/.test(tooManyCases.error), JSON.stringify(tooManyCases));

    // A job whose budget is spent ("exp-small", above) raises nothing, and a
    // batch on it starts no sample: each would be refused, and still leave a run.
    const spentCaps = await trials.trial({ claim: c.id, n: 22, budgetJob: "exp-small" });
    assert.ok("error" in spentCaps && /1 to 20/.test(spentCaps.error), "a spent budget raises no cap");
    const runsBefore = (await strut.store.listRuns("trial-wf")).length;
    const onSpent = ok(await trials.trial({ claim: c.id, n: 3, budgetJob: "exp-small" }));
    assert.equal(onSpent.batch.total, 3);
    await waitTrials("EvalRoot");
    assert.equal((await strut.store.listRuns("trial-wf")).length, runsBefore, "no sample started on a spent budget");
    assert.match((await trials.checks("EvalRoot"))!.problem ?? "", /job_budget_spent: job "exp-small"/);

    // A call with no budget runs a claim's first 20 cases, however many a budgeted job gave it.
    ok((await knowledgeCases.run({ claim: c.id, cases: twentyFiveCases }, budgetJobCtx)) as { ok: true });
    const unbudgeted = ok(await trials.trial({ claim: c.id, n: 1 }));
    assert.equal(unbudgeted.batch.total, CASES_MAX, "the claim's first CASES_MAX cases");
    await waitTrials("EvalRoot");
  });

  it("(b2) runs a trial's samples STRUT_TRIAL_CONCURRENCY at once across the server", async () => {
    // Each run waits until `want` runs are in its step (or a while passes), so
    // the peak reaches the pool's size whenever the pool lets it, and never
    // passes it unless the pool is wrong.
    let inFlight = 0;
    let maxInFlight = 0;
    let want = 0;
    const slow = defineStep({
      type: "item3/slow",
      input: z.any(),
      output: z.any(),
      async run() {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        for (let i = 0; i < 100 && inFlight < want; i++) await sleep(20);
        await sleep(20);
        inFlight--;
        return { text: "done" };
      },
    });
    const fastCheck = defineStep({
      type: "item3/fast-check",
      input: z.any(),
      output: z.any(),
      async run() {
        return { supports: true, content: "fast ok" };
      },
    });
    let booted = false;
    /** One claim with two cases, `n` samples of each: `2n` runs of the slow step. */
    const peakOf = async (setting: string, n: number, expected: number): Promise<number> => {
      process.env["STRUT_TRIAL_CONCURRENCY"] = setting;
      if (booted) {
        await projectionsSettled(backend);
        await strut.close();
        await tb.clear(backend);
      }
      booted = true;
      await boot([slow, fastCheck] as AnyStepDef[]);
      await ws.publishWorkflowByContent(
        "slow-wf",
        ["name: slow-wf", "steps:", "  - id: read", "    type: context/concept", "    config: { name: Paced, frame: false }", "  - id: out", "    type: item3/slow", "    config: {}", ""].join("\n"),
      );
      await backend.nodes.writeMany([{ type: "Concept", data: { name: "Paced", description: "A paced page", docs: "Go slow." } }]);
      const c = ok(await trials.addCheck({ concept: "Paced", text: "Goes slow", checks: [{ type: "item3/fast-check", config: {}, policy: "always" }] }, ADMIN_PAGE));
      ok(await trials.setCases({ claim: c.id, cases: [{ workflow: "slow-wf", input: { a: 1 } }, { workflow: "slow-wf", input: { a: 2 } }] }));
      inFlight = 0;
      maxInFlight = 0;
      want = expected;
      const started = ok(await trials.trial({ claim: c.id, n }));
      assert.equal(started.batch.total, 2 * n);
      await waitTrials("Paced");
      assert.equal((await trials.checks("Paced"))!.checks[0]!.samples.length, 2 * n, "every sample ran and was judged");
      return maxInFlight;
    };

    // Unset, it is DEFAULT_TRIAL_CONCURRENCY (the parse, above): below it and above it here.
    assert.equal(await peakOf("2", 2, 2), 2, "two at once when the setting says 2");
    assert.equal(await peakOf("6", 4, 6), 6, "six at once when it says 6 and eight are waiting");
  });

  it("(c) retains trial job deliverables in artifacts/<runId>/ after close, releases holds, and regrades edited checks with zero solver re-runs", async () => {
    let solverRuns = 0;
    const releasedHolds: string[] = [];

    const writeDeliverables = defineStep({
      type: "item3/write-deliverables",
      input: z.object({ dir: z.string() }),
      output: z.any(),
      async run(cfg, ctx) {
        solverRuns++;
        const j = (ctx.services as unknown as { jobs?: JobsCapability }).jobs;
        if (ctx.job && j) {
          await j.hold(ctx.job, {
            id: `pod-${ctx.job}`,
            kind: "pod",
            label: "trial pod",
            release: { type: "item3/release-pod", input: { pod: `pod-${ctx.job}` } },
          });
        }
        await mkdir(join(cfg.dir, "output"), { recursive: true });
        await mkdir(join(cfg.dir, "_extracted"), { recursive: true });
        await mkdir(join(cfg.dir, "notes"), { recursive: true });
        await writeFile(join(cfg.dir, "output", "memo.md"), "Deliverable contains BETA_DELIVERABLE.", "utf-8");
        await writeFile(join(cfg.dir, "_extracted", "memo.txt"), "Normalized text: EXTRACTED_BETA_TEXT.", "utf-8");
        await writeFile(join(cfg.dir, "notes", "summary.md"), "Declared artifact: DECLARED_SUMMARY_BETA.", "utf-8");
        return {
          text: "Wrote deliverables.",
          artifacts: [{ title: "Summary", path: "notes/summary.md" }],
        };
      },
    });

    const releasePod = defineStep({
      type: "item3/release-pod",
      input: z.object({ pod: z.string() }),
      output: z.any(),
      async run(cfg) {
        releasedHolds.push(cfg.pod);
        return { released: cfg.pod };
      },
    });

    let lastCheckDir: string | undefined;
    let lastWorkFileText: string | undefined;

    const inspectCheck = defineStep({
      type: "item3/inspect-deliverables",
      input: z.object({
        dir: z.string(),
        artifactsDir: z.string().optional(),
        needle: z.string(),
        checkWorkFile: z.boolean().default(false),
      }),
      output: z.any(),
      async run(cfg, ctx) {
        lastCheckDir = cfg.dir;
        const memo = await readFile(join(cfg.dir, "output", "memo.md"), "utf-8");
        const extracted = await readFile(join(cfg.dir, "_extracted", "memo.txt"), "utf-8");
        const declared = await readFile(join(cfg.dir, "notes", "summary.md"), "utf-8");
        let workOk = true;
        if (cfg.checkWorkFile) {
          const work = (ctx.services as unknown as { work?: WorkCapability }).work;
          assert.ok(work, "verifyWork must attach ctx.services.work");
          const listing = await work.read("");
          assert.equal(listing.kind, "folder");
          assert.equal(listing.entries.length, 1, `expected 1 retained work folder, got ${JSON.stringify(listing.entries)}`);
          const folder = listing.entries[0]!.replace(/\/$/, "");
          const read = await work.read(`${folder}/output/memo.md`);
          assert.equal(read.kind, "text");
          lastWorkFileText = read.text;
          workOk = read.text.includes(cfg.needle);
        }
        const okMatch = memo.includes(cfg.needle) && extracted.includes("EXTRACTED_BETA_TEXT") && declared.includes("DECLARED_SUMMARY_BETA") && workOk;
        return { supports: okMatch, content: okMatch ? `matched ${cfg.needle}` : `missing ${cfg.needle}` };
      },
    });

    await boot([writeDeliverables, releasePod, inspectCheck] as AnyStepDef[]);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "DeliverableRule", description: "Deliverable rule", docs: "Produce a thorough memo." } }]);
    await ws.publishWorkflowByContent(
      "job",
      [
        "name: job",
        "steps:",
        "  - id: dir",
        "    type: job/dir",
        "  - id: rule",
        "    type: context/concept",
        "    config: { name: DeliverableRule, frame: false }",
        "  - id: work",
        "    type: item3/write-deliverables",
        '    config: { dir: "{{ dir.path }}" }',
        "",
      ].join("\n"),
    );

    const added = ok(await trials.addCheck({
      concept: "DeliverableRule",
      text: "Deliverable matches the rubric",
      checks: [
        {
          type: "item3/inspect-deliverables",
          name: "rubric-v1",
          config: { dir: "{{ input.dir }}", artifactsDir: "{{ input.artifactsDir }}", needle: "ALPHA_MISSING", checkWorkFile: true },
          policy: "always",
        },
      ],
    }, ADMIN_PAGE));
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "job", input: { prompt: "Draft memo" } }] }));

    ok(await trials.trial({ claim: added.id, n: 1 }));
    await waitTrials("DeliverableRule");

    // 1. Solver ran exactly once, initial check refuted, pod hold released, temporary job directory deleted.
    assert.equal(solverRuns, 1);
    const viewBefore = (await trials.checks("DeliverableRule"))!;
    const sample = viewBefore.checks[0]!.samples[0]!;
    assert.equal(sample.supports, false);
    const summary = (await store.getRunSummary("job", sample.run))!;
    assert.ok(summary.job && summary.job.startsWith("trial-"));
    const sampleJobRoot = jobRoot(dir, summary.job);
    assert.equal(existsSync(sampleJobRoot), false, "temporary trial job directory must be deleted on close");
    assert.equal(existsSync(`${sampleJobRoot}.json`), false, "temporary trial job record must be deleted on close");
    assert.deepEqual(releasedHolds, [`pod-${summary.job}`], "pod hold must be released immediately on close");

    // 2. Deliverables survived in artifacts/<runId>/ and `knowledge/sample` lists them.
    const artifactsCap = fileArtifactsCapability(join(dir, "artifacts"));
    const retained = await artifactsCap.list(sample.run);
    assert.deepEqual(retained, ["_extracted/memo.txt", "notes/summary.md", "output/memo.md"]);
    const expectedArtifactsDir = await artifactsCap.dir(sample.run);

    const adminPageCtx = {
      runId: "sample-read",
      workflow: PAGE_CALL,
      path: PAGE_CALL,
      emit: async () => {},
      services: strut.services,
      app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
      actor: "evan",
    } as unknown as StepContext;
    const openedSample = (await knowledgeSample.run({ workflow: "job", run: sample.run }, adminPageCtx)) as {
      status: string;
      files?: string[];
    };
    assert.equal(openedSample.status, "success");
    assert.deepEqual(openedSample.files, ["_extracted/memo.txt", "notes/summary.md", "output/memo.md"]);

    // 3. Edit the Check and regrade with `verifyRun("job", oldRunId, { explicit: true })` -> zero solver re-runs!
    const listedBefore = ok(await claims.listClaims({ kind: "concept", name: "DeliverableRule" }));
    const oldCheckId = listedBefore.claims[0]!.checks[0]!.id;
    ok(await claims.editCheck(
      oldCheckId,
      {
        name: "rubric-v2",
        config: { dir: "{{ input.dir }}", artifactsDir: "{{ input.artifactsDir }}", needle: "BETA_DELIVERABLE", checkWorkFile: true },
      },
      admin,
    ));

    lastCheckDir = undefined;
    lastWorkFileText = undefined;
    const regraded = await verifier.verifyRun("job", sample.run, { explicit: true });
    assert.equal(regraded.evidence, 1, `expected 1 regraded evidence, got ${JSON.stringify(regraded)}`);
    assert.ok(regraded.checks.some((c) => "ran" in c.lastVerify && c.lastVerify.ran === true));
    assert.equal(lastCheckDir, expectedArtifactsDir, "verifySubject must fall back to artifacts/<runId>/ when job dir is gone");
    assert.match(lastWorkFileText ?? "", /BETA_DELIVERABLE/, "context/work-file must read retained deliverables via filesDirOf fallback");

    const listedAfter = ok(await claims.listClaims({ kind: "concept", name: "DeliverableRule" }));
    assert.equal(listedAfter.claims[0]!.status, "supported", "regraded claim must now be supported");
    assert.equal(solverRuns, 1, "regrading retained trial artifacts must execute ZERO solver re-runs");
  });
});
