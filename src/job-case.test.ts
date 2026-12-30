/**
 * A past job as a test case (src/job-case.ts): the case is the job's first
 * turn and when it was asked, and a run of it sees the server as it was then —
 * its job lookups (`jobsAsOf`, through the runner's trial view), its Recent
 * Work (`asOf`) and its checkouts (git/checkout). The whole loop, a case made
 * and tested on a strut, is in src/graph/trials.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, flow, step, type RunEvent, type StepContext, type StepRegistry } from "./core.js";
import { standardServices } from "./capabilities.js";
import { createJobIndex, type JobIndex, type JobListing, type JobView } from "./job-index.js";
import { caseFromJob, jobsAsOf, pastCut } from "./job-case.js";
import { jobRoot, type JobRecord } from "./jobs.js";
import { nodeFilesCapability, nodeFileStore } from "./node-files.js";
import { runWorkflow } from "./runner.js";
import { MemoryRunStore } from "./store.js";
import { runsAsOf } from "./runs.js";
import graphGet from "./steps/lib/graph/graph-get.js";
import getRun from "./steps/lib/meta/get-run.js";
import checkout from "./steps/lib/git/checkout.js";
import { asOf } from "./steps/lib/context/recent.js";

const CUT = "2026-02-01T00:00:00.000Z";

/** A job index over fixed jobs: what a run's job lookups read. */
function fakeJobs(listed: Array<Pick<JobListing, "job" | "createdAt">>) {
  const byId = new Map(listed.map((j) => [j.job, j]));
  return {
    list: async (opts) => ({
      jobs: listed.filter((j) => !opts?.asOf || j.job === opts.asOf.own || !pastCut(opts.asOf.cut, j.createdAt)).map((j) => ({ ...j }) as JobListing),
    }),
    get: async (job: string) => (byId.has(job) ? ({ ...byId.get(job)! } as unknown as JobView) : null),
    runs: async (job: string) => (byId.has(job) ? [] : null),
    read: async (job: string, path: string) => (byId.has(job) ? ({ path, text: `${job}/${path}` } as never) : null),
    launch: async () => ({ runId: "r" }),
  } satisfies Partial<JobIndex> & { launch: () => Promise<{ runId: string }> };
}

const JOBS = [
  { job: "earlier", createdAt: "2026-01-10T00:00:00.000Z" },
  { job: "untimed" },
  { job: "original", createdAt: CUT },
  { job: "later", createdAt: "2026-03-01T00:00:00.000Z" },
  { job: "trial-b1-own", createdAt: "2026-12-18T00:00:00.000Z" },
  { job: "trial-b1-other", createdAt: "2026-12-18T00:00:00.000Z" },
];

