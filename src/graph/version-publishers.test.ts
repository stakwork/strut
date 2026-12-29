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
import { z } from "zod";
import { createStrut, type Strut } from "../createStrut.js";
import type { AuthoringCapability } from "../authoring.js";
import { jobRoot } from "../jobs.js";
import { proposeCall } from "../proposals.js";
import { runSingleStep } from "../run-step.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import type { GraphBackend } from "./backend.js";
import { anyNode, testBackends } from "./test-util.js";
import { errorsSettled } from "./errors.js";
import { seedStrutDomain } from "./schema-seed.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

const KEY = "publishers-key";
const PEER_KEY = "publishers-peer-key";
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
/** Publishes one workflow, named by its input. */
const publisher = () => ({ id: "flow", type: "meta/publish-workflow", config: { name: "{{ input.name }}", yaml: "name: x\nsteps:\n  - id: say\n    type: log\n    config: { message: '{{ input.name }}' }\n" } });

for (const tb of testBackends()) {
  describe(`who and what published a version, on ${tb.name}`, { skip: tb.skip }, () => {
    let backend: GraphBackend;
    let root: string;
    let strut: Strut;
    let ws: GraphWorkspaceStore;
    let runId: string;
    const saved: Record<string, string | undefined> = {};

    const auth = { authorization: `Bearer ${KEY}` };
    const post = async (path: string, body: unknown, actor: string, as: Record<string, string> = auth) => {
      const res = await strut.app.request(path, { method: "POST", headers: { ...as, "content-type": "application/json", "x-strut-actor": actor }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const get = async (path: string) => (await (await strut.app.request(path, { headers: auth })).json()) as any;
    /** A run of `workflow` under `job`, to its end. */
    const run = async (workflow: string, job: string | undefined, actor: string, input: unknown = {}, as?: Record<string, string>): Promise<string> => {
      const launched = await post(`/workflows/${workflow}/run`, { ...(job ? { job } : {}), input }, actor, as);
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

    /** Who the version `v1` of a workflow says made it. */
    const madeBy = async (name: string) => {
      const v = (await ws.getWorkflowMetadata(name))?.versions["v1"];
      return v && [v.source, v.actor, v.job, v.runId];
    };
    const people = async () => (await backend.query(`MATCH ${backend.dialect.node("p", "Person")} RETURN p.actor AS actor`)).map((r) => r["actor"]).sort();

    before(async () => {
      for (const [k, v] of Object.entries({ STRUT_API_KEY: KEY, STRUT_PEER_KEY: PEER_KEY })) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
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
      await ws.publishWorkflow("one", "v1", { peer: true, input: { name: { type: "string" } }, steps: [publisher()] });
      await ws.publishWorkflow("nested", "v1", { peer: true, input: { name: { type: "string" } }, steps: [{ id: "run", type: "meta/run-workflow", config: { name: "one", input: { name: "{{ input.name }}" } } }] });
      // A turn that starts a job, and what a job runs: it publishes one named by its prompt, unless it is stopped first.
      await ws.publishWorkflow("turn", "v1", { peer: true, input: { name: { type: "string" } }, steps: [{ id: "job", type: "job/start", config: { title: "Make it", prompt: "{{ input.name }}" } }] });
      await ws.publishWorkflow("job", "v1", { input: { prompt: { type: "string" } }, steps: [{ id: "gate", type: "exec", config: { cmd: "test", args: ["!", "-e", join(root, "stop")] } }, { id: "make", type: "meta/run-workflow", config: { name: "one", input: { name: "{{ input.prompt }}" } } }] });
      const dir = join(jobRoot(join(root, "data"), "job-1"), "app");
      await mkdir(join(dir, "src"), { recursive: true });
      for (const [path, text] of Object.entries(APP)) await writeFile(join(dir, path), text);
      runId = await run("maker", "job-1", "ada");
    });
    after(async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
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

    it("an agent that sends back the exact code of a step nobody recorded a door for is not its author", async () => {
      const code = STEP.replace("made/step", "plain/step");
      const made = await strut.app.request("/steps", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: "plain/step", code }) });
      assert.equal(made.status, 201, await made.clone().text());
      const version = async () => {
        const v = (await ws.getStepMetadata("plain/step"))!.versions;
        return [Object.keys(v), v["v1"]!.source, v["v1"]!.actor, v["v1"]!.job, v["v1"]!.runId];
      };
      const before = await version();
      await ws.publishWorkflow("resend", "v1", { steps: [{ id: "step", type: "meta/edit-step", config: { type: "plain/step", code } }] });
      await run("resend", "job-3", "cy");
      assert.deepEqual(await version(), before);
      assert.deepEqual((await published()).filter((l) => l.endsWith(" plain/step")), []);
    });

    it("a run another strut launched publishes under the name it gave, which makes no person and no link; a person's own credential does", async () => {
      const peer = { authorization: `Bearer ${PEER_KEY}` };
      const id = await run("one", undefined, "eve", { name: "from-peer" }, peer);
      assert.deepEqual(await madeBy("from-peer"), ["agent", "eve", undefined, id]);
      await run("nested", undefined, "eve", { name: "from-nested" }, peer);
      assert.equal((await madeBy("from-nested"))![1], "eve");
      assert.deepEqual((await published()).filter((l) => l.includes(" from-")), []);

      const { json } = await post("/peers/tokens", { actor: "fay" }, "ada");
      await run("one", undefined, "eve", { name: "from-person" }, { authorization: `Bearer ${json["token"]}` });
      assert.deepEqual((await published()).filter((l) => l.endsWith(" from-person")), ["fay from-person"]);
      assert.ok((await people()).includes("fay") && !(await people()).includes("eve"), String(await people()));

      // Under a job, the job is linked; and a job such a run starts is that
      // person's no more than the run is, where one a person's run starts is theirs.
      await run("one", "job-4", "eve", { name: "from-peer-in-job" }, peer);
      assert.deepEqual((await published()).filter((l) => l.endsWith(" from-peer-in-job")), ["peer/job-4 from-peer-in-job"]);
      await run("turn", undefined, "eve", { name: "from-peers-job" }, peer);
      await run("turn", undefined, "gus", { name: "from-persons-job" });
      for (const [name, actor] of [["from-peers-job", "eve"], ["from-persons-job", "gus"]] as const) {
        // The run that published it has ended, so its links are written.
        const over = async () => {
          const by = (await madeBy(name))?.[3];
          return !!by && !!(await strut.store.getRunSummary("one", by));
        };
        for (let i = 0; i < 800 && !(await over()); i++) await new Promise((r) => setTimeout(r, 25));
        const [, by, job] = (await madeBy(name))!;
        assert.equal(by, actor);
        assert.deepEqual((await published()).filter((l) => l.endsWith(` ${name}`)), [...(actor === "gus" ? ["gus"] : []), job].map((who) => `${who} ${name}`).sort());
      }
    });

    it("a job such a run started is still nobody's here when it is resumed, its starter long gone; a person's is theirs", async () => {
      for (const [actor, as, known] of [["ivy", { authorization: `Bearer ${PEER_KEY}` }, false], ["jo", auth, true]] as const) {
        const name = `resumed-for-${actor}`;
        /** The run of the job this turn started, once it ended so. */
        const ended = async (turn: string, status: string) => {
          for (let i = 0; i < 800; i++) {
            for (const id of await strut.store.listRuns("job")) {
              const over = (await strut.store.getRunSummary("job", id))?.status === status;
              if (over && (await strut.store.getRunStart("job", id))?.startedBy?.runId === turn) return id;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.fail(`the job's run never ended in ${status}`);
        };
        await writeFile(join(root, "stop"), "");
        const turn = await run("turn", undefined, actor, { name }, as);
        const id = await ended(turn, "error");
        await rm(join(root, "stop"));
        assert.equal((await strut.store.getRunStart("turn", turn))!.unknownActor, undefined, "its origin says it");
        const start = (await strut.store.getRunStart("job", id))!;
        assert.deepEqual([start.startedBy!.runId, start.actor, start.unknownActor], [turn, actor, known ? undefined : true]);
        const again = await post(`/workflows/job/runs/${id}/resume`, {}, "ada");
        assert.equal(again.status, 202, JSON.stringify(again.json));
        await ended(turn, "success");
        assert.equal((await madeBy(name))![1], actor);
        assert.deepEqual((await published()).filter((l) => l.endsWith(` ${name}`)), [...(known ? [actor] : []), start.job!].map((who) => `${who} ${name}`).sort());
      }
    });

    it("what a check's run proposes names no job once a person accepts it; what a job's run proposes names its job", async () => {
      const step = "meta/publish-workflow";
      const registry = strut.getRegistry();
      const ask = { ...registry["log"]!, type: "test/ask", run: async (_: unknown, ctx: any) => proposeCall(step, registry[step]!, registry[step]!.input.parse({ name: ctx.scope.input.name, yaml: `name: x\nsteps:\n  - id: say\n    type: log\n    config: { message: ${ctx.scope.input.name} }\n` }), undefined, ctx) };
      for (const [name, check] of [["proposed-by-check", true], ["proposed-by-job", false]] as const) {
        const r = await runSingleStep("test/ask", { ...registry, "test/ask": ask as never }, strut.services, { config: { message: "" }, input: { name }, ...(check ? { origin: "verify" as const } : {}), job: "job-1", actor: "ada", workspace: ws });
        assert.equal(r.status, "success", JSON.stringify(r.error));
        const { proposal } = r.output as { proposal: string };
        const { status, json } = await post(`/proposals/${proposal}/decide`, { action: "accept" }, "ada");
        assert.deepEqual([status, (json["proposal"] as any)?.status ?? json["status"]], [200, "applied"], JSON.stringify(json));
        assert.deepEqual(await madeBy(name), ["agent", "ada", check ? undefined : "job-1", r.runId]);
        assert.deepEqual((await published()).filter((l) => l.endsWith(` ${name}`)), check ? [`ada ${name}`] : [`ada ${name}`, `job-1 ${name}`]);
      }
    });

    it("a version a test publishes names its run and no job: a trial's, a check's, and what either runs", async () => {
      const trial = { case: "c", claims: [] };
      await strut.run("one", { name: "in-trial" }, { trial, job: "trial-1", actor: "ada", runId: "t1" });
      assert.deepEqual(await madeBy("in-trial"), ["agent", "ada", undefined, "t1"]);
      await strut.run("nested", { name: "under-trial" }, { trial, job: "trial-1", actor: "ada" });
      const check = (name: string, workflow: string) =>
        runSingleStep("meta/run-workflow", strut.getRegistry(), strut.services, { config: { name: workflow, input: { name } }, origin: "verify", job: "job-1", actor: "ada", workspace: ws });
      for (const [name, workflow] of [["in-check", "one"], ["under-check", "nested"]] as const) {
        const r = await check(name, workflow);
        assert.equal(r.status, "success", JSON.stringify(r.error));
      }
      for (const name of ["under-trial", "in-check", "under-check"]) {
        const [source, actor, job, by] = (await madeBy(name))!;
        assert.deepEqual([source, actor, job, typeof by], ["agent", "ada", undefined, "string"], name);
      }
      assert.deepEqual((await published()).filter((l) => /^job|^trial/.test(l) && /-(trial|check)$/.test(l)), []);
      // Not a test: its job is named.
      await strut.run("nested", { name: "for-real" }, { job: "job-1", actor: "ada" });
      assert.equal((await madeBy("for-real"))![2], "job-1");
    });

    it("a test on a past job publishes nothing, and its runs are neither an error nor a use; it reads what made a version and an error from before", async () => {
      await ws.publishWorkflow("fragile-maker", "v1", { steps: [{ id: "flow", type: "meta/publish-workflow", config: { name: "fragile", yaml: `name: fragile\nsteps:\n  - id: gate\n    type: exec\n    config: { cmd: test, args: ["!", "-e", ${JSON.stringify(join(root, "broken"))}] }\n` } }] });
      await run("fragile-maker", "job-1", "ada");
      /** Every error, its links, and the use kept on `fragile`'s version. */
      const kept = async () => {
        const d = backend.dialect;
        const errors = await backend.query(`MATCH ${d.node("e", "Error")} WHERE e.log_ref STARTS WITH 'fragile/' RETURN e.ref_id AS ref, e.seen_count AS seen`);
        const links = await backend.query(`MATCH ${anyNode(backend, "a")}-[r]->${anyNode(backend, "e")} WHERE e.ref_id IN $refs RETURN ${d.kind === "ladybug" ? "label" : "type"}(r) AS edge, a.job_id AS job ORDER BY edge`, { refs: errors.map((e) => e["ref"]) });
        const [use] = await backend.query(`MATCH ${d.node("v", "StrutWorkflowVersion", { name: "$n" })} RETURN v.first_used_at AS at, v.used_days AS days`, { n: "fragile" });
        return { errors, links: links.map((l) => [l["edge"], l["job"]]), used: [use!["at"] ?? null, use!["days"] ?? null] };
      };
      /** Asks until `there`: a run's end is projected after it. */
      const until = async (there: (k: Awaited<ReturnType<typeof kept>>) => boolean) => {
        for (let i = 0; i < 400; i++) {
          const k = await kept();
          if (there(k)) return k;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`never there: ${JSON.stringify(await kept())}`);
      };
      const projected = async (runId: string) => {
        for (let i = 0; i < 400; i++) {
          const [n] = await backend.query(`MATCH ${backend.dialect.node("r", "StrutRun", { run_id: "$runId" })} RETURN r.status AS status`, { runId });
          if (n && n["status"] !== "running") return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`${runId} was never projected`);
      };

      const began = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 5));
      await writeFile(join(root, "broken"), "");
      const broke = await strut.run("fragile", {}, { actor: "ada" });
      const before = await until((k) => k.links.length > 0);
      assert.deepEqual([before.errors.length, before.links, before.used], [1, [["CAUSED", "job-1"]], [null, null]]);
      await new Promise((r) => setTimeout(r, 5));

      // What the past job's run would do: break, work, publish.
      const replay = { trial: { case: "c", claims: [], cut: new Date().toISOString() }, job: "replay-1", actor: "ada" };
      assert.equal((await strut.run("fragile", {}, { ...replay, runId: "replay-broke" })).status, "error");
      await rm(join(root, "broken"));
      assert.equal((await strut.run("fragile", {}, { ...replay, runId: "replay-worked" })).status, "success");
      const made = await strut.run("nested", { name: "in-replay" }, { ...replay, runId: "replay-made" });
      assert.match(JSON.stringify(made), /this run is a test of a past job, so nothing is written or published/);
      for (const id of ["replay-broke", "replay-worked", "replay-made"]) await projected(id);
      await errorsSettled(backend);
      assert.deepEqual(await kept(), before);
      assert.equal(await ws.getWorkflowMetadata("in-replay"), null);
      assert.deepEqual((await published()).filter((l) => /replay/.test(l)), []);

      // What it reads: the job a version records, the error, and what caused it.
      const ref_id = before.errors[0]!["ref"] as string;
      const step = (id: string, type: string, config: object) => ({ id, type, config });
      const lookBack = {
        name: "look-back",
        input: z.any(),
        steps: [
          step("version", "meta/get-workflow", { name: "fragile" }),
          step("error", "graph/graph-get", { ref_id }),
          step("cause", "graph/graph-neighbors", { ref_id, edge_type: ["CAUSED"] }),
          step("all", "pack", { version: "{{ version }}", error: "{{ error }}", cause: "{{ cause }}" }),
        ],
      };
      const read = async (cut: string) => {
        const r = await strut.run(lookBack as never, {}, { ...replay, trial: { ...replay.trial, cut } });
        assert.equal(r.status, "success", JSON.stringify(r.error));
        return r.output as any;
      };
      const seen = await read(replay.trial.cut);
      assert.deepEqual([seen.version.job, seen.error.properties.log_ref, seen.cause.map((n: any) => [n.edge_type, n.name])], ["job-1", `fragile/${broke.runId}`, [["CAUSED", "job-1"]]]);
      // One that began before the error does not know of it.
      const then = await read(began);
      assert.equal(typeof then.error, "string", JSON.stringify(then.error));
      assert.doesNotMatch(JSON.stringify(then.cause), /CAUSED/);

      // The same run in no test is a use.
      await strut.run("fragile", {}, { actor: "ada" });
      await until((k) => k.used[0] !== null);
    });

    it("a workflow a job made, deleted, and published again by a person is that person's alone", async () => {
      await run("one", "job-1", "ada", { name: "again" });
      assert.deepEqual((await published()).filter((l) => l.endsWith(" again")), ["ada again", "job-1 again"]);
      const yaml = await ws.getWorkflowSource("again", "v1");
      const gone = await strut.app.request("/workflows/again", { method: "DELETE", headers: auth });
      assert.ok(gone.ok, await gone.clone().text());
      assert.equal((await post("/workflows", { name: "again", yaml }, "ben")).status, 201);
      assert.deepEqual((await madeBy("again"))!.slice(1), ["ben", undefined, undefined]);
      assert.deepEqual((await published()).filter((l) => l.endsWith(" again")), ["ben again"]);
    });
  });
}
