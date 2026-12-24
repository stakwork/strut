/**
 * A test on a past job (`RunTrial.cut`, src/job-case.ts) on a server that
 * keeps everything a run can leave behind: its memory, the errors, the
 * versions, the use, and the dream that reads them. It leaves none of it, and
 * is told of nothing made after the job it repeats. The same work live leaves
 * all of it, and the dream reads it. The one thing a test does leave is the
 * node of the job it ran as, which is no work done here: the dream passes it over.
 */
import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { manifestSchema } from "../apps/manifest.js";
import { defineStep } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { jobRoot, jobsCapability, trialJobId } from "../jobs.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { createUsagePass } from "../usage.js";
import type { GraphBackend } from "./backend.js";
import { errorsSettled } from "./errors.js";
import { findNodes } from "./find.js";
import { projectionsSettled } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { anyNode, testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const tb of testBackends()) describe(`a test on a past job leaves nothing behind, on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let dir = "";
  let strut: Strut;
  const store = new MemoryRunStore();
  const prompts: string[] = [];
  const KEYS = ["STRUT_API_KEY", "GOOGLE_API_KEY", "TYPESAFE_AI_API_KEY", "STRUT_MOTHERSHIP_REQUIRED"];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

  /** Stands in for the `agent` step: what it was asked. */
  const agent = defineStep({
    type: "agent",
    input: z.object({ prompt: z.string() }).passthrough(),
    output: z.any(),
    async run(cfg) {
      prompts.push(cfg.prompt);
      return { result: "ok", object: { text: "ok", artifacts: [], lessons: [], stuck: [] }, steps: 1, usage: {}, cost: 0 };
    },
  });

  before(async () => {
    for (const k of KEYS) delete process.env[k];
    b = await tb.open();
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    b.schemas.invalidate();
    dir = await mkdtemp(join(tmpdir(), "strut-past-job-"));
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(b, { materializeDir: join(dir, "steps") }),
      store,
      dataDir: dir,
      registry: await createRegistry([agent]),
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, history: false,
      job: false, builder: false, orchestrator: {}, views: false, jamie: false, knowledge: false, earnings: false,
      browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
      concepts: { organization: true, claims: false },
    });
  });
  after(async () => {
    for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    await projectionsSettled(b);
    await strut?.close();
    await tb.close(b);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const usage = () => createUsagePass({ backend: b, workspace: strut.workspace, store, monitor: strut.appMonitor, isTestPerson: () => false }).run();
  /** A run to its end, with all that follows one. */
  async function run(workflow: string, input: object, opts: object) {
    const r = await strut.run(workflow, input, opts);
    await projectionsSettled(b);
    await errorsSettled(b);
    return r;
  }
  const TYPES = ["Concept", "Claim", "Evidence", "Error", "Usage", "Person", "StrutApp", "StrutWorkflow", "StrutAppVersion", "StrutWorkflowVersion", "StrutStepVersion", "StrutArtifact", "StrutProposal"];
  /** What a workflow's own node counts: its runs, a test's among them. */
  const COUNTS = ["usage_count", "usage_count_30d", "success_count", "error_count", "last_run_at", "last_run_status", "updated_at"];
  /** All the graph holds but jobs and the logs of what ran, each as it is with
   *  its links, and the files that are the dream's marks and the app's use. */
  async function kept() {
    await usage();
    const nodes = (await Promise.all(TYPES.map(async (node_type) => (await b.schemas.schema(node_type)) ? (await findNodes(b, { node_type, limit: 500 })).nodes : []))).flat();
    const d = b.dialect;
    const refs = nodes.map((n) => n.ref_id);
    const links = await b.query(`MATCH ${anyNode(b, "a")}-[r]->${anyNode(b, "e")} WHERE a.ref_id IN $refs AND e.ref_id IN $refs RETURN a.ref_id AS a, ${d.kind === "ladybug" ? "label" : "type"}(r) AS edge, e.ref_id AS e`, { refs });
    const files: Record<string, string> = {};
    for (const at of [join(dir, "dream"), join(dir, "apps", "desk", ".usage")]) for (const f of (await readdir(at).catch(() => [] as string[])).sort()) files[f] = await readFile(join(at, f), "utf8");
    return {
      nodes: nodes.map((n) => [n.node_type, n.ref_id, JSON.stringify(Object.entries(n.properties).filter(([k]) => n.node_type !== "StrutWorkflow" || !COUNTS.includes(k)).sort())].join(" ")).sort(),
      links: links.map((l) => [l["a"], l["edge"], l["e"]].join(" ")).sort(),
      files,
    };
  }
  const errors = async () => (await findNodes(b, { node_type: "Error", limit: 50 })).nodes;
  const flows = async () => (await strut.workspace.listWorkflows()).map((w) => w.name);
  /** What the assistant, and then the dream, was handed. */
  const handed = (mark: string) => prompts.findLast((p) => p.includes(mark)) ?? "";
  const concept = (name: string, description: string) => b.nodes.write({ type: "Concept", data: { name, description, docs: description } });

  it("no version, error, use or lesson; the same work live leaves each, and the dream reads it", async () => {
    // Before the past job: an app somebody opened, a goal, and a workflow a job made that broke.
    const gate = `name: fragile\nsteps:\n  - id: gate\n    type: exec\n    config: { cmd: test, args: ["!", "-e", ${JSON.stringify(join(dir, "broken"))}] }\n`;
    const making = (name: string, yaml: string) => ({ name: "making", input: z.any(), steps: [{ id: "flow", type: "meta/publish-workflow", config: { name, yaml } }] }) as never;
    await strut.workspace.publishApp("desk", "h1", manifestSchema.parse({ title: "Desk", description: "Where orders are paid" }));
    strut.appMonitor.opened({ app: "desk", from: "member", viewer: "ada" });
    const goals = (await b.reader.namesLike("Concept", "Goals", 5)).find((n) => n.name === "Goals")!.ref_id;
    const goal = await concept("Orders are paid in one step", "Paying takes one step.");
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: goals, target_ref_id: goal.ref_id });
    await mkdir(jobRoot(dir, "job-1"), { recursive: true });
    await jobsCapability(dir).recordRun("job-1", { workflow: "making", runId: "r-0", actor: "ada" });
    assert.equal((await strut.run(making("fragile", gate), {}, { actor: "ada", job: "job-1" })).status, "success");
    await writeFile(join(dir, "broken"), "");
    await run("fragile", {}, { actor: "ada" });
    assert.equal((await errors()).length, 1);
    await sleep(10);
    const cut = new Date().toISOString();
    await sleep(10);
    // And one goal set after it.
    const later = await concept("Refunds take a day", "A refund takes a day.");
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: goals, target_ref_id: later.ref_id });

    const was = await kept();
    assert.ok(was.nodes.some((n) => n.startsWith("Usage ")) && Object.keys(was.files).length === 1, "there is a use to leave alone");
    const replay = { trial: { case: "c", claims: [], cut }, job: trialJobId("t0123456789"), actor: "ada" };
    /** What the past job's turns would do: talk, break, work, publish, and dream. */
    const work = async (opts: object) => {
      const said = await run("orchestrator", { prompt: "hello", session: "s-1" }, opts);
      const broke = await run("fragile", {}, opts);
      await rm(join(dir, "broken"), { force: true });
      const worked = await run("fragile", {}, opts);
      await writeFile(join(dir, "broken"), "");
      const made = await run(making("made-again", "name: x\nsteps:\n  - id: s\n    type: log\n    config: { message: hi }\n") as never, {}, opts);
      const dreamt = await run("dream", {}, opts);
      return [said, broke, worked, made, dreamt].map((r) => r.status).concat(JSON.stringify(dreamt.error ?? ""));
    };
    const [said, broke, worked, , dreamt, why] = await work(replay);
    assert.deepEqual([said, broke, worked, dreamt], ["success", "error", "success", "error"]);
    assert.match(why!, /dream\/root/);
    assert.equal(handed("THE TREE YOU TEND"), "", "no dream reached a model");
    const memory = handed('Under "Organization":');
    assert.ok(memory.includes("Orders are paid in one step"), memory);
    assert.ok(!memory.includes("Refunds take a day"), "a goal set since");
    assert.ok(!(await flows()).includes("made-again"));
    assert.deepEqual(await kept(), was);

    // Live, the same leaves each, and the dream is told of it once it has settled.
    const live = await work({ actor: "ada", job: "job-1" });
    assert.deepEqual(live.slice(0, 5), ["success", "error", "success", "success", "success"], live[5]);
    assert.ok((await flows()).includes("made-again"));
    assert.equal(Number((await errors())[0]!.properties["seen_count"]), 2);
    const marks = Object.keys((await kept()).files);
    assert.ok(marks.includes("organization.json"), marks.join());
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
    try {
      await run("dream", {}, { actor: "ada" });
    } finally {
      mock.timers.reset();
    }
    const read = handed("THE TREE YOU TEND");
    assert.match(read, /\[job "job-1" · changed /);
    assert.doesNotMatch(read, /trial-/, "the job a test ran as is no work");
    assert.match(read, /\[error ".+" · changed /);
    assert.match(read, /job "[^"]*" \(ref [^)]+\) CAUSED this/);
    assert.doesNotMatch(read, /\[(?:app|workflow|step) version |PUBLISHED/, "a version is no news of its own");
  });
});