describe("a run with a cut sees the jobs of then", () => {
  it("is past the cut when made at it or after; with no time, before it", () => {
    assert.equal(pastCut(CUT, CUT), true);
    assert.equal(pastCut(CUT, "2026-01-31T23:59:59.999Z"), false);
    assert.equal(pastCut(CUT, undefined), false);
    assert.equal(pastCut(undefined, "2027-01-01T00:00:00.000Z"), false);
  });

  it("lists, gets, reads and runs only jobs made before the cut, and its own", async () => {
    const jobs = jobsAsOf(fakeJobs(JOBS), CUT, "trial-b1-own");
    assert.deepEqual((await jobs.list()).jobs.map((j) => j.job), ["earlier", "untimed", "trial-b1-own"]);
    assert.equal(await jobs.get("original"), null, "the job being tested is not there");
    assert.equal(await jobs.get("trial-b1-other"), null, "nor another test's job");
    assert.equal(await jobs.read("later", "plan.md"), null);
    assert.equal(await jobs.runs("original"), null);
    assert.ok(await jobs.get("trial-b1-own"));
    assert.deepEqual(await jobs.read("earlier", "plan.md"), { path: "plan.md", text: "earlier/plan.md" });
    assert.deepEqual(await jobs.runs("earlier"), []);
    assert.deepEqual(await jobs.launch(), { runId: "r" }, "what else the jobs offer stays");
  });

  it("fills a limited list with jobs of then, however many were made since", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "strut-job-cut-"));
    try {
      const make = async (name: string, at: string) => {
        await mkdir(join(dataDir, "jobs"), { recursive: true });
        await writeFile(`${jobRoot(dataDir, name)}.json`, JSON.stringify({ name, createdAt: at, usedAt: at, ttlDays: 14, repos: {} }));
      };
      for (let i = 0; i < 3; i++) await make(`old-${i}`, `2026-01-1${i}T00:00:00.000Z`);
      for (let i = 0; i < 12; i++) await make(`new-${i}`, `2026-03-${10 + i}T00:00:00.000Z`);
      const index = createJobIndex({ dataDir, store: new MemoryRunStore() });
      assert.equal((await index.list({ limit: 2 })).jobs[0]!.job, "new-11", "with no cut, the newest");
      const jobs = jobsAsOf(index, CUT, "new-5");
      assert.deepEqual((await jobs.list({ limit: 3 })).jobs.map((j) => j.job), ["new-5", "old-2", "old-1"]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("is applied by the runner to a trial with a cut, and to no other run", async () => {
    const look = defineStep({
      type: "look",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const jobs = (ctx.services as { jobs: JobIndex }).jobs;
        return { listed: (await jobs.list()).jobs.map((j) => j.job), original: !!(await jobs.get("original")) };
      },
    });
    const f = flow("look", { input: z.any(), steps: [step("look", "look", {})] });
    const registry = { look } as StepRegistry;
    const services = { jobs: fakeJobs(JOBS) };
    const cut = await runWorkflow(f, {}, registry, { services, job: "trial-b1-own", trial: { case: "c1", claims: [], cut: CUT } });
    assert.equal(cut.status, "success", JSON.stringify(cut.error));
    assert.deepEqual(cut.output, { listed: ["earlier", "untimed", "trial-b1-own"], original: false });
    const plain = await runWorkflow(f, {}, registry, { services, job: "trial-b1-own", trial: { case: "c1", claims: [] } });
    assert.deepEqual(plain.output, { listed: JOBS.map((j) => j.job), original: true });
  });

  it("a trial with no cut is told which sample asks for runs: a listing leaves a trial's out but for its own sample's", async () => {
    const look = defineStep({
      type: "look",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const s = ctx.services as { runs: { list(q: unknown, by?: unknown): Promise<unknown> }; authoring: { listRuns(...a: unknown[]): Promise<unknown>; searchRuns(...a: unknown[]): Promise<unknown> } };
        return { list: await s.runs.list({ workflow: "w" }, { actor: "ann" }), listRuns: await s.authoring.listRuns("w", 5, undefined, true), searchRuns: await s.authoring.searchRuns("w", "x", {}) };
      },
    });
    const f = flow("look", { input: z.any(), steps: [step("look", "look", {})] });
    const services = {
      runs: { list: async (_q: unknown, by?: unknown) => by },
      authoring: { listRuns: async (_n: unknown, _l: unknown, by?: unknown, trials?: unknown) => ({ by, trials }), searchRuns: async (_n: unknown, _p: unknown, _o: unknown, by?: unknown) => by },
    };
    const trial = { case: "c1", claims: [] };
    const asks = { trial, trialJob: "trial-b1-own" };
    const ran = await runWorkflow(f, {}, { look } as StepRegistry, { services, job: "trial-b1-own", trial });
    assert.equal(ran.status, "success", JSON.stringify(ran.error));
    assert.deepEqual(ran.output, { list: { actor: "ann", ...asks }, listRuns: { by: asks, trials: true }, searchRuns: asks });
    // Any other run asks as itself.
    const plain = await runWorkflow(f, {}, { look } as StepRegistry, { services });
    assert.deepEqual(plain.output, { list: { actor: "ann" }, listRuns: { by: undefined, trials: true }, searchRuns: undefined });
  });

  it("hands the run a graph, a Knowledge door and conversations held to it, and refuses what reads past them", async () => {
    const asked: unknown[] = [];
    const services = {
      graph: { kind: "neo4j", namespace: "default", nodes: {}, query: async () => [{ n: 1 }], reader: { withScope: () => ({}) } },
      graphChanges: { read: async () => "every write", push: () => {} },
      history: { settle: async () => {}, sync: async () => {}, git: async () => "a log" },
      knowledge: { asOf: (cut: unknown) => ({ held: cut }) },
      conversations: { list: async (q: unknown) => void asked.push(q), get: async () => null, changed: async () => [], update: async () => "changed", fork: async () => "forked" },
    };
    const look = defineStep({
      type: "look",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const s = ctx.services as unknown as typeof services;
        const said = (p: Promise<unknown>) => p.then((v) => v, (e: Error) => e.message);
        await s.conversations.list({ limit: 3 });
        return { query: await said(s.graph.query()), changes: await said(s.graphChanges.read()), git: await said(s.history.git()), fork: await said(s.conversations.fork()), knowledge: s.knowledge };
      },
    });
    const f = flow("look", { input: z.any(), steps: [step("look", "look", {})] });
    const run = async (trial?: object) => (await runWorkflow(f, {}, { look } as StepRegistry, { services: services as never, ...(trial ? { trial: trial as never } : {}) })).output as Record<string, unknown>;
    const cut = await run({ case: "c1", claims: [], cut: CUT, pages: ["Tone"] });
    assert.match(String(cut["query"]), /raw graph queries are off in a test on a past job/);
    assert.match(String(cut["changes"]), /graph\/changes is off in a test on a past job/);
    assert.match(String(cut["git"]), /history\/read is off in a test on a past job/);
    assert.match(String(cut["fork"]), /changes no conversation/);
    assert.deepEqual(cut["knowledge"], { held: { before: Date.parse(CUT), pages: ["Tone"] } });
    assert.deepEqual(asked, [{ limit: 3, asOf: CUT }]);
    for (const trial of [undefined, { case: "c1", claims: [] }]) {
      const plain = await run(trial);
      // Raw queries are off in every trial (`withEval`), for a reason of their own.
      if (trial) assert.match(String(plain["query"]), /off in an eval's runs/);
      else assert.deepEqual(plain["query"], [{ n: 1 }]);
      assert.deepEqual([plain["changes"], plain["git"], plain["fork"]], ["every write", "a log", "forked"]);
      assert.deepEqual(asked.at(-1), { limit: 3 });
    }
  });

  it("keeps the Recent Work items dated before the cut", () => {
    const items = [
      { name: "old", at: "2026-01-10T00:00:00.000Z" },
      { name: "at the cut", at: CUT },
      { name: "since", at: "2026-02-02T00:00:00.000Z" },
      { name: "undated" },
    ];
    assert.deepEqual(asOf(items, CUT).map((i) => i.name), ["old"]);
    assert.equal(asOf(items, undefined), items);
  });
});

