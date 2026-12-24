/**
 * The cut (`cut.ts`): a run that replays a past job reads the graph as it was
 * when that job began. Every read is made through the steps a run calls, on
 * both backends: a node or an edge made after the cut is not there, a hidden
 * node answers as one that does not exist, and what cannot be held to the cut
 * is refused. So is every write.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import { ClaimsWriter } from "./claims-writer.js";
import { ClaimsReader } from "./claims.js";
import { onBranch } from "./branch.js";
import { NO_CUT, cutSql, graphCutOf, readsOnly } from "./cut.js";
import { createBranches } from "../branches.js";
import { landPages } from "../branch-merge.js";
import { conceptFilesAsOf } from "../job-case.js";
import { createKnowledge, type KnowledgeCapability } from "../knowledge.js";
import { duplicatePairs } from "./merge.js";
import { NodeWriter } from "./node-writer.js";
import { checkedGraph } from "./raw-writes.js";
import { boundsOf, graphFor, graphView, parseGraphReaders, withBranch, withCut, withEval } from "./scope.js";
import { seedStrutDomain } from "./schema-seed.js";
import { assertEdge } from "./temporal.js";
import { seedConceptSchema, testBackends } from "./test-util.js";
import concept from "../steps/lib/context/concept.js";
import graphAssert from "../steps/lib/graph/assert.js";
import graphCount from "../steps/lib/graph/count.js";
import createBatchTriplet from "../steps/lib/graph/create-batch-triplet.js";
import createNode from "../steps/lib/graph/create-node.js";
import createSchema from "../steps/lib/graph/create-schema.js";
import createTriplet from "../steps/lib/graph/create-triplet.js";
import deleteEdge from "../steps/lib/graph/delete-edge.js";
import deleteNode from "../steps/lib/graph/delete-node.js";
import editEdge from "../steps/lib/graph/edit-edge.js";
import editNode from "../steps/lib/graph/edit-node.js";
import graphFind from "../steps/lib/graph/find.js";
import graphEdges from "../steps/lib/graph/graph-edges.js";
import graphGetBatched from "../steps/lib/graph/graph-get-batched.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import graphNeighbors from "../steps/lib/graph/graph-neighbors.js";
import graphSearch from "../steps/lib/graph/graph-search.js";
import graphQuery from "../steps/lib/graph/query.js";
import graphMerge from "../steps/lib/graph/merge.js";
import moveNode from "../steps/lib/graph/move-node.js";
import registerNamespace from "../steps/lib/graph/register-namespace.js";
import restoreNode from "../steps/lib/graph/restore-node.js";
import graphResolve from "../steps/lib/graph/resolve.js";
import { graphCtx } from "../steps/lib/graph/_shared.js";
import { runWalk } from "../steps/lib/graph/walk.js";
import type { Evaluate } from "../evaluate.js";

type Any = Record<string, any>;
const tick = () => new Promise((r) => setTimeout(r, 15));

describe("a cut as query text", () => {
  it("is nothing without one, so an ordinary read's statement is what it was", () => {
    for (const kind of ["neo4j", "ladybug"] as const) assert.equal(cutSql(kind, undefined), NO_CUT);
    assert.equal(NO_CUT.node("n") + NO_CUT.edge("r"), "");
    assert.deepEqual(NO_CUT.params, {});
    assert.equal(graphCutOf(undefined), undefined);
    assert.equal(graphCutOf({ cut: "not a time" }), undefined);
    assert.deepEqual(graphCutOf({ cut: "2026-02-01T00:00:00.000Z", pages: [] }), { before: Date.UTC(2026, 1, 1) });
  });
});

for (const tb of testBackends()) describe(`a run with a cut reads the graph as it was, on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let cut = "";
  let dir = "";
  /** Made before the cut, and after it. */
  const id: Record<string, string> = {};
  const page = async (name: string, data: Any = {}) => (id[name] = (await b.nodes.write({ type: "Concept", data: { name, description: `${name} of the harbour`, docs: `About ${name}.`, ...data } })).ref_id);
  const under = (parent: string, child: string) => b.edges.write({ edge: "PARENT_OF", source_ref_id: id[parent]!, target_ref_id: id[child]! });

  /** A step called by a run with the cut, or by an ordinary one: the graph as the runner hands it, and as `graphCtx` holds one a step opened. */
  const ctxOf = (graph: GraphBackend, trial?: Any): any => ({ runId: "r-1", path: "job/s", workflow: "job", scope: {}, input: undefined, emit: async () => {}, services: { graph }, ...(trial ? { trial } : {}) });
  const then = () => ctxOf(withCut(b, graphCutOf({ cut })));
  const now = () => ctxOf(b);
  const run = async (step: { run: (cfg: any, ctx: any) => Promise<unknown> }, cfg: Any, ctx: any): Promise<any> => step.run(cfg, ctx);
  const names = (nodes: Any[]) => nodes.map((n) => n["name"] ?? n["properties"]?.name).sort();

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-cut-"));
    b = await tb.open();
    await tb.wipe(b);
    await seedStrutDomain(b);
    await seedConceptSchema(b);
    b.schemas.invalidate();
    // Then: Harbour lists Pier. Beacon stands alone.
    for (const name of ["Harbour", "Pier", "Beacon", "Moor"]) await page(name);
    await under("Harbour", "Pier");
    await tick();
    cut = new Date().toISOString();
    await tick();
    // Since: a page under Harbour, one it alone leads to, and a link between two old pages.
    await page("Lantern");
    await under("Harbour", "Lantern");
    await under("Lantern", "Moor");
    await under("Harbour", "Beacon");
  });
  after(async () => {
    await tb.close(b);
    await rm(dir, { recursive: true, force: true });
  });

  it("get and the batched get: a node made since answers as one that does not exist", async () => {
    const hidden = await run(graphGet, { ref_id: id["Lantern"] }, then());
    const none = await run(graphGet, { ref_id: "00000000-0000-4000-8000-000000000000" }, then());
    assert.equal(typeof hidden, "string");
    assert.equal(String(hidden).replace(id["Lantern"]!, "X"), String(none).replace("00000000-0000-4000-8000-000000000000", "X"));
    assert.equal(await run(graphGet, { node_type: "Concept", name: "Lantern" }, then()), String(await run(graphGet, { node_type: "Concept", name: "Nowhere" }, then())).replace("Nowhere", "Lantern"));
    assert.equal((await run(graphGet, { ref_id: id["Lantern"] }, now())).name, "Lantern");

    const both = async (ref: string, ctx: any) => JSON.stringify(await run(graphGetBatched, { ref_ids: [id["Harbour"], ref] }, ctx)).replaceAll(ref, "X");
    assert.equal(await both(id["Lantern"]!, then()), await both("00000000-0000-4000-8000-000000000000", then()));
    assert.match(await both(id["Lantern"]!, now()), /"Lantern"/);
  });

  it("edges and their counts: one made since is not counted, even between two old nodes", async () => {
    assert.deepEqual((await run(graphGet, { ref_id: id["Harbour"] }, then())).edges, { PARENT_OF: 1 });
    assert.deepEqual((await run(graphGet, { ref_id: id["Harbour"] }, now())).edges, { PARENT_OF: 3 });
    assert.deepEqual((await run(graphGet, { ref_id: id["Beacon"] }, then())).edges, {});
    const opened = await run(graphGet, { ref_id: id["Harbour"], children: "PARENT_OF" }, then());
    assert.deepEqual(names(opened.children), ["Pier"]);

    const view = withCut(b, graphCutOf({ cut }));
    const near = await view.reader.neighbors(id["Harbour"]!, { include_edge_counts: true });
    assert.deepEqual(near.nodes.map((n) => n.ref_id).sort(), [id["Harbour"]!, id["Pier"]!].sort());
    assert.equal(near.edges.length, 1);
    assert.deepEqual(near.nodes.find((n) => n.ref_id === id["Harbour"])?.edges, { PARENT_OF: 1 });
    assert.deepEqual((await view.reader.edgesAmong([id["Harbour"]!, id["Beacon"]!, id["Pier"]!])).edges, [{ source: id["Harbour"]!, target: id["Pier"]!, edge_type: "PARENT_OF" }]);
    assert.deepEqual(await view.reader.incoming([id["Beacon"]!, id["Moor"]!], "PARENT_OF"), []);
    assert.equal((await b.reader.incoming([id["Beacon"]!, id["Moor"]!], "PARENT_OF")).length, 2);
    const under = async (reader: typeof b.reader) => (await reader.outgoing([id["Harbour"]!, id["Lantern"]!], "PARENT_OF")).map((x) => x.node.properties["name"]).sort();
    assert.deepEqual(await under(view.reader), ["Pier"]);
    assert.deepEqual(await under(b.reader), ["Beacon", "Lantern", "Moor", "Pier"]);

    assert.ok(!JSON.stringify(await run(graphNeighbors, { ref_id: id["Harbour"] }, then())).includes(id["Lantern"]!));
    assert.ok(JSON.stringify(await run(graphNeighbors, { ref_id: id["Harbour"] }, now())).includes(id["Lantern"]!));
    assert.ok(!JSON.stringify(await run(graphEdges, { ref_ids: [id["Harbour"], id["Beacon"]] }, then())).includes("PARENT_OF"));
  });

  it("count and find", async () => {
    const at = async (ctx: any) => {
      const c = await run(graphCount, {}, ctx);
      return [c.nodes.by_type["Concept"], c.edges.by_type["PARENT_OF"]];
    };
    assert.deepEqual(await at(then()), [4, 1]);
    assert.deepEqual(await at(now()), [5, 4]);
    const found = await run(graphFind, { node_type: "Concept", count: true }, then());
    assert.deepEqual([names(found.nodes), found.total], [["Beacon", "Harbour", "Moor", "Pier"], 4]);
    assert.equal((await run(graphFind, { node_type: "Concept", where: { name: "Lantern" }, count: true }, then())).total, 0);
    assert.equal((await run(graphFind, { node_type: "Concept", count: true }, now())).total, 5);
  });

  it("search, by words and by a link", async () => {
    const hits = async (cfg: Any, ctx: any) => names((await b.reader.withScope!({ ...(ctx ? { cut: graphCutOf({ cut })! } : {}) }).search(cfg)).nodes);
    assert.ok((await hits({ q: "Lantern" }, null)).includes("Lantern"));
    assert.ok(!(await hits({ q: "Lantern" }, true)).includes("Lantern"));
    assert.ok(!JSON.stringify(await run(graphSearch, { query: "Lantern harbour", limit: 10 }, then())).includes(id["Lantern"]!));
    // Harbour is found by its new link now, and was not linked to one then.
    assert.deepEqual(await hits({ q: "Beacon", linked: ["PARENT_OF<Concept"] }, null), ["Beacon"]);
    assert.deepEqual(await hits({ q: "Beacon", linked: ["PARENT_OF<Concept"] }, true), []);
  });

  it("a walk does not reach a node made since, nor an old one only a later node or link leads to", async () => {
    // Every candidate kept and expanded, never enough: all the walk can reach, through the graph its step reads.
    const evaluate = (async ({ questions }: { questions: Record<string, Any> }) => ({
      answers: Object.fromEntries(
        Object.entries(questions).map(([k, q]) => [k, q["type"] === "choice" ? { type: "choice", choice: Object.keys(q["criteria"]).find((x) => x !== "none") ?? "none" } : { type: "boolean", probability: k === "sufficient" ? 0 : 0.9 }]),
      ),
      usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 },
    })) as unknown as Evaluate;
    const walk = async (ctx: any) =>
      JSON.stringify(await runWalk({ goal: "the harbour", start: [id["Harbour"]!], maxHops: 12, maxNodes: 25, threshold: 0.5 }, { reader: (await graphCtx(ctx)).reader, evaluate }));
    const was = await walk(then());
    assert.ok(was.includes(id["Pier"]!), was.slice(0, 400));
    for (const name of ["Lantern", "Moor", "Beacon"]) assert.ok(!was.includes(id[name]!), `${name} is reached: ${was.slice(0, 600)}`);
    const is = await walk(now());
    for (const name of ["Lantern", "Moor", "Beacon"]) assert.ok(is.includes(id[name]!), name);
  });

  it("a page opened by name (context/concept), with the list of those under it", async () => {
    const open = async (name: string, ctx: any) => JSON.stringify(await run(concept, concept.input.parse({ name, frame: false }), ctx).catch((e: Error) => e.message));
    assert.match(await open("Harbour", then()), /Pier/);
    assert.doesNotMatch(await open("Harbour", then()), /Lantern|Beacon/);
    assert.match(await open("Harbour", now()), /Lantern/);
    assert.equal((await open("Lantern", then())).replaceAll("Lantern", "X"), (await open("Nowhere", then())).replaceAll("Nowhere", "X"));
  });

  it("the Knowledge door: a page, its links and its claims; a status is not said, and the list of them is refused", async () => {
    const writer = new ClaimsWriter(b);
    const reader = new ClaimsReader(b);
    await writer.addClaim({ subjects: [{ kind: "concept", name: "Harbour" }], text: "Said since the cut.", checks: [{ name: "Look", description: "Look at the harbour.", run_when: "run", policy: "manual" }] } as never);
    const claims = { reader, listClaims: async () => ({ ok: true, claims: [{ id: "c", text: "Said since the cut.", status: "refuted" }] }) };
    const knowledge = createKnowledge({ graph: b, claims, verifier: {}, store: {} } as never);
    assert.deepEqual((await knowledge.page("Harbour"))!.children.map((c) => c.name), ["Beacon", "Lantern", "Pier"]);
    assert.equal((await knowledge.page("Harbour"))!.claims.length, 1);
    const was = knowledge.asOf!(graphCutOf({ cut })!);
    const read = (await was.page("Harbour"))!;
    assert.deepEqual([read.children, read.claims], [[{ name: "Pier", description: "Pier of the harbour" }], []]);
    assert.deepEqual((await was.page("Beacon"))!.parents, []);
    assert.equal(await was.page("Lantern"), null);
    await assert.rejects(was.claims(), /knowledge\/claims is off in a test on a past job/);
    const later = (await knowledge.asOf!({ before: Date.now() + 60_000 }).page("Harbour"))!;
    assert.deepEqual(later.claims.map((c) => [c.text, c.status]), [["Said since the cut.", "unknown"]]);
  });

  it("the pages a test is about are there whenever they were made, in their places; nothing else is", async () => {
    const view = ctxOf(withCut(b, graphCutOf({ cut, pages: ["Lantern"] })));
    assert.equal((await run(graphGet, { ref_id: id["Lantern"] }, view)).name, "Lantern");
    assert.deepEqual(names((await run(graphGet, { ref_id: id["Harbour"], children: "PARENT_OF" }, view)).children), ["Lantern", "Pier"]);
    assert.deepEqual((await run(graphGet, { ref_id: id["Beacon"] }, view)).edges, {});
    assert.deepEqual((await run(graphCount, {}, view)).nodes.by_type["Concept"], 5);
    // Their own text and where they are, not what was put under them since: neither a page made then nor an older one.
    const tested = async (name: string) => names((await run(graphGet, { ref_id: id[name], children: "PARENT_OF" }, ctxOf(withCut(b, graphCutOf({ cut, pages: [name] }))))).children);
    assert.deepEqual([await tested("Harbour"), await tested("Lantern")], [["Pier"], []]);
  });

  it("a page strut ships and the cut hides is not read from its file; one no graph holds is, without the hidden ones under it", async () => {
    const file = (name: string, children: string[] = [], parents: string[] = []) => ({
      ref_id: `file:${name}`, name, attributes: { description: `${name}, as shipped` }, docs: `${name}, as shipped.`, parents,
      children: children.map((c) => ({ ref_id: `file:${c}`, name: c })),
    });
    const shipped = [file("Lantern", [], ["Tides"]), file("Pier", [], ["Tides"]), file("Tides", ["Lantern", "Pier"])];
    const files = { get: async (ask: string) => shipped.find((p) => p.name === ask || p.ref_id === ask) };
    const shipping = (trial?: Any, graph = b) => {
      const held = graphCutOf({ cut, ...trial })!;
      const ctx = ctxOf(withCut(graph, held));
      return { ...ctx, services: { ...ctx.services, conceptFiles: conceptFilesAsOf(files, graph, held) } };
    };
    const open = (name: string, ctx: any) => run(graphGet, { node_type: "Concept", name, children: "PARENT_OF" }, ctx);
    const text = async (name: string, ctx: any) => (await run(concept, concept.input.parse({ name, frame: false }), ctx)).text;
    // Made since: neither the graph's page nor the shipped one, by its name or by its file's ref_id.
    assert.match(String(await open("Lantern", shipping())), /not found/);
    assert.match(String(await run(graphGet, { ref_id: "file:Lantern" }, shipping())), /not found/);
    assert.equal(await text("Lantern", shipping()), "");
    // Held by no graph: its file, as in any run, but for the page hidden under it.
    const tides = await open("Tides", shipping());
    assert.deepEqual([tides.source, tides.properties.docs, names(tides.children)], ["file", "Tides, as shipped.", ["Pier"]]);
    assert.match(await text("Tides", shipping()), /Tides, as shipped/);
    // Read as it is now: the graph's, and listed.
    const now = shipping({ pages: ["Lantern"] });
    assert.equal((await open("Lantern", now)).properties.docs, "About Lantern.");
    assert.deepEqual(names((await open("Tides", now)).children), ["Lantern", "Pier"]);
    // A graph that cannot say whether it holds the page: no file either, but for one read as it is now.
    const down = { ...b, reader: new Proxy(b.reader, { get: (t, k) => (k === "getNodeByKey" ? async () => Promise.reject(new Error("no connection")) : Reflect.get(t, k)) }) } as GraphBackend;
    const held = (pages?: string[]) => conceptFilesAsOf(files, down, graphCutOf({ cut, pages })!);
    assert.deepEqual([await held().get("Tides"), (await held(["Tides"]).get("Tides"))?.docs], [undefined, "Tides, as shipped."]);
  });

  /** Every step that writes the graph, on the pages of `at`. */
  const writes = (at: Record<"parent" | "child" | "other" | "gone", string>, name: string): Array<[string, { input: { parse(v: unknown): any }; run: (cfg: any, ctx: any) => Promise<unknown> }, Any]> => [
    ["create a node", createNode, { node_type: "Concept", node_data: { name, description: `${name}, noted`, docs: "Mine." } }],
    ["edit a node", editNode, { ref_id: at.other, node_data: { description: `${name} changed it` } }],
    ["link two nodes", createTriplet, { source_ref_id: at.parent, edge_type: "PARENT_OF", target_ref_id: at.child }],
    ["link many", createBatchTriplet, { triplets: [{ source_ref_id: at.parent, edge_type: "PARENT_OF", target_ref_id: at.other }] }],
    ["edit a link", editEdge, { source_ref_id: at.parent, edge_type: "PARENT_OF", target_ref_id: at.child, edge_data: { weight: 2 } }],
    ["move a node", moveNode, { ref_id: at.child, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: at.other }],
    ["delete a link", deleteEdge, { source_ref_id: at.parent, edge_type: "PARENT_OF", target_ref_id: at.other }],
    ["make a type", createSchema, { type: `${name}Type`, attributes: { name: "string" }, key_spec: "name" }],
    ["register a namespace", registerNamespace, { namespace: name.toLowerCase() }],
    ["delete a node", deleteNode, { ref_id: at.gone }],
    ...(tb.kind === "ladybug"
      ? ([
          ["bring a node back", restoreNode, { ref_id: at.gone }],
          ["merge two nodes", graphMerge, { keep: at.other, duplicate: at.gone }],
        ] as never[])
      : []),
  ];
  const REFUSED = /this run is a test of a past job, so nothing is written or published\. Do not try another way\. Say in your reply what you would have written or published/;
  /** All the graph holds, but for what is worked out in the background. */
  const held = async () => {
    const nodes = await b.query("MATCH (n) WHERE n.ref_id IS NOT NULL RETURN n.ref_id AS r ORDER BY r");
    const said = await Promise.all(["Harbour", "Pier", "Beacon", "Moor", "Lantern"].map((name) => b.reader.getNode(id[name]!)));
    const [links] = await b.query("MATCH ()-[r]->() RETURN count(r) AS c");
    return JSON.stringify([nodes, said.map((n) => n!.properties), Number(links!["c"]), await b.reader.listNamespaces()]);
  };

  it("writes nothing: every step that writes the graph is refused, saying why, and nothing changed", async () => {
    const at = { parent: id["Harbour"]!, child: id["Pier"]!, other: id["Beacon"]!, gone: id["Moor"]! };
    const before = await held();
    for (const [what, step, cfg] of writes(at, "Buoy")) {
      const said = await run(step, step.input.parse(cfg), then()).catch((e: Error) => e.message);
      assert.match(JSON.stringify(said), REFUSED, what);
    }
    // One given the name of a page it cannot see hears the same: not that there is one.
    const taken = String(await run(createNode, createNode.input.parse({ node_type: "Concept", node_data: { name: "Lantern", description: "Lit.", docs: "Mine." } }), then()));
    assert.match(taken, REFUSED);
    assert.ok(!taken.includes(id["Lantern"]!));
    assert.equal(await held(), before);
  });

  it("is refused whatever the writer: the writers and the engine themselves, one written later, and in every view", async () => {
    const at = graphCutOf({ cut });
    const vault = { all: () => new Map([["vault", "acme/vault"]]) };
    const branch = "branch-none";
    const views: Record<string, GraphBackend> = {
      "the run's": withCut(b, at),
      "one a step opened": graphFor(b, { trial: { cut } }),
      "a list's, with a private domain": graphFor(withCut(graphView(b, undefined, undefined, vault), at), undefined),
      "a cut on a guarded one": withCut(graphFor(graphView(b, undefined, undefined, vault), undefined), at),
      "a branch's": withCut(onBranch(b, branch), at),
      "a step strut does not ship": checkedGraph(withCut(b, at), undefined),
    };
    const before = await held();
    const gull = { type: "Concept", data: { name: "Cormorant", description: "a bird", docs: "Never." } };
    for (const [name, view] of Object.entries(views)) {
      const { nodes, edges } = view;
      for (const [what, write] of Object.entries<() => Promise<unknown>>({
        write: () => nodes.write(gull),
        upsert: () => nodes.write(gull, "upsert"),
        writeMany: () => nodes.writeMany([gull]),
        update: () => nodes.update(id["Pier"]!, { set: { docs: "Never." } }),
        softDelete: () => nodes.softDelete(id["Pier"]!),
        deleteNode: () => nodes.deleteNode(id["Pier"]!),
        link: () => edges.write({ edge: "PARENT_OF", source_ref_id: id["Beacon"]!, target_ref_id: id["Moor"]! }),
        unlink: () => edges.delete({ edge: "PARENT_OF", source_ref_id: id["Harbour"]!, target_ref_id: id["Pier"]! }),
        move: () => edges.move({ edge: "PARENT_OF", ref_id: id["Pier"]!, to_ref_id: id["Beacon"]! } as never),
        "an edge type": () => view.schemas.createEdgeSchema("Concept", "NEAR", "Concept"),
        "a type": () => view.schemaSource.createSchema({ type: "Never" }),
        "the engine's own delete": () => view.nodeEngine.softDelete(id["Pier"]!, b.namespace, {}),
        "the engine's own unlink": () => view.edgeEngine.delete("none"),
        "a transaction": () => view.tx((tx) => tx.run("MATCH (n) SET n.docs = 'Never.'")),
        "a new writer on it": () => new NodeWriter(view, { resolver: view.schemas }).write(gull),
      })) {
        await assert.rejects(write(), REFUSED, `${name}: ${what}`);
      }
      assert.deepEqual([(view as Any)["bolt"], (view as Any)["lbug"]], [undefined, undefined], name);
      assert.ok(await view.schemas.schema("Concept"), "what a type is, it reads");
    }
    const later = readsOnly({ found: async () => 1, writeLater: async () => 2, kind: "x" }, ["found"]);
    assert.deepEqual([await later.found(), later.kind], [1, "x"]);
    await assert.rejects(later.writeLater(), REFUSED);
    assert.equal(await held(), before);
  });

  it("raw reads are refused, a read that forgets the cut too, and a step strut does not ship has no way round", async () => {
    const view = withCut(b, graphCutOf({ cut }));
    const why = /raw graph queries are off in a test on a past job/;
    await assert.rejects(run(graphQuery, { cypher: "MATCH (n) RETURN count(n) AS c" }, then()), why);
    await assert.rejects(view.query("MATCH (n) RETURN count(n) AS c"), why);
    const bounds = boundsOf(view)!;
    await assert.rejects(bounds.query("MATCH (n) RETURN count(n) AS c"), why);
    const custom = checkedGraph(view, undefined);
    await assert.rejects(custom.query("MATCH (n) RETURN count(n) AS c"), why);
    await assert.rejects(custom.tx((tx) => tx.run("MATCH (n) RETURN count(n) AS c")), REFUSED);
    assert.equal(await custom.reader.getNode(id["Lantern"]!), null);
    assert.equal(Number((await b.query("MATCH (n) RETURN count(n) > 0 AS c"))[0]!["c"]), 1);
  });

  it("holds through every view made from one, and a graph a step opened itself", async () => {
    const at = graphCutOf({ cut });
    const lists = parseGraphReaders({ jobs: { namespaces: ["*"] }, builder: { namespaces: ["*"] } });
    const views = {
      "an eval's": withEval(withCut(b, at), () => true),
      "a cut on an eval's": withCut(withEval(b, () => true), at),
      "a reader's list": graphView(withCut(b, at), lists),
      "a cut on a list": withCut(graphView(b, lists), at),
      "a step's": graphFor(withCut(graphView(b, lists), at), { exclude_domains: ["strut"] } as never),
      "one a step opened": graphFor(b, { trial: { cut } }),
    };
    for (const [name, view] of Object.entries(views)) {
      assert.equal(await view.reader.getNode(id["Lantern"]!), null, name);
      assert.ok(await view.reader.getNode(id["Pier"]!), name);
      await assert.rejects(view.query("MATCH (n) RETURN n"), /in a test on a past job/, name);
    }
    assert.equal(withCut(b, undefined), b, "no cut: the backend as it is");
    assert.equal(graphFor(b, { trial: {} }), b);
  });

  it("a node made before and changed since is seen as it is now", async () => {
    await b.nodes.update(id["Pier"]!, { set: { docs: "Rebuilt in stone." } });
    assert.equal((await run(graphGet, { ref_id: id["Pier"] }, then())).properties.docs, "Rebuilt in stone.");
  });

  it("a Concept branch's pages and links are dated as main's: a run on it with a cut reads what main held", async () => {
    const branches = createBranches({ dataDir: dir, graph: b, inFlight: () => false });
    const made = await branches.create({ name: "quay" });
    assert.deepEqual([made.pages, made.links], [5, 4]);
    const knowledge = createKnowledge({ graph: b, claims: { reader: new ClaimsReader(b), listClaims: async () => ({ ok: true, claims: [] }) }, verifier: {}, store: {} } as never);
    const door = (k: KnowledgeCapability) => k.page("Harbour").then((p) => p!.children.map((c) => c.name));
    const branch = knowledge.onBranch!(made.namespace);
    assert.deepEqual(await door(branch), ["Beacon", "Lantern", "Pier"]);
    assert.deepEqual(await door(branch.asOf!(graphCutOf({ cut })!)), ["Pier"]);
    assert.throws(() => branch.onBranch!("branch-other"), /stays on it/);
    const view = ctxOf(withCut(withBranch(b, made.namespace), graphCutOf({ cut })));
    const root = await run(graphGet, { node_type: "Concept", name: "Harbour", children: "PARENT_OF" }, view);
    assert.notEqual(root.ref_id, id["Harbour"], "the branch's copy");
    assert.deepEqual(names(root.children), ["Pier"]);
    assert.equal(typeof (await run(graphGet, { node_type: "Concept", name: "Lantern" }, view)), "string");
    await branches.drop("quay");
  });

  /** The pages under `name`, as a run with a cut at `at` opens it. */
  const childrenAt = async (at: string, name: string, more: Any = {}, graph: GraphBackend = b) =>
    names((await run(graphGet, { node_type: "Concept", name, children: "PARENT_OF" }, ctxOf(withCut(graph, graphCutOf({ cut: at, ...more }))))).children);

  it("what was gone at the cut is not there, though it has been written again since; what went and came back since is", async () => {
    const back = async (name: string) => {
      await tick();
      await b.nodes.write({ type: "Concept", data: { name, docs: `${name}, written again.` } }, "upsert");
    };
    const link = async (child: string) => (await b.edges.write({ edge: "PARENT_OF", source_ref_id: id["Quay"]!, target_ref_id: id[child]! })).ref_id;
    for (const name of ["Quay", "Early", "Gone", "Blink", "Loose"]) await page(name);
    for (const name of ["Early", "Gone", "Blink"]) await link(name);
    const loose = await link("Loose");
    await b.nodes.deleteNode(id["Early"]!);
    await back("Early");
    await link("Early");
    await b.nodes.deleteNode(id["Gone"]!);
    await b.edges.delete({ ref_id: loose, edge: "PARENT_OF" });
    await tick();
    const mid = new Date().toISOString();
    await tick();
    await back("Gone");
    await link("Gone");
    await link("Loose");
    await b.nodes.deleteNode(id["Blink"]!);
    await back("Blink");
    const at = async (name: string, graph: GraphBackend = b) => {
      const r = await run(graphGet, { node_type: "Concept", name }, ctxOf(withCut(graph, graphCutOf({ cut: mid }))));
      return typeof r === "string" ? null : r.properties.docs;
    };
    assert.equal((await run(graphGet, { node_type: "Concept", name: "Gone" }, now())).ref_id, id["Gone"], "the same node, back");
    assert.deepEqual(await Promise.all(["Early", "Gone", "Blink", "Loose"].map((n) => at(n))), ["Early, written again.", null, "Blink, written again.", "About Loose."]);
    assert.equal(typeof (await run(graphGet, { ref_id: id["Gone"] }, ctxOf(withCut(b, graphCutOf({ cut: mid }))))), "string");
    const then = await childrenAt(mid, "Quay");
    assert.deepEqual([then.includes("Early"), then.includes("Gone"), then.includes("Loose")], [true, false, false]);
    assert.ok((await childrenAt(mid, "Quay", { pages: ["Gone"] })).includes("Gone"), "a page read as it is now is");
    // What it is on no response: a stamp of strut's own.
    const plain = await run(graphGet, { node_type: "Concept", name: "Gone" }, now());
    assert.doesNotMatch(JSON.stringify([plain, await b.reader.neighbors(id["Quay"]!)]), /deleted_(from|until|at)/);
    // And on a branch made of it since.
    const branches = createBranches({ dataDir: dir, graph: b, inFlight: () => false });
    const branch = withBranch(b, (await branches.create({ name: "back" })).namespace);
    assert.deepEqual(await Promise.all(["Early", "Gone", "Blink"].map((n) => at(n, branch))), ["Early, written again.", null, "Blink, written again."]);
    assert.deepEqual(await childrenAt(mid, "Quay", {}, branch), then);
    await branches.drop("back");
  });

  it("a page moved since is where it is now, by a move or by a branch's merge, with what is under it", async () => {
    for (const name of ["North", "South", "Buoys", "Bell", "Wreck", "Chart"]) await page(name);
    await under("North", "Buoys");
    await under("Buoys", "Bell");
    await under("North", "Chart");
    await tick();
    const mid = new Date().toISOString();
    await tick();
    await page("Fresh");
    await under("North", "Fresh");
    await under("South", "Wreck");
    const move = (name: string) => run(moveNode, moveNode.input.parse({ ref_id: id[name]!, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: id["South"]! }), now());
    assert.equal((await move("Buoys")).status, "Success");
    assert.equal((await move("Fresh")).status, "Success");
    assert.deepEqual([await childrenAt(mid, "North"), await childrenAt(mid, "South"), await childrenAt(mid, "Buoys")], [["Chart"], ["Buoys"], ["Bell"]], "the one that was there; neither a page made since nor a link to an old one");
    const walked = await run(graphGet, { node_type: "Concept", name: "Bell", children: "PARENT_OF" }, ctxOf(withCut(b, graphCutOf({ cut: mid }))));
    assert.deepEqual(walked.paths, [["South", "Buoys"]]);
    // Moved back over the link the first move left.
    await run(moveNode, moveNode.input.parse({ ref_id: id["Buoys"]!, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: id["North"]! }), now());
    assert.deepEqual([await childrenAt(mid, "North"), await childrenAt(mid, "South")], [["Buoys", "Chart"], []]);

    const as = (parents: string[]) => ({ name: "Chart", attributes: {}, docs: "About Chart.", parents });
    assert.deepEqual(await landPages(b, [{ name: "Chart", path: "Chart.md", change: "edited", before: as(["North"]), after: as(["South"]) }] as never), []);
    assert.deepEqual([await childrenAt(mid, "North"), await childrenAt(mid, "South")], [["Buoys"], ["Chart"]]);
  });

  it("on a file: resolve, duplicates and a fact's evidence", { skip: tb.kind !== "ladybug" && "a LadybugDB graph's reads" }, async () => {
    await b.schemas.createEdgeSchema("Person", "WORKS_WITH", "Person", { temporal: true, cardinality: "many" });
    const person = async (name: string) => (await b.nodes.write({ type: "Person", data: { name } })).ref_id;
    const fact = async (s: string, t: string, text: string) => assertEdge(b, b.schemas, { edge: "WORKS_WITH", source_ref_id: s, target_ref_id: t, text });
    const ada = await person("Ada Quill");
    const bo = await person("Bo Marsh");
    await fact(ada, bo, "Ada works with Bo.");
    await tick();
    const mid = new Date().toISOString();
    await tick();
    const twin = await person("Ada Quil");
    await fact(bo, twin, "Bo works with another Ada.");
    const was = ctxOf(withCut(b, graphCutOf({ cut: mid })));
    assert.equal((await run(graphResolve, { node_type: "Person", name: "Ada Quill" }, was)).match?.ref_id, ada);
    assert.ok(!JSON.stringify(await run(graphResolve, { node_type: "Person", name: "Ada Quil" }, was)).includes(twin));
    assert.ok(!JSON.stringify(await run(graphResolve, { name: "Ada Quil" }, was)).includes(twin));
    assert.equal((await run(graphResolve, { node_type: "Person", name: "Ada Quil" }, now())).match?.ref_id, twin);
    const ns = b.namespace;
    const pairs = (g: GraphBackend) => duplicatePairs(g, ns).then((p) => p.filter((x) => [x.a.ref_id, x.b.ref_id].includes(twin)).length);
    assert.equal(await pairs(was.services.graph), 0);
    const facts = async (g: GraphBackend) => (await g.reader.neighbors(bo, { trust: true } as never)).edges.length;
    assert.deepEqual([await facts(was.services.graph), await facts(b)], [1, 2]);
  });

  it("on a file: no fact is asserted, so none held since is told or ended, and nothing is made", { skip: tb.kind !== "ladybug" && "facts are a LadybugDB graph's" }, async () => {
    await b.schemas.createEdgeSchema("Person", "RENTS_FROM", "Person", { temporal: true, cardinality: "one" });
    const [cy, dee, eli] = (await b.nodes.writeMany(["Cy Vane", "Dee Holt", "Eli Marr"].map((name) => ({ type: "Person", data: { name } })))).map((n) => n.ref_id) as [string, string, string];
    await tick();
    const mid = new Date().toISOString();
    await tick();
    const text = "Cy rents from Dee since the spring.";
    await assertEdge(b, b.schemas, { edge: "RENTS_FROM", source_ref_id: cy, target_ref_id: dee, text });
    const was = ctxOf(withCut(b, graphCutOf({ cut: mid })));
    const held = async () => JSON.stringify(await b.query("MATCH (:Node {ref_id: $id})-[r:RENTS_FROM]->(t) RETURN t.ref_id AS t, r.text AS text, r.expired_at AS ended, r.sources AS sources", { id: cy }));
    const before = await held();
    const fact = { source_ref_id: cy, edge_type: "RENTS_FROM", target_ref_id: eli, text: "Cy rents from Eli." };
    for (const cfg of [
      fact,
      { ...fact, between: [{ text }] },
      { source_type: "Person", source_data: { name: "Fay Reed" }, edge_type: "RENTS_FROM", target_ref_id: eli, text: "Fay rents from Eli." },
      { facts: [fact] },
    ]) {
      const said = JSON.stringify(await run(graphAssert, graphAssert.input.parse(cfg), was));
      assert.match(said, REFUSED);
      assert.doesNotMatch(said, /spring|held_text|ref_id/);
    }
    assert.equal(await held(), before);
    assert.equal((await run(graphFind, { type: "Person", where: { name: "Fay Reed" } }, now())).nodes?.length ?? 0, 0, "no end of it made either");
    await assert.rejects(assertEdge(was.services.graph, b.schemas, { edge: "RENTS_FROM", source_ref_id: cy, target_ref_id: eli, text: "Cy rents from Eli." }), REFUSED, "a step strut does not ship, too");
  });

  it("the same writes land in an ordinary run, and in a test that is not of a past job", async () => {
    for (const [name, ctx] of [["Gull", now()], ["Tern", ctxOf(withEval(b, () => true), { case: "c1", claims: [] })]] as const) {
      const [parent, child, other, gone] = (await b.nodes.writeMany(["parent", "child", "other", "gone"].map((x) => ({ type: "Concept", data: { name: `${name} ${x}`, description: x, docs: x } })))).map((n) => n.ref_id) as [string, string, string, string];
      for (const [what, step, cfg] of writes({ parent, child, other, gone }, name)) {
        const said = JSON.stringify(await run(step, step.input.parse(cfg), ctx));
        assert.doesNotMatch(said, /refused|failed[ :]|"error"/i, `${name}: ${what}: ${said}`);
      }
      assert.equal((await b.reader.getNodeByKey("Concept", `concept-${name.toLowerCase()}`))?.properties?.["docs"], "Mine.");
      assert.equal((await b.reader.getNode(other))!.properties!["description"], `${name} changed it`);
      assert.deepEqual(names((await run(graphGet, { ref_id: other, children: "PARENT_OF" }, now())).children), [`${name} child`]);
      assert.ok(await b.schemas.schema(`${name}Type`));
    }
  });
});
