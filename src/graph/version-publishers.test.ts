/**
 * Every published version records the job and the run that made it
 * (`PublishOptions.job`), and the graph links the job and the person to it
 * (`PUBLISHED`): a workflow, a step and an app published by the steps of a
 * job's run, through a whole strut. The stores' own rules are in the
 * conformance suite (src/test-util/workspace-conformance.ts).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import type { AuthoringCapability } from "../authoring.js";
import { jobRoot } from "../jobs.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import type { GraphBackend } from "./backend.js";
import { anyNode, testBackends } from "./test-util.js";
import { seedStrutDomain } from "./schema-seed.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

const KEY = "publishers-key";
/** zod by its path, not `import "strut"`: the temp workspace is outside the package tree. */
const STEP = `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
export default { type: "made/step", description: "made", input: z.object({}), output: z.any(), run: async () => 1 };
`;
const FLOW = `name: made-flow\nsteps:\n  - id: say\n    type: log\n    config: { message: hi }\n`;
const APP = { "app.yaml": "title: Made\ngrants: {}\n", "src/App.tsx": 'export default function App() { return <p className="p-2">hi</p>; }\n' };
/** Publishes one of each, as an agent's tools would from a job's run. */
const MAKER = {
  steps: [
    { id: "flow", type: "meta/publish-workflow", config: { name: "made-flow", yaml: FLOW } },
    { id: "step", type: "meta/create-step", config: { name: "made/step", code: STEP } },
    { id: "app", type: "app/publish", config: { name: "made-app", path: "app" } },
  ],
};
/** The same workflow content again, from another job. */
const REMAKER = { steps: [{ id: "flow", type: "meta/publish-workflow", config: { name: "made-flow", yaml: FLOW } }] };