describe("a run with a cut reads the runs of then and its own, and no other strut", () => {
  const at = (t: string) => String(Date.parse(t));
  const [old, original, mine, sibling] = [at("2026-01-10T00:00:00.000Z"), at(CUT), at("2026-12-18T00:00:00.000Z"), at("2026-12-18T00:00:01.000Z")];
  const trial = { case: "c1", claims: [], cut: CUT };
  const by = { trial, trialJob: "trial-b1-aa" };
  const filled = async () => {
    const store = new MemoryRunStore();
    const start = (runId: string, more: object = {}, ts = new Date(Number(runId)).toISOString()) => store.append("job", runId, { type: "run.start", runId, workflow: "job", ts, ...more } as never);
    await start(old);
    await start(original);
    // Told by the trial's case and the job: another sample's run, and this job's in another case, are not its own.
    await start(mine, { trial, job: "trial-b1-aa" });
    await start(sibling, { trial, job: "trial-b1-bb" });
    await start("another", { trial: { ...trial, case: "c2" }, job: "trial-b1-aa" }, CUT);
    await start("undated", {}, CUT);
    return store;
  };

  it("by the store the reads are built on: one it may not see answers as one that is not there", async () => {
    const store = await filled();
    const held = runsAsOf(store, by);
    assert.deepEqual((await held.listRuns("job")).sort(), [mine, old].sort());
    for (const id of [original, sibling, "another", "undated"]) assert.deepEqual([await held.getRunSummary("job", id), await held.getRunEvents("job", id), await held.getRunStart("job", id)], [null, [], null]);
    assert.equal((await held.getRunEvents("job", mine)).length, 1);
    assert.equal(runsAsOf(store, { trial: { case: "c1", claims: [] } }), store, "a trial with no cut reads them all");
  });

  it("one launched before the cut is as it was then: its events up to it, and no summary when it ended since", async () => {
    const store = await filled();
    const log = (runId: string, ts: string, more: object) => store.append("job", runId, { type: "step.end", path: "job/result", ts, ...more } as never);
    const end = (runId: string, finishedAt: string) => store.finalize("job", runId, { runId, workflow: "job", status: "success", startedAt: finishedAt, finishedAt, durationMs: 1 } as never);
    await log(old, "2026-01-31T23:59:59.999Z", { output: "before" });
    await log(old, CUT, { output: "at the cut" });
    await log(old, "2026-02-03T00:00:00.000Z", { output: "after" });
    await end(old, "2026-02-03T00:00:00.000Z");
    await log(mine, "2026-12-18T00:00:02.000Z", { output: "its own" });
    await end(mine, "2026-12-18T00:00:03.000Z");
    const done = at("2026-01-11T00:00:00.000Z");
    await store.append("job", done, { type: "run.start", runId: done, workflow: "job", ts: "2026-01-11T00:00:00.000Z" } as never);
    await end(done, "2026-01-12T00:00:00.000Z");
    const held = runsAsOf(store, by);
    const said = async (runId: string) => (await held.getRunEvents("job", runId)).map((e) => (e as { output?: unknown }).output ?? e.type);
    assert.deepEqual([await said(old), await held.getRunSummary("job", old)], [["run.start", "before"], null]);
    assert.deepEqual([await said(mine), !!(await held.getRunSummary("job", mine))], [["run.start", "its own"], true], "its own, whole");
    assert.ok(await held.getRunSummary("job", done), "one that had ended by then");
  });

  it("is what the runner hands a trial with a cut: the run reads asked as it, another strut's refused with the reason", async () => {
    const asked: unknown[] = [];
    const note = (name: string) => async (...args: unknown[]) => void asked.push([name, ...args]);
    const services = {
      authoring: { listRuns: note("listRuns"), getRun: note("getRun"), searchRuns: note("searchRuns"), runStep: note("runStep"), runWorkflow: note("runWorkflow") },
      runs: { get: note("get") },
      peers: { list: async () => [{ id: "acme" }], fetch: async () => new Response("{}") },
    };
    const look = defineStep({
      type: "look",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const s = ctx.services as unknown as typeof services;
        await s.authoring.listRuns("job", 5);
        await s.authoring.getRun("job", "r1", {});
        await s.authoring.searchRuns("job", "cake", {});
        await s.runs.get({ workflow: "job", runId: "r1" }, { actor: "ann" });
        const tried = (step: { run(cfg: never, ctx: never): Promise<unknown> }, cfg: object) => step.run({ peer: "acme", ...cfg } as never, ctx as never).then((v) => JSON.stringify(v), (e: Error) => e.message);
        return { peers: await s.peers.list(), node: await tried(graphGet, { node_type: "Concept", name: "Tone" }), run: await tried(getRun, { name: "job", runId: "r1" }) };
      },
    });
    const f = flow("look", { input: z.any(), steps: [step("look", "look", {})] });
    const run = async (t?: object) => (await runWorkflow(f, {}, { look } as StepRegistry, { services: services as never, ...(t ? { trial: t as never, job: "trial-b1-aa" } : {}) })).output as Record<string, string>;
    const out = await run(trial);
    assert.deepEqual(asked, [["listRuns", "job", 5, by, undefined], ["getRun", "job", "r1", {}, by], ["searchRuns", "job", "cake", {}, by], ["get", { workflow: "job", runId: "r1" }, { actor: "ann", ...by }]]);
    for (const said of [out["node"], out["run"]]) assert.match(said!, /reading another strut \(`peer`\) is off in a test on a past job: .*without `peer`/);
    assert.deepEqual(out["peers"], [{ id: "acme" }]);
    asked.length = 0;
    assert.doesNotMatch(JSON.stringify(await run()), /past job/);
    assert.deepEqual(asked[0], ["listRuns", "job", 5]);
  });
});

