import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import { composeNodeKey } from "./node-writer.js";
import { seedStrutDomain } from "./schema-seed.js";
import { getStrutSchema } from "./strut-schemas.js";
import { anyNode, edgeCount, nodeCount, rawNode, rawWrite, testBackends, typeFrom } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { manifestSchema } from "../apps/manifest.js";
import type { PublishOptions } from "../workspace.js";
import { workspaceConformance } from "../test-util/workspace-conformance.js";

/**
 * The graph store on every backend `testBackends()` offers: a LadybugDB file
 * always (so `npm test` runs the conformance suite on a graph), Neo4j when
 * `STRUT_TEST_NEO4J_URI` names one. The store passes the same `WorkspaceStore`
 * conformance suite as the file store; the cases below cover what is
 * graph-specific: the edges, soft deletion, and persistence across store
 * instances.
 */

const STEP = (type: string) => `export default { type: ${JSON.stringify(type)}, input: {}, output: {}, async run() { return 1; } };`;
/** The key the writer composes for a workspace node (`exact_key`: hex of the name). */
const key = (type: string, data: Record<string, unknown>) => composeNodeKey(getStrutSchema(type)!, data);

for (const tb of testBackends()) {
  describe(`GraphWorkspaceStore on ${tb.name}`, { skip: tb.skip }, () => {
    let backend: GraphBackend;
    let scratch: string;
    before(async () => {
      backend = await tb.open();
      await tb.wipe(backend);
      await seedStrutDomain(backend);
      scratch = await mkdtemp(join(tmpdir(), "strut-graph-ws-"));
    });
    after(async () => {
      await tb.close(backend);
      await rm(scratch, { recursive: true, force: true });
    });
    const reset = async () => {
      await tb.clear(backend);
      await rm(scratch, { recursive: true, force: true });
    };
    const make = () => new GraphWorkspaceStore(backend, { materializeDir: join(scratch, "steps"), appsDir: join(scratch, "apps") });

    workspaceConformance({ name: `GraphWorkspaceStore/${tb.name}`, reset, make, graph: () => backend });

    describe("graph-specific", () => {
      let ws: GraphWorkspaceStore;
      beforeEach(async () => {
        await reset();
        ws = make();
      });

      const d = () => backend.dialect;
      /** A node's key as the engine stores it (Neo4j keeps jarvis's `node_key`). */
      const keyProp = () => (backend.kind === "neo4j" ? "node_key" : "key");
      // Sorted here: Ladybug reads `ORDER BY a` as the node variable, not the alias.
      const edgesOf = async (edge: string) =>
        (await backend.query(`MATCH ${anyNode(backend, "a")}-[r:\`${edge}\`]->${anyNode(backend, "b")} RETURN a.${keyProp()} AS a, b.${keyProp()} AS b`)).sort((x, y) =>
          `${x["a"]}|${x["b"]}`.localeCompare(`${y["a"]}|${y["b"]}`),
        );

      it("links the job and the person that published a version to it (PUBLISHED)", async () => {
        const links = async () =>
          (await backend.query(`MATCH ${anyNode(backend, "a")}-[:PUBLISHED]->${anyNode(backend, "v")} RETURN coalesce(a.job_id, a.actor) AS by, coalesce(v.name, v.step_type) AS name, v.version_label AS v`))
            .map((r) => `${r["by"]} ${r["name"]} ${r["v"]}`)
            .sort();
        const by = { source: "agent" as const, actor: "ann", job: "j1", runId: "r1" };
        // An import from files, which runs before strut has set this: the fields alone.
        await ws.publishStep("imported", STEP("imported"), undefined, undefined, by);
        assert.deepEqual(await links(), []);
        ws.setPublishers({});
        // No job record and no node: the version still says it, and only the person is linked.
        await ws.publishStep("s", STEP("s"), undefined, undefined, by);
        assert.deepEqual(await links(), ["ann s v1"]);
        assert.equal((await ws.getStepMetadata("s"))!.versions["v1"]!.job, "j1");

        await backend.nodes.write({ type: "StrutJob", data: { job_id: "j1", title: "The job", started_at: 1 } });
        const manifest = manifestSchema.parse({ title: "A", grants: { workflows: [] } });
        await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] }, undefined, undefined, undefined, by);
        await ws.publishApp("app", "h1", manifest, by);
        // Neither: no link.
        await ws.publishApp("app", "h2", manifest);
        assert.deepEqual(await links(), ["ann app v1", "ann s v1", "ann wf v1", "j1 app v1", "j1 wf v1"]);

        // Sent again by another, or stamped as their release: it is still ann's.
        const bo = { source: "repo" as const, actor: "bo", job: "j2", runId: "r2" };
        await ws.publishApp("app", "h1", manifest, bo);
        await ws.publishApp("app", "h1", manifest, { ...bo, stamp: true });
        await ws.publishWorkflow("wf", "v2", { steps: [{ id: "a", type: "log", config: { message: "x" } }] }, undefined, undefined, undefined, bo);
        assert.deepEqual(await links(), ["ann app v1", "ann s v1", "ann wf v2", "j1 app v1", "j1 wf v2"]);
        // A name nobody here vouches for: on the version, and no person's.
        await ws.publishStep("theirs", STEP("theirs"), undefined, undefined, { source: "agent", actor: "eve", unknownActor: true });
        assert.equal((await ws.getStepMetadata("theirs"))!.versions["v1"]!.actor, "eve");
        assert.equal((await links()).length, 5);
        assert.equal(await nodeCount(backend, "Person"), 1);
      });

      it("a version that was deleted and is published again has the links and the use of the new one alone", async () => {
        ws.setPublishers({});
        for (const job_id of ["j1", "j2"]) await backend.nodes.write({ type: "StrutJob", data: { job_id, title: job_id, started_at: 1 } });
        const manifest = manifestSchema.parse({ title: "A", grants: { workflows: [] } });
        const kinds = {
          StrutWorkflowVersion: { publish: (o: PublishOptions) => ws.publishWorkflowByContent("x", "name: x\nsteps:\n  - { id: a, type: log }\n", undefined, undefined, undefined, o), remove: () => ws.deleteWorkflow("x") },
          StrutStepVersion: { publish: (o: PublishOptions) => ws.publishStep("x", STEP("x"), undefined, undefined, o), remove: () => ws.deleteStep("x") },
          StrutAppVersion: { publish: (o: PublishOptions) => ws.publishApp("x", "h1", manifest, o), remove: () => ws.deleteApp("x") },
        };
        for (const [type, { publish, remove }] of Object.entries(kinds)) {
          const at = d().node("v", type);
          const by = async () => (await backend.query(`MATCH ${anyNode(backend, "a")}-[:PUBLISHED]->${at} RETURN coalesce(a.job_id, a.actor) AS by`)).map((r) => r["by"]).sort();
          await publish({ source: "install", actor: "ann", job: "j1", runId: "r1" });
          assert.deepEqual(await by(), ["ann", "j1"], type);
          const [{ ref }] = (await backend.query(`MATCH ${at} RETURN v.ref_id AS ref`)) as [{ ref: string }];
          if (type !== "StrutStepVersion") await backend.nodes.update(ref, { set: { first_used_at: 1_700_000_000, used_days: ["2023-11-14"] } });
          await remove();
          await publish({ source: "ui", actor: "bo" });
          assert.deepEqual(await by(), ["bo"], type);
          const node = (await backend.reader.getNode(ref))!.properties;
          assert.deepEqual([node["job"], node["run_id"], node["first_used_at"], node["used_days"]].filter((x) => x != null), [], type);
          await remove();
          await publish({ source: "agent", job: "j2", runId: "r2" });
          assert.deepEqual(await by(), ["j2"], type);
        }
      });

      it("writes nodes of the Strut types keyed on the exact name, with VERSION_OF / ACTIVE_VERSION edges", async () => {
        await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] }, "first");
        const rows = await backend.query(
          `MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["StrutWorkflow", "StrutWorkflowVersion"])}
           RETURN ${d().typeOf("n")} AS type, n.${keyProp()} AS key, n.namespace AS ns`,
        );
        // A file's own namespace is `private`; Strut's records live in their writer's.
        const ns = backend.kind === "neo4j" ? "default" : "private";
        assert.deepEqual(
          rows.map((r) => [typeFrom(r["type"]), r["key"], r["ns"]]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
          [
            ["StrutWorkflow", key("StrutWorkflow", { name: "wf" }), ns],
            ["StrutWorkflowVersion", key("StrutWorkflowVersion", { name: "wf", content_hash: await ws.getWorkflowHash("wf") }), ns],
          ],
        );
        assert.equal((await edgesOf("VERSION_OF")).length, 1);
        assert.equal((await edgesOf("ACTIVE_VERSION")).length, 1);
      });

      it("a version keeps its publish time in Neo4j's stored created_at: an old-shape node reads back with that published_at", { skip: tb.kind !== "neo4j" && "neo4j only" }, async () => {
        await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] }, "first");
        const stored = async () =>
          (await backend.query(`MATCH (v:StrutWorkflowVersion {name: "wf"}) RETURN v.created_at AS own, v.published_at AS pub, v.date_added_to_graph AS row, v.ref_id AS r`))[0]!;
        const fresh = await stored();
        assert.equal(fresh["pub"], null, "no new property on Neo4j");
        assert.ok(Number(fresh["own"]) < 1e11 && Number(fresh["row"]) > 1e12, "the type's seconds in created_at, the row's ms in date_added_to_graph");
        // The shape an older strut wrote: the same property, another time.
        await rawWrite(backend, `MATCH (v:StrutWorkflowVersion {name: "wf"}) SET v.created_at = 1700000000`);
        assert.equal((await ws.getWorkflowMetadata("wf"))!.versions["v1"]!.createdAt, "2023-11-14T22:13:20.000Z");
        assert.equal((await rawNode(backend, String(fresh["r"])))!.props["published_at"], 1700000000);
        const schema = (await backend.query(`MATCH (s:Schema {type: "StrutWorkflowVersion"}) RETURN s.created_at AS own, s.published_at AS pub`))[0]!;
        assert.deepEqual([schema["own"], schema["pub"]], ["datetime", null], "the Schema node keeps created_at as the attribute's name");
      });

      it("an app version's one-line summary is written after the publish and read back", async () => {
        const m = manifestSchema.parse({ title: "T", grants: { workflows: [] } });
        await ws.publishApp("sum", "s1", m);
        await ws.setAppVersionSummary("sum", "v1", "A task list");
        assert.equal((await ws.getApp("sum"))?.versions["v1"]?.summary, "A task list");
        await assert.rejects(ws.setAppVersionSummary("sum", "v9", "x"), /not found/);
      });

      it("swaps the ACTIVE_VERSION edge on activation and never duplicates it", async () => {
        await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "1" } }] });
        await ws.publishWorkflow("wf", "v2", { steps: [{ id: "a", type: "log", config: { message: "2" } }] });
        let active = await edgesOf("ACTIVE_VERSION");
        assert.equal(active.length, 1);
        assert.equal(active[0]!["b"], key("StrutWorkflowVersion", { name: "wf", content_hash: await ws.getWorkflowHash("wf", "v2") }));
        await ws.setActiveVersion("wf", "v1");
        active = await edgesOf("ACTIVE_VERSION");
        assert.equal(active.length, 1);
        assert.equal(active[0]!["b"], key("StrutWorkflowVersion", { name: "wf", content_hash: await ws.getWorkflowHash("wf", "v1") }));
        assert.equal((await edgesOf("VERSION_OF")).length, 2);
      });

      it("publishes and activates while another write transaction is open — a run's end projection — waiting for it", async () => {
        const wf = (message: string) => ({ steps: [{ id: "a", type: "log", config: { message } }] });
        const app = (title: string) => manifestSchema.parse({ title, grants: { workflows: [] } });
        for (const s of ["s", "t"]) {
          await ws.publishStep(s, STEP(s));
          await ws.publishStep(s, `${STEP(s)}\n// two`);
        }
        for (const w of ["w", "x"]) {
          await ws.publishWorkflow(w, "v1", wf("1"));
          await ws.publishWorkflow(w, "v2", wf("2"));
        }
        for (const a of ["a", "b"]) {
          await ws.publishApp(a, `${a}1`, app("One"));
          await ws.publishApp(a, `${a}2`, app("Two"));
        }

        // The one write transaction a LadybugDB file allows, held open as the
        // projector holds it after every run.
        let opened!: () => void;
        let release!: () => void;
        const open = new Promise<void>((r) => (opened = r));
        const held = new Promise<void>((r) => (release = r));
        const projection = backend.tx(async (tx) => {
          await tx.run(`MATCH ${d().node("n", "StrutRun", { ref_id: "$r" })} SET n.run_status = $s`, { r: "no-such-run", s: "success" });
          opened();
          await held;
        });
        await open;
        const writes = Promise.all([
          ws.setActiveStepVersion("s", "v2"), // already active: the edge swap is its first write
          ws.setActiveStepVersion("t", "v1"),
          ws.publishStep("u", STEP("u")),
          ws.setActiveAppVersion("a", "v2"),
          ws.setActiveAppVersion("b", "v1"),
          ws.publishApp("c", "c1", app("One")),
          ws.setActiveVersion("w", "v1"),
          ws.publishWorkflow("x", "v3", wf("3")),
        ]);
        setTimeout(release, 50);
        await Promise.all([projection, writes]);

        assert.deepEqual(
          await Promise.all([...["s", "t", "u"].map(async (s) => (await ws.listStepVersions(s)).active), ...["a", "b", "c"].map(async (a) => (await ws.getApp(a))!.version)]),
          ["v2", "v1", "v1", "v2", "v1", "v1"],
        );
        assert.deepEqual([(await ws.getWorkflowMetadata("w"))!.active, (await ws.getWorkflowMetadata("x"))!.active], ["v1", "v3"]);
        const active = await backend.query(
          `MATCH ${anyNode(backend, "s")}-[:ACTIVE_VERSION]->${anyNode(backend, "v")} RETURN s.ref_id AS s, s.active_version AS want, v.content_hash AS got`,
        );
        assert.equal(active.length, 8, "one ACTIVE_VERSION edge per step, app and workflow");
        assert.equal(new Set(active.map((r) => r["s"])).size, 8);
        for (const r of active) assert.equal(r["got"], r["want"], "each edge points at the version the node names active");
      });

      it("links a version to the custom steps it uses and the workflows it depends on", async () => {
        await ws.publishStep("my/tool", STEP("my/tool"));
        await ws.publishWorkflow("child", "v1", { steps: [{ id: "a", type: "log", config: { message: "c" } }] });
        await ws.publishWorkflow("parent", "v1", {
          steps: [
            { id: "t", type: "my/tool", config: {} },
            { id: "s", type: "subflow", config: { workflow: "child" } },
            { id: "l", type: "loop", config: { steps: [{ id: "inner", type: "my/tool", config: {} }] } },
          ],
        });
        assert.deepEqual(
          (await edgesOf("USES_STEP")).map((r) => [r["a"], r["b"]]),
          [[key("StrutWorkflowVersion", { name: "parent", content_hash: await ws.getWorkflowHash("parent") }), key("StrutStep", { step_type: "my/tool" })]],
        );
        assert.deepEqual(
          (await edgesOf("DEPENDS_ON")).map((r) => [r["a"], r["b"]]),
          [[key("StrutWorkflowVersion", { name: "parent", content_hash: await ws.getWorkflowHash("parent") }), key("StrutWorkflow", { name: "child" })]],
        );
      });

      it("re-labels rather than duplicates when the same content is published under a new label", async () => {
        const content = { steps: [{ id: "a", type: "log", config: { message: "same" } }] };
        await ws.publishWorkflow("wf", "v1", content);
        await ws.publishWorkflow("wf", "v9", content);
        const meta = await ws.getWorkflowMetadata("wf");
        assert.deepEqual(Object.keys(meta!.versions), ["v9"]);
        assert.equal(meta!.active, "v9");
        assert.equal(await nodeCount(backend, "StrutWorkflowVersion"), 1);
      });

      it("deleteStep is a soft delete: nodes stay, stamped, edges go (hidden on a Ladybug file), and a republish restores the identity with its edges", async () => {
        await ws.publishStep("s", STEP("s"), "one");
        const liveSteps = () => backend.query(`MATCH ${d().node("n", "StrutStep")} WHERE ${d().live("n")} RETURN n.ref_id AS ref_id`);
        const before = await liveSteps();
        assert.equal(await ws.deleteStep("s"), true);
        const flagged = await backend.query(
          `MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["StrutStep", "StrutStepVersion"])} RETURN n.deleted_at IS NOT NULL AS stamped, ${d().live("n")} AS live`,
        );
        assert.deepEqual(flagged, [{ stamped: true, live: false }, { stamped: true, live: false }]);
        // Neo4j removes the edges; a Ladybug file keeps them, hidden by the deleted ends.
        const kept = backend.kind === "ladybug" ? 1 : 0;
        assert.deepEqual([(await edgesOf("VERSION_OF")).length, (await edgesOf("ACTIVE_VERSION")).length], [kept, kept], "a delete removes (Neo4j) or hides (Ladybug) the edges");
        assert.deepEqual(await ws.listSteps(), []);
        assert.equal(await ws.getStepSource("s"), null);

        await ws.publishStep("s", STEP("s"), "again");
        const after = await liveSteps();
        assert.equal(after[0]!["ref_id"], before[0]!["ref_id"], "same node_key → restored, ref_id preserved");
        assert.deepEqual([(await edgesOf("VERSION_OF")).length, (await edgesOf("ACTIVE_VERSION")).length], [1, 1], "the re-create writes the edges it needs");
        assert.deepEqual((await ws.listSteps()).map((s) => [s.type, s.description]), [["s", "again"]]);
        assert.deepEqual(await ws.listStepVersions("s"), { active: "v1", versions: ["v1"] });
      });

      it("deleteWorkflow: a re-publish of the same content comes back with its own edges (and, on a Ladybug file, the ones other nodes had to it)", async () => {
        await ws.publishStep("my/tool", STEP("my/tool"));
        const content = { steps: [{ id: "t", type: "my/tool", config: {} }] };
        await ws.publishWorkflow("child", "v1", content);
        await ws.publishWorkflow("parent", "v1", { steps: [{ id: "s", type: "subflow", config: { workflow: "child" } }] });
        assert.equal((await edgesOf("DEPENDS_ON")).length, 1);

        assert.equal(await ws.deleteWorkflow("child"), true);
        assert.equal(await ws.getWorkflowMetadata("child"), null);
        const childEdges = await backend.query(
          `MATCH ${anyNode(backend, "n")}-[r]-() WHERE ${d().isType("n", ["StrutWorkflow", "StrutWorkflowVersion"])} AND n.name = "child" RETURN count(r) AS c`,
        );
        // Neo4j erases them; a Ladybug file keeps them, hidden by the deleted ends
        // (2× VERSION_OF + 2× ACTIVE_VERSION + USES_STEP + DEPENDS_ON + FIRST_STEP = 7).
        const ladybug = backend.kind === "ladybug";
        assert.equal(Number(childEdges[0]!["c"]), ladybug ? 7 : 0, "every edge of the deleted workflow is gone (Neo4j) or kept hidden (Ladybug)");

        await ws.publishWorkflow("child", "v1", content);
        assert.equal((await ws.getWorkflowMetadata("child"))!.active, "v1");
        const hash = await ws.getWorkflowHash("child");
        const v = key("StrutWorkflowVersion", { name: "child", content_hash: hash });
        const w = key("StrutWorkflow", { name: "child" });
        assert.deepEqual((await edgesOf("VERSION_OF")).filter((r) => r["b"] === w).map((r) => r["a"]), [v]);
        assert.deepEqual((await edgesOf("ACTIVE_VERSION")).filter((r) => r["a"] === w).map((r) => r["b"]), [v]);
        assert.deepEqual((await edgesOf("USES_STEP")).filter((r) => r["a"] === v).length, 1);
        // On a Ladybug file the restore brings back parent's link to it: parent still depends on it.
        assert.equal((await edgesOf("DEPENDS_ON")).length, ladybug ? 1 : 0, "parent's DEPENDS_ON to it comes back only where a delete hides");
        assert.equal(await edgeCount(backend, "DEPENDS_ON"), ladybug ? 1 : 0);
      });

      it("a node with deleted_at set is hidden", async () => {
        await ws.publishStep("s", STEP("s"));
        await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
        await rawWrite(backend, `MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["StrutStep", "StrutWorkflow"])} SET n.deleted_at = 1`);
        assert.deepEqual(await ws.listSteps(), []);
        assert.deepEqual(await ws.listWorkflows(), []);
        assert.equal(await ws.getWorkflowMetadata("wf"), null);
      });

      it("is persistent: a second store over the same backend sees everything, and materialization prunes stale files", async () => {
        await ws.publishStep("keep", STEP("keep"));
        await ws.publishStep("drop", STEP("drop"));
        const dir = await ws.materializeCustomSteps();
        const other = make();
        assert.deepEqual((await other.listSteps()).map((s) => s.type), ["drop", "keep"]);
        await other.deleteStep("drop");
        assert.equal(await ws.materializeCustomSteps(), dir);
        // package.json is the ESM-scope marker `ensureEsmScope` pins beside the steps.
        assert.deepEqual((await readdir(dir)).sort(), ["keep.ts", "package.json"]);
      });

      it("helpers (_-prefixed) are stored and materialized but not listed", async () => {
        await ws.publishStep("ns/_shared", "export const x = 1;");
        await ws.publishStep("ns/real", STEP("ns/real"));
        assert.deepEqual((await ws.listSteps()).map((s) => s.type), ["ns/real"]);
        const dir = await ws.materializeCustomSteps();
        assert.deepEqual((await readdir(join(dir, "ns"))).sort(), ["_shared.ts", "real.ts"]);
      });

      it("seeds built-in core/lib StrutStep nodes idempotently and excludes them from custom-step queries and materialization", async () => {
        // One published custom step (tier="custom") + one legacy custom step (tier=null).
        await ws.publishStep("custom/one", STEP("custom/one"), "Custom one");
        await ws.publishStep("custom/legacy", STEP("custom/legacy"), "Legacy custom");
        await rawWrite(
          backend,
          `MATCH ${d().node("s", "StrutStep", { namespace: "$ns", step_type: "$type" })} SET s.tier = NULL`,
          { ns: backend.namespace, type: "custom/legacy" },
        );

        const fakeDef = (type: string, description?: string) => ({ type, description, input: {} as never, output: {} as never, run: async () => null });
        const reg = {
          http: fakeDef("http", "Make an HTTP request"),
          log: fakeDef("log", "Log a message"),
          "git/checkout": fakeDef("git/checkout", "Check out a repository"),
          "custom/one": fakeDef("custom/one", "Should be ignored"),
        };
        const sources = {
          http: "core" as const,
          log: "core" as const,
          "git/checkout": "lib" as const,
          "custom/one": "custom" as const,
        };

        const r1 = await ws.seedBuiltinSteps(reg, sources);
        assert.deepEqual(r1, { seeded: 3, updated: 0 });
        // Second call is a complete no-op.
        const r2 = await ws.seedBuiltinSteps(reg, sources);
        assert.deepEqual(r2, { seeded: 0, updated: 0 });
        // Updating a built-in description upserts only that step.
        const r3 = await ws.seedBuiltinSteps({ ...reg, http: fakeDef("http", "HTTP request v2") }, sources);
        assert.deepEqual(r3, { seeded: 0, updated: 1 });

        // Built-in StrutStep nodes exist in the graph with their tier and no active_version.
        const allSteps = await backend.query(
          `MATCH ${d().node("s", "StrutStep", { namespace: "$ns" })} WHERE ${d().live("s")}
           RETURN s.step_type AS type, s.tier AS tier, s.description AS description, s.active_version AS active`,
          { ns: backend.namespace },
        );
        const byType = new Map(allSteps.map((r) => [String(r["type"]), r]));
        assert.equal(byType.get("http")?.["tier"], "core");
        assert.equal(byType.get("http")?.["description"], "HTTP request v2");
        assert.equal(byType.get("http")?.["active"], null);
        assert.equal(byType.get("git/checkout")?.["tier"], "lib");
        assert.equal(byType.get("custom/one")?.["tier"], "custom");

        // Custom-step queries exclude core/lib steps and include both custom + legacy-null steps.
        assert.deepEqual((await ws.listSteps()).map((s) => s.type), ["custom/legacy", "custom/one"]);
        assert.deepEqual(Object.keys(await ws.getActiveStepHashes()).sort(), ["custom/legacy", "custom/one"]);
        assert.deepEqual(Object.keys(await ws.listStepMetadata()).sort(), ["custom/legacy", "custom/one"]);
        assert.equal(await ws.getStepMetadata("http"), null);
        assert.equal(await ws.getStepMetadata("git/checkout"), null);
        await assert.rejects(ws.listStepVersions("http"), /not found/);
        assert.equal(await ws.deleteStep("http"), false, "never soft-deletes a built-in step");

        // Materialization writes only custom steps to disk, never built-in steps.
        const dir = await ws.materializeCustomSteps();
        assert.deepEqual((await readdir(dir)).sort(), ["custom", "package.json"]);
        assert.deepEqual((await readdir(join(dir, "custom"))).sort(), ["legacy.ts", "one.ts"]);
      });

      it("writes StrutWorkflowStep nodes and supports Cypher + neighbor traversal across core, lib, and custom step types", async () => {
        const fakeDef = (type: string, description?: string) => ({ type, description, input: {} as never, output: {} as never, run: async () => null });
        await ws.seedBuiltinSteps(
          {
            http: fakeDef("http", "HTTP request"),
            log: fakeDef("log", "Log message"),
            "git/checkout": fakeDef("git/checkout", "Git checkout"),
          },
          { http: "core", log: "core", "git/checkout": "lib" },
        );
        await ws.publishStep("custom/summarize", STEP("custom/summarize"), "Summarize text");

        await ws.publishWorkflow("pipeline", "v1", {
          steps: [
            { id: "checkout", type: "git/checkout", config: { repo: "https://github.com/org/repo" } },
            { id: "fetch", type: "http", config: { url: "https://example.com" } },
            { id: "summarize", type: "custom/summarize", config: { text: "{{ fetch.body }}" } },
            { id: "done", type: "log", config: { message: "ok" } },
          ],
        });

        // End-to-end Cypher walk: StrutWorkflowVersion -[:FIRST_STEP]-> StrutWorkflowStep -[:NEXT*]-> StrutWorkflowStep -[:STEP_TYPE]-> StrutStep
        const walked = await backend.query(
          `MATCH ${d().node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$name" })}-[:FIRST_STEP]->${d().node("first", "StrutWorkflowStep")}-[:NEXT*0..10]->${d().node("s", "StrutWorkflowStep")}-[:STEP_TYPE]->${d().node("st", "StrutStep")}
           WHERE ${d().live("v")} AND ${d().live("first")} AND ${d().live("s")} AND ${d().live("st")}
           RETURN s.step_id AS id, s.step_index AS idx, st.step_type AS stepType, st.tier AS tier`,
          { ns: backend.namespace, name: "pipeline" },
        );
        const ordered = walked.sort((a, b) => Number(a["idx"]) - Number(b["idx"]));
        assert.deepEqual(
          ordered.map((r) => [r["id"], Number(r["idx"]), r["stepType"], r["tier"]]),
          [
            ["checkout", 0, "git/checkout", "lib"],
            ["fetch", 1, "http", "core"],
            ["summarize", 2, "custom/summarize", "custom"],
            ["done", 3, "log", "core"],
          ],
        );

        // Neighbor walk from version -> FIRST_STEP -> NEXT -> STEP_TYPE
        const vRows = await backend.query(
          `MATCH ${d().node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$name" })} WHERE ${d().live("v")} RETURN v.ref_id AS ref_id`,
          { ns: backend.namespace, name: "pipeline" },
        );
        const vRef = String(vRows[0]!["ref_id"]);
        const firstNb = await backend.reader.neighbors(vRef, { edge_types: ["FIRST_STEP"], direction: "forward" });
        assert.equal(firstNb.edges.length, 1);
        const firstStepRef = firstNb.edges[0]!.target;
        const firstStepNode = firstNb.nodes.find((n) => n.ref_id === firstStepRef)!;
        assert.equal(firstStepNode.properties["step_id"], "checkout");

        const nextNb = await backend.reader.neighbors(firstStepRef, { edge_types: ["NEXT"], direction: "forward" });
        assert.equal(nextNb.edges.length, 1);
        const secondStepNode = nextNb.nodes.find((n) => n.ref_id === nextNb.edges[0]!.target)!;
        assert.equal(secondStepNode.properties["step_id"], "fetch");

        const typeNb = await backend.reader.neighbors(firstStepRef, { edge_types: ["STEP_TYPE"], direction: "forward" });
        assert.equal(typeNb.edges.length, 1);
        const typeNode = typeNb.nodes.find((n) => n.ref_id === typeNb.edges[0]!.target)!;
        assert.equal(typeNode.properties["step_type"], "git/checkout");

        // Backward compatibility: USES_STEP still exists alongside STEP_TYPE.
        const uses = await backend.reader.neighbors(vRef, { edge_types: ["USES_STEP"], direction: "forward" });
        assert.ok(uses.edges.length >= 1, "USES_STEP remains intact");
      });

      it("writes parallel fan-out/fan-in, when_gate, nested foreach/loop/onError, pinned type@vN, and subflow step graphs", async () => {
        const fakeDef = (type: string) => ({ type, input: {} as never, output: {} as never, run: async () => null });
        await ws.seedBuiltinSteps(
          {
            if: fakeDef("if"),
            log: fakeDef("log"),
            pack: fakeDef("pack"),
            foreach: fakeDef("foreach"),
            loop: fakeDef("loop"),
            subflow: fakeDef("subflow"),
          },
          { if: "core", log: "core", pack: "core", foreach: "core", loop: "core", subflow: "core" },
        );
        await ws.publishStep("my/tool", STEP("my/tool"));
        await ws.publishStep("my/tool", `${STEP("my/tool")}\n// v2`);
        await ws.publishWorkflow("sub", "v1", { steps: [{ id: "s", type: "log", config: { message: "sub" } }] });

        const yamlStr = `
name: complex
steps:
  - id: gate
    type: if
    config: { condition: "{{ input.ok }}" }
  - id: side
    type: my/tool@v1
    depends: []
    config: { k: 1 }
  - id: branch_true
    type: foreach
    depends: gate
    when: true
    config:
      items: "{{ input.items }}"
      body:
        id: inner_loop
        type: loop
        config:
          maxIterations: 2
          until: "{{ $current }}"
          body:
            id: call_sub
            type: subflow
            config: { workflow: sub }
    options:
      onError:
        id: recover
        type: log
        config: { message: "recovered" }
  - id: branch_false
    type: log
    depends: gate
    when: false
    config: { message: "false" }
  - id: join
    type: pack
    depends: [side, branch_true, branch_false]
    config: {}
`;
        await ws.publishWorkflow("complex", "v1", yamlStr);

        // Multiple entry steps: gate and side (depends: [])
        const entries = await backend.query(
          `MATCH ${d().node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$name" })}-[:FIRST_STEP]->${d().node("s", "StrutWorkflowStep")}
           WHERE ${d().live("v")} AND ${d().live("s")}
           RETURN s.step_path AS path`,
          { ns: backend.namespace, name: "complex" },
        );
        assert.deepEqual(entries.map((r) => r["path"]).sort(), ["gate", "side"]);

        // NEXT edges: fan-out from gate, fan-in to join
        const nexts = await backend.query(
          `MATCH ${d().node("a", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })}-[:NEXT]->${d().node("b", "StrutWorkflowStep")}
           WHERE ${d().live("a")} AND ${d().live("b")}
           RETURN a.step_path AS from, b.step_path AS to`,
          { ns: backend.namespace, name: "complex" },
        );
        assert.deepEqual(
          nexts.map((r) => `${r["from"]}->${r["to"]}`).sort(),
          [
            "branch_false->join",
            "branch_true->join",
            "gate->branch_false",
            "gate->branch_true",
            "side->join",
          ],
        );

        // HAS_CHILD_STEP edges for foreach -> loop -> subflow and foreach -> its onError step
        const children = await backend.query(
          `MATCH ${d().node("p", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })}-[:HAS_CHILD_STEP]->${d().node("c", "StrutWorkflowStep")}
           WHERE ${d().live("p")} AND ${d().live("c")}
           RETURN p.step_path AS parent, c.step_path AS child, c.parent_step_id AS parentAttr`,
          { ns: backend.namespace, name: "complex" },
        );
        assert.deepEqual(
          children.map((r) => [r["parent"], r["child"], r["parentAttr"]]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
          [
            ["branch_true", "branch_true.inner_loop", "branch_true"],
            ["branch_true.inner_loop", "branch_true.inner_loop.call_sub", "branch_true.inner_loop"],
            ["branch_true", "branch_true.recover", "branch_true"],
          ],
        );

        // when_gate and pinned step_version + STEP_TYPE to base StrutStep
        const stepRows = await backend.query(
          `MATCH ${d().node("s", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })}-[:STEP_TYPE]->${d().node("st", "StrutStep")}
           WHERE ${d().live("s")} AND ${d().live("st")}
           RETURN s.step_path AS path, s.step_type AS type, s.step_version AS ver, s.when_gate AS gate, st.step_type AS target`,
          { ns: backend.namespace, name: "complex" },
        );
        const byPath = new Map(stepRows.map((r) => [String(r["path"]), r]));
        assert.equal(byPath.get("side")?.["type"], "my/tool");
        assert.equal(byPath.get("side")?.["ver"], "v1");
        assert.equal(byPath.get("side")?.["target"], "my/tool");
        assert.equal(byPath.get("branch_true")?.["gate"], true);
        assert.equal(byPath.get("branch_false")?.["gate"], false);
        assert.equal(byPath.get("gate")?.["gate"], null);
        assert.equal(byPath.get("branch_true.inner_loop.call_sub")?.["target"], "subflow");

        // Backward compatibility: DEPENDS_ON still links complex -> sub.
        assert.equal((await edgesOf("DEPENDS_ON")).length, 1);
      });

      it("idempotent re-publish and deleteWorkflow soft-deletes & cleanly restores StrutWorkflowStep nodes", async () => {
        const fakeDef = (type: string) => ({ type, input: {} as never, output: {} as never, run: async () => null });
        await ws.seedBuiltinSteps({ log: fakeDef("log"), foreach: fakeDef("foreach") }, { log: "core", foreach: "core" });

        const content = `
name: lifecycle
steps:
  - id: first
    type: log
    config: { message: "1" }
  - id: batch
    type: foreach
    config:
      items: "[1, 2]"
      body:
        id: item
        type: log
        config: { message: "{{ $current }}" }
`;
        await ws.publishWorkflow("lifecycle", "v1", content);
        await ws.publishWorkflow("other", "v1", { steps: [{ id: "keep", type: "log", config: { message: "keep" } }] });

        const liveStepsFor = (wfName: string) =>
          backend.query(
            `MATCH ${d().node("s", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })} WHERE ${d().live("s")}
             RETURN s.step_path AS path, s.ref_id AS ref_id`,
            { ns: backend.namespace, name: wfName },
          );

        const initial = (await liveStepsFor("lifecycle")).sort((a, b) => String(a["path"]).localeCompare(String(b["path"])));
        assert.deepEqual(initial.map((r) => r["path"]), ["batch", "batch.item", "first"]);

        // Re-publishing identical content under a new label is idempotent (no duplicate nodes or edges).
        await ws.publishWorkflow("lifecycle", "v2", content);
        const afterRepublish = (await liveStepsFor("lifecycle")).sort((a, b) => String(a["path"]).localeCompare(String(b["path"])));
        assert.deepEqual(afterRepublish, initial);
        assert.equal((await edgesOf("FIRST_STEP")).length, 2, "one for lifecycle, one for other");
        assert.equal((await edgesOf("NEXT")).length, 1);
        assert.equal((await edgesOf("HAS_CHILD_STEP")).length, 1);

        // Deleting the workflow soft-deletes all its StrutWorkflowStep nodes (including nested), leaving other workflows intact.
        assert.equal(await ws.deleteWorkflow("lifecycle"), true);
        assert.deepEqual(await liveStepsFor("lifecycle"), []);
        assert.equal((await liveStepsFor("other")).length, 1, "other workflow's step nodes are untouched");

        const stamped = await backend.query(
          `MATCH ${d().node("s", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })}
           RETURN s.step_path AS path, s.deleted_at IS NOT NULL AS stamped`,
          { ns: backend.namespace, name: "lifecycle" },
        );
        assert.deepEqual(
          stamped.sort((a, b) => String(a["path"]).localeCompare(String(b["path"]))),
          [
            { path: "batch", stamped: true },
            { path: "batch.item", stamped: true },
            { path: "first", stamped: true },
          ],
        );

        // Re-publishing identical content restores the StrutWorkflowStep nodes (preserving ref_ids) and re-links edges cleanly.
        await ws.publishWorkflow("lifecycle", "v1", content);
        const restored = (await liveStepsFor("lifecycle")).sort((a, b) => String(a["path"]).localeCompare(String(b["path"])));
        assert.deepEqual(restored, initial, "same ref_ids restored");

        const walked = await backend.query(
          `MATCH ${d().node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$name" })}-[:FIRST_STEP]->${d().node("a", "StrutWorkflowStep")}-[:NEXT]->${d().node("b", "StrutWorkflowStep")}-[:HAS_CHILD_STEP]->${d().node("c", "StrutWorkflowStep")}-[:STEP_TYPE]->${d().node("st", "StrutStep")}
           WHERE ${d().live("v")} AND ${d().live("a")} AND ${d().live("b")} AND ${d().live("c")} AND ${d().live("st")}
           RETURN a.step_path AS a, b.step_path AS b, c.step_path AS c, st.step_type AS st`,
          { ns: backend.namespace, name: "lifecycle" },
        );
        assert.deepEqual(walked, [{ a: "first", b: "batch", c: "batch.item", st: "log" }]);
      });

      it("backfills the steps of versions published before versions had them, once", async () => {
        const stepsOf = async () =>
          (
            await backend.query(
              `MATCH ${d().node("s", "StrutWorkflowStep", { namespace: "$ns" })} WHERE ${d().live("s")} RETURN s.workflow_name AS wf, s.step_path AS path`,
              { ns: backend.namespace },
            )
          )
            .map((r) => `${r["wf"]}:${r["path"]}`)
            .sort();
        await ws.publishWorkflow("old", "v1", { steps: [{ id: "a", type: "log", config: { message: "1" } }] });
        await ws.publishWorkflow("old", "v2", { steps: [{ id: "a", type: "log", config: { message: "2" } }, { id: "b", type: "log", config: { message: "3" } }] });
        await ws.publishWorkflow("kept", "v1", { steps: [{ id: "k", type: "log", config: { message: "k" } }] });
        // The graph before this change: no step nodes, no stamp.
        await rawWrite(backend, `MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["StrutWorkflowStep"])} DETACH DELETE n`);
        await rawWrite(backend, `MATCH (m:Migration) WHERE m.migration_id STARTS WITH "strut_workflow_steps_backfill_v1" DELETE m`);
        assert.deepEqual(await stepsOf(), []);

        assert.deepEqual(await ws.backfillWorkflowSteps(() => true), { status: "stopped", versions: 0 }, "a close ends it, unstamped");
        assert.deepEqual(await ws.backfillWorkflowSteps(), { status: "done", versions: 3 });
        assert.deepEqual(await stepsOf(), ["kept:k", "old:a", "old:a", "old:b"]);
        assert.equal((await edgesOf("FIRST_STEP")).length, 3);
        assert.equal((await edgesOf("NEXT")).length, 1);
        assert.deepEqual(await ws.backfillWorkflowSteps(), { status: "already_done", versions: 0 });
      });

      it("links a workflow's steps to a custom step published after it", async () => {
        await ws.publishWorkflow("early", "v1", { steps: [{ id: "x", type: "custom/late", config: {} }] });
        assert.equal((await edgesOf("STEP_TYPE")).length, 0, "no type node yet");
        await ws.publishStep("custom/late", STEP("custom/late"));
        const linked = await backend.query(
          `MATCH ${d().node("s", "StrutWorkflowStep", { namespace: "$ns", step_id: "$id" })}-[:STEP_TYPE]->${d().node("t", "StrutStep")} RETURN t.step_type AS type`,
          { ns: backend.namespace, id: "x" },
        );
        assert.deepEqual(linked.map((r) => r["type"]), ["custom/late"]);
      });
    });
  });
}