for (const tb of testBackends()) {
  describe(`who and what published a version, on ${tb.name}`, { skip: tb.skip }, () => {
    let backend: GraphBackend;
    let root: string;
    let strut: Strut;
    let ws: GraphWorkspaceStore;
    let runId: string;
    let savedKey: string | undefined;

    const auth = { authorization: `Bearer ${KEY}` };
    const post = async (path: string, body: unknown, actor: string) => {
      const res = await strut.app.request(path, { method: "POST", headers: { ...auth, "content-type": "application/json", "x-strut-actor": actor }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const get = async (path: string) => (await (await strut.app.request(path, { headers: auth })).json()) as any;
    /** A run of `workflow` under `job`, to its end. */
    const run = async (workflow: string, job: string, actor: string): Promise<string> => {
      const launched = await post(`/workflows/${workflow}/run`, { job, input: {} }, actor);
      assert.equal(launched.status, 202, JSON.stringify(launched.json));
      const id = launched.json["runId"] as string;
      for (let i = 0; i < 1200; i++) {
        const r = await get(`/workflows/${workflow}/runs/${id}`);
        if (r.status === "success") return id;
        assert.ok(!["error", "cancelled"].includes(r.status), JSON.stringify(r));
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("the run never ended");
    };
    /** `PUBLISHED`, each as [who or what, the version's name]. */
    const published = async () =>
      (await backend.query(`MATCH ${anyNode(backend, "a")}-[:PUBLISHED]->${anyNode(backend, "v")} RETURN coalesce(a.job_id, a.actor) AS by, coalesce(v.name, v.step_type) AS name`))
        .map((r) => `${r["by"]} ${r["name"]}`)
        .sort();

    before(async () => {
      savedKey = process.env["STRUT_API_KEY"];
      process.env["STRUT_API_KEY"] = KEY;
      backend = await tb.open();
      await tb.wipe(backend);
      await seedStrutDomain(backend);
      root = await mkdtemp(join(tmpdir(), "strut-publishers-"));
      ws = new GraphWorkspaceStore(backend, { materializeDir: join(root, "steps"), appsDir: join(root, "apps") });
      strut = await createStrut({
        workspace: ws,
        dataDir: join(root, "data"),
        store: new MemoryRunStore(),
        kit: await kitForTests(),
        serveUi: false, scheduler: false, enableChat: false, systemWorkflows: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
        job: false, orchestrator: false, builder: false, views: false, concepts: false, stt: false,
      });
      await ws.publishWorkflow("maker", "v1", MAKER);
      await ws.publishWorkflow("remaker", "v1", REMAKER);
      const dir = join(jobRoot(join(root, "data"), "job-1"), "app");
      await mkdir(join(dir, "src"), { recursive: true });
      for (const [path, text] of Object.entries(APP)) await writeFile(join(dir, path), text);
      runId = await run("maker", "job-1", "ada");
    });
    after(async () => {
      if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = savedKey;
      await strut?.close();
      await tb.close(backend);
      await rm(root, { recursive: true, force: true });
    });

    it("a publish from a job's run records the job, the run and its person on all three kinds", async () => {
      const by = { source: "agent", actor: "ada", job: "job-1", runId };
      const pick = (v: any) => ({ source: v?.source, actor: v?.actor, job: v?.job, runId: v?.runId });
      assert.deepEqual(pick((await ws.getWorkflowMetadata("made-flow"))!.versions["v1"]), by);
      assert.deepEqual(pick((await ws.getStepMetadata("made/step"))!.versions["v1"]), by);
      assert.deepEqual(pick((await ws.getApp("made-app"))!.versions["v1"]), by);
    });

    it("the job and the person are linked to each version, during the job's first run", async () => {
      assert.deepEqual(await published(), ["ada made-app", "ada made-flow", "ada made/step", "job-1 made-app", "job-1 made-flow", "job-1 made/step"]);
    });

    it("every read of a version shows the job", async () => {
      const authoring = (strut.services as unknown as { authoring: AuthoringCapability }).authoring;
      const rows = {
        "GET /workflows/:name": (await get("/workflows/made-flow")).versions.v1,
        "GET /workflows/:name/versions": (await get("/workflows/made-flow/versions")).versions[0],
        "GET /apps/:name": (await get("/apps/made-app")).versions.v1,
        "GET /apps/:name/versions": (await get("/apps/made-app/versions")).versions.v1,
        "GET /steps/:type/version/:version": await get("/steps/made%2Fstep/version/v1"),
        "meta/get-workflow": await authoring.getWorkflow("made-flow"),
        "meta/get-step": await authoring.getStep("made/step"),
      };
      for (const [read, v] of Object.entries(rows)) assert.deepEqual([v?.job, v?.runId, v?.actor], ["job-1", runId, "ada"], `${read}: ${JSON.stringify(v)}`);
    });

    it("a publish from a route records no job and no run, and links the person alone", async () => {
      assert.equal((await post("/workflows", { name: "by-hand", yaml: FLOW.replace("made-flow", "by-hand") }, "ben")).status, 201);
      const app = await post("/apps", { name: "app-by-hand", files: APP }, "ben");
      assert.equal(app.status, 201, JSON.stringify(app.json));
      for (const v of [(await ws.getWorkflowMetadata("by-hand"))!.versions["v1"], (await ws.getApp("app-by-hand"))!.versions["v1"]]) {
        assert.deepEqual([v?.actor, v?.job, v?.runId], ["ben", undefined, undefined]);
      }
      assert.deepEqual((await published()).filter((l) => l.includes("by-hand")), ["ben app-by-hand", "ben by-hand"]);
    });

    it("another job's publish of the same content makes no version: it stays the first job's", async () => {
      await run("remaker", "job-2", "ben");
      const meta = (await ws.getWorkflowMetadata("made-flow"))!;
      assert.deepEqual([Object.keys(meta.versions), meta.versions["v1"]?.job, meta.versions["v1"]?.runId], [["v1"], "job-1", runId]);
      assert.deepEqual((await published()).filter((l) => l.endsWith(" made-flow")), ["ada made-flow", "job-1 made-flow"]);
    });
  });
}