describe("a run that replays a past job publishes nothing", () => {
  const REFUSED = /this run is a test of a past job, so nothing is written or published\..*Say in your reply what you would have written or published/;
  const OWN = "trial-b1-aa";
  const cut = { case: "c1", claims: [], cut: CUT };

  /** Every door as a fake, noting what reaches it. */
  function setup() {
    const reached: string[] = [];
    const part = (names: string) => Object.fromEntries(names.split(" ").map((n) => [n, async () => (reached.push(n), { ok: true })]));
    const claims = (job: string) => ({ claims: [{ id: `claim-${job}`, checks: [{ id: `check-${job}` }] }] });
    const services = {
      authoring: {
        ...part("getWorkflow listSteps publishWorkflow editWorkflow createStep editStep setActiveVersion setWorkflowCategory verifyRun resumeRun controlRun verifyJob addClaim attachClaim detachClaim editClaim retireClaim addCheck editCheck retireCheck addEvidence publishLater"),
        listClaims: async (s: { kind: string; name: string }) => claims(s.name),
      },
      apps: { ...part("list publish promote setLive pin delete grant revoke compact preview publishLater"), getDir: async (dir: string) => ({ manifest: dir.endsWith("graph") ? { data: { graph: {} } } : {} }) },
      branches: part("list create drop land"),
      conceptSources: part("fromGit edit"),
      trials: part("checks trial test use addCheck setCases"),
      nodeClaims: part("addClaim verify attach remove list"),
      nodeFiles: nodeFilesCapability(nodeFileStore("/none")),
    };
    return { reached, services };
  }
  /** What a run answers for `calls`, `[door, method, ...args]` each. */
  async function run(services: object, calls: unknown[][], trial?: object, store = new MemoryRunStore()): Promise<string[]> {
    const ask = defineStep({
      type: "ask",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const bag = ctx.services as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>;
        return Promise.all(calls.map(([door, method, ...args]) => bag[door as string]![method as string]!(...args).then((v) => JSON.stringify(v), (e: Error) => e.message)));
      },
    });
    const f = flow("ask", { input: z.any(), steps: [step("ask", "ask", {})] });
    return (await runWorkflow(f, {}, { ask } as StepRegistry, { services: services as never, store, job: OWN, ...(trial ? { trial: trial as never } : {}) })).output as string[];
  }

  const PUBLISH: string[][] = [
    ...["publishWorkflow", "editWorkflow", "createStep", "editStep", "setActiveVersion", "setWorkflowCategory", "attachClaim", "detachClaim", "publishLater"].map((m) => ["authoring", m]),
    ...["publish", "promote", "setLive", "pin", "delete", "grant", "revoke", "compact", "publishLater"].map((m) => ["apps", m]),
    ...["create", "drop", "land"].map((m) => ["branches", m]),
    ["conceptSources", "edit"],
    ...["trial", "test", "use", "addCheck", "setCases"].map((m) => ["trials", m]),
    ...["addClaim", "verify", "attach", "remove"].map((m) => ["nodeClaims", m]),
  ];

  it("every door that makes something live is refused, one added later too, saying why; what it reads is not", async () => {
    const { reached, services } = setup();
    for (const said of await run(services, PUBLISH, cut)) assert.match(said, REFUSED);
    assert.match((await run(services, [["nodeClaims", "list"]], cut))[0]!, /node\/claims is off in a test on a past job: .*this would show what came after/);
    assert.deepEqual(reached, []);
    await run(services, [["authoring", "getWorkflow"], ["authoring", "listSteps"], ["apps", "list"], ["branches", "list"], ["conceptSources", "fromGit"], ["trials", "checks"]], cut);
    assert.deepEqual(reached, ["getWorkflow", "listSteps", "list", "list", "fromGit", "checks"]);
  });

  it("lands in an ordinary run, and in a test that is not of a past job", async () => {
    for (const trial of [undefined, { case: "c1", claims: [] }]) {
      const { reached, services } = setup();
      assert.ok((await run(services, PUBLISH, trial)).every((said) => said === '{"ok":true}'));
      assert.deepEqual(reached, PUBLISH.map(([, m]) => m));
    }
  });

  it("its own job's claims and its own sample's runs are its to change, and nobody else's", async () => {
    const { reached, services } = setup();
    const store = new MemoryRunStore();
    for (const [runId, trial, job] of [["r-own", cut, OWN], ["r-sibling", cut, "trial-b1-bb"], ["r-live", undefined, "original"]] as const) {
      await store.append("job", runId, { type: "run.start", runId, workflow: "job", ts: CUT, job, ...(trial ? { trial } : {}) } as never);
    }
    const about = (job: string, runId: string) => [
      ["authoring", "addClaim", { subjects: [{ kind: "job", name: job }], text: "It shows." }],
      ["authoring", "editClaim", `claim-${job}`, "It shows."],
      ["authoring", "retireClaim", `claim-${job}`],
      ["authoring", "addCheck", `claim-${job}`, {}],
      ["authoring", "editCheck", `check-${job}`, {}],
      ["authoring", "retireCheck", `check-${job}`],
      ["authoring", "addEvidence", { claim: `claim-${job}` }],
      ["authoring", "verifyJob", job],
      ...["verifyRun", "resumeRun", "controlRun"].map((m) => ["authoring", m, "job", runId]),
    ];
    const own = about(OWN, "r-own");
    assert.ok((await run(services, own, cut, store)).every((said) => said === '{"ok":true}'));
    assert.deepEqual(reached.sort(), own.map(([, m]) => m as string).sort());
    reached.length = 0;
    const others = [...about("original", "r-live"), ...about("trial-b1-bb", "r-sibling"), ["authoring", "addClaim", { subjects: [{ kind: "job", name: OWN }, { kind: "workflow", name: "job" }], text: "Both." }]];
    for (const said of await run(services, others, cut, store)) assert.match(said, REFUSED);
    assert.deepEqual(reached, []);
  });

  it("an app is looked at, but not one whose look would make its types; a file on a node is not written", async () => {
    const { reached, services } = setup();
    const [plain, keeps, file] = await run(services, [["apps", "preview", "/none/plain"], ["apps", "preview", "/none/graph"], ["nodeFiles", "write", "n1", { "a.txt": "hi" }]], cut);
    assert.equal(plain, '{"ok":true}');
    assert.match(keeps!, REFUSED);
    assert.match(file!, REFUSED);
    assert.deepEqual(reached, ["preview"]);
  });
});

describe("a past job as a case", () => {
  let dataDir = "";
  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "strut-job-case-"));
  });
  after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const writeJob = async (id: string, rec: Partial<JobRecord>) => {
    await mkdir(join(dataDir, "jobs"), { recursive: true });
    await writeFile(`${jobRoot(dataDir, id)}.json`, JSON.stringify({ name: id, repos: {}, ...rec }));
  };
  const events = new Map<string, RunEvent[]>();
  const getRunEvents = async (_workflow: string, runId: string) => events.get(runId) ?? [];

  it("is its first turn's workflow and request, without the job's own thread, as of when it was asked, with the pages that turn read", async () => {
    await writeJob("plan-1", {
      createdAt: "2026-02-01T10:00:05.000Z",
      runs: [
        { workflow: "job", runId: "r-first", at: "2026-02-01T10:00:05.000Z" },
        { workflow: "job", runId: "r-second", at: "2026-02-02T09:00:00.000Z" },
      ],
    });
    events.set("r-first", [
      { type: "run.start", ts: "2026-02-01T10:00:04.000Z", input: { prompt: "Plan a cake order form.", kind: "Plan", session: "plan-1", cwd: "/somewhere", repos: ["https://github.com/acme/shop"] } } as unknown as RunEvent,
      // Given the root, opened the kind's page twice, opened another strut's page: one each, never the peer's.
      ...[
        ["context/concept", "Job", {}],
        ["tool:graph_graph_get", "Plan", {}],
        ["tool:graph_graph_get", "Plan", {}],
        ["tool:graph_graph_get", "Pricing", { peer: "acme" }],
        // Listed beside one it opened; and one it wrote, then read back: neither is what it was told.
        ["tool:graph_graph_neighbors", "Brief", {}],
        ["graph/create-node", "Order Form", {}],
        ["tool:graph_graph_get", "Order Form", {}],
        // One with no name to read it by.
        ["tool:graph_graph_get", "", {}],
      ].map(([stepType, name, more], i) =>
        ({ type: "step.end", path: `job/${i}`, stepType, ts: "2026-02-01T10:00:06.000Z", nodes: [{ ref_id: `c-${name}`, node_type: "Concept", name, ...(more as object) }] }) as unknown as RunEvent,
      ),
    ]);
    assert.deepEqual(await caseFromJob({ dataDir, getRunEvents }, "plan-1"), {
      workflow: "job",
      input: { prompt: "Plan a cake order form.", kind: "Plan", repos: ["https://github.com/acme/shop"] },
      cut: "2026-02-01T10:00:04.000Z",
      pages: ["Job", "Plan", "Brief", "Order Form", "c-"],
      read: ["Job", "Plan"],
    });
  });

  let n = 0;
  /** A step that reported these pages. */
  const end = (stepType: string, ...names: string[]) =>
    ({ type: "step.end", path: `job/${n++}`, stepType, ts: "2026-02-01T10:00:06.000Z", nodes: names.map((name) => ({ ref_id: `c-${name}`, node_type: "Concept", name })) }) as unknown as RunEvent;
  /** The case kept from a job whose first turn's log is `first`, and the runs it started, each by the one before. */
  const keep = async (id: string, first: RunEvent[], started: Record<string, RunEvent[]> = {}) => {
    const run = (runId: string, parentRunId?: string) => ({ workflow: parentRunId ? "helper" : "job", runId, at: "2026-02-01T10:00:05.000Z", ...(parentRunId ? { parentRunId } : {}) });
    const ids = Object.keys(started);
    await writeJob(id, { createdAt: "2026-02-01T10:00:05.000Z", runs: [run(`${id}-r`), ...ids.map((r, i) => run(r, i ? ids[i - 1]! : `${id}-r`))] });
    events.set(`${id}-r`, [{ type: "run.start", ts: "2026-02-01T10:00:04.000Z", input: { prompt: "Plan it." } } as unknown as RunEvent, ...first]);
    for (const [r, log] of Object.entries(started)) events.set(r, log);
    const c = (await caseFromJob({ dataDir, getRunEvents }, id)) as { pages: string[]; read: string[] };
    return { pages: c.pages, read: c.read };
  };

  it("says as read only what the turn itself was handed or opened: nothing a run it started touched, and no page the job wrote", async () => {
    // What a run it started touched comes on the launching step: read, written or listed there, none is the turn's own.
    const started = end("tool:meta_run_workflow", "The Answer", "Opened There", "Rules");
    assert.deepEqual(
      await keep("starts", [end("context/concept", "Rules"), started, end("tool:graph_graph_get", "The Answer"), end("tool:graph_graph_get", "Opened There")], {
        "helper-1": [end("graph/graph-get", "Opened There")],
        // A run that run started, in turn.
        "helper-2": [end("graph/create-node", "The Answer")],
      }),
      { pages: ["Rules", "The Answer", "Opened There"], read: ["Rules", "Opened There"] },
    );
    // Its log gone, what it wrote cannot be told: none it passed on is.
    assert.deepEqual((await keep("gone", [end("context/concept", "Guide"), started, end("tool:graph_graph_get", "The Answer")], { "helper-3": [] })).read, ["Guide"]);
    // Opened first and changed later is a page the job wrote too: today's words are its work.
    assert.deepEqual((await keep("edits", [end("graph/graph-get-batched", "Rules", "Draft"), end("tool:graph_edit_node", "Draft")])).read, ["Rules"]);
  });

  it("of the memory a turn was given, says as read the root alone: a page picked for it that is gone since must not refuse the replay", async () => {
    // `context/memory` reports its root first, then the pages picked whole.
    const memory = end("context/memory", "Organization", "Refunds", "Shipping");
    assert.deepEqual(await keep("memory", [end("context/concept", "Job"), memory]), { pages: ["Job", "Organization", "Refunds", "Shipping"], read: ["Job", "Organization"] });
    // One it then opened itself is read like any other, a run with no log left beside it or not.
    const opened = [memory, end("tool:graph_graph_get", "Refunds")];
    assert.deepEqual((await keep("memory-opened", opened)).read, ["Organization", "Refunds"]);
    assert.deepEqual((await keep("memory-gone", opened, { "helper-4": [] })).read, ["Organization", "Refunds"]);
    // The root is a page like any other when the job wrote it, and nothing is read of a server with none.
    assert.deepEqual((await keep("memory-wrote", [memory, end("tool:graph_edit_node", "Organization")])).read, []);
    assert.deepEqual((await keep("memory-none", [end("context/concept", "Job"), end("context/memory")])).read, ["Job"]);
    // What `context/pages` hands a turn is how its work is done: read, each of them, as the kind's page is.
    assert.deepEqual((await keep("pages", [memory, end("context/pages", "Browser", "App")])).read, ["Organization", "Browser", "App"]);
  });

  it("is none for a job that is not there, never ran, or whose turn has no request", async () => {
    assert.deepEqual(await caseFromJob({ dataDir, getRunEvents }, "nope"), { error: 'no job "nope"' });
    await writeJob("idle", { createdAt: CUT });
    assert.match((await caseFromJob({ dataDir, getRunEvents }, "idle") as { error: string }).error, /no turn to test/);
    await writeJob("quiet", { createdAt: CUT, runs: [{ workflow: "job", runId: "r-quiet", at: CUT }] });
    assert.match((await caseFromJob({ dataDir, getRunEvents }, "quiet") as { error: string }).error, /no request to test/);
  });
});

// ── git/checkout as of the cut, against a real repository ──────────────────

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
function sh(args: string[], cwd: string, at?: string): string {
  const env = at ? { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : process.env;
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("git/checkout in a run with a cut", () => {
  let root = "";
  let origin = "";
  const sha: Record<string, string> = {};
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-cut-git-"));
    origin = join(root, "origin");
    await mkdir(origin, { recursive: true });
    const commit = async (file: string, at: string) => {
      await writeFile(join(origin, file), `${file}\n`);
      sh(["add", "-A"], origin);
      sh(["commit", "-q", "-m", file], origin, at);
      return sh(["rev-parse", "HEAD"], origin);
    };
    sh(["init", "-q", "-b", "main"], origin);
    sha["one"] = await commit("one.txt", "2026-01-01T00:00:00Z");
    // A branch committed before the cut and merged after it: not main's then.
    sh(["switch", "-q", "-c", "side"], origin);
    sha["side"] = await commit("side.txt", "2026-01-15T00:00:00Z");
    sh(["switch", "-q", "main"], origin);
    sha["two"] = await commit("two.txt", "2026-02-10T00:00:00Z");
    sh(["merge", "-q", "--no-ff", "-m", "merge side", "side"], origin, "2026-02-12T00:00:00Z");
    // What the job being tested pushed, after it was asked.
    sh(["switch", "-q", "-c", "original"], origin);
    await commit("original.txt", "2026-02-05T00:00:00Z");
    sh(["switch", "-q", "main"], origin);
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** What the working copy holds while the run still has it. */
  const inspect = defineStep({
    type: "inspect",
    input: z.object({ path: z.string() }),
    output: z.any(),
    async run(cfg) {
      return {
        head: sh(["rev-parse", "HEAD"], cfg.path),
        refs: sh(["for-each-ref", "--format=%(refname)"], cfg.path).split("\n").filter(Boolean),
        remotes: sh(["remote"], cfg.path),
        log: sh(["log", "--format=%s"], cfg.path).split("\n"),
      };
    },
  });
  const run = (config: Record<string, unknown>, cut?: string) =>
    runWorkflow(
      flow("co", { input: z.any(), steps: [step("checkout", "git/checkout", { repo: `file://${origin}`, ...config }), step("inspect", "inspect", { path: "{{ checkout.path }}" })] }),
      {},
      { "git/checkout": checkout, inspect } as StepRegistry,
      { services: standardServices({ secretsSource: {}, dataDir: join(root, "data") }), trial: { case: "c1", claims: [], ...(cut ? { cut } : {}) } },
    );

  it("is the default branch as it was then, with no other branch and no remote", async () => {
    const res = await run({}, CUT);
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.deepEqual(res.output, { head: sha["one"], refs: ["refs/heads/main"], remotes: "", log: ["one.txt"] });
  });

  it("takes a commit on that branch by then, and nothing else", async () => {
    assert.equal(((await run({ ref: sha["one"] }, CUT)).output as { head: string }).head, sha["one"]);
    for (const ref of ["original", sha["side"]!, sha["two"]!]) {
      const res = await run({ ref }, CUT);
      assert.equal(res.status, "error");
      assert.match(res.error?.message ?? "", /not found in .* as of 2026-02-01/);
    }
  });

  it("is today's default branch without a cut", async () => {
    const res = await run({});
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.match((res.output as { log: string[] }).log[0]!, /merge side/);
  });
});
