/**
 * The cut (`cut.ts`): a run that replays a past job reads the graph as it was
 * when that job began. Every read is made through the steps a run calls, on
 * both backends: a node or an edge made after the cut is not there, a hidden
 * node answers as one that does not exist, and what cannot be held to the cut
 * is refused.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import { ClaimsWriter } from "./claims-writer.js";
import { ClaimsReader } from "./claims.js";
import { APART_PREFIX, NO_CUT, cutSql, graphCutOf, notApart } from "./cut.js";
import { APART_NAME, createBranches } from "../branches.js";
import { clearApart } from "./apart.js";
import { readConceptTreeVersion, readConceptVersion } from "./concept-version.js";
import { createKnowledge, type KnowledgeCapability } from "../knowledge.js";
import { duplicatePairs } from "./merge.js";
import { checkedGraph } from "./raw-writes.js";
import { boundsOf, graphFor, graphView, parseGraphReaders, withBranch, withCut, withEval } from "./scope.js";
import { seedStrutDomain } from "./schema-seed.js";
import { assertEdge } from "./temporal.js";
import { seedConceptSchema, testBackends } from "./test-util.js";
import concept from "../steps/lib/context/concept.js";
import graphAssert from "../steps/lib/graph/assert.js";
import createNode from "../steps/lib/graph/create-node.js";
import createTriplet from "../steps/lib/graph/create-triplet.js";
import deleteNode from "../steps/lib/graph/delete-node.js";
import editNode from "../steps/lib/graph/edit-node.js";
import moveNode from "../steps/lib/graph/move-node.js";
import graphCount from "../steps/lib/graph/count.js";
import graphFind from "../steps/lib/graph/find.js";
import graphEdges from "../steps/lib/graph/graph-edges.js";
import graphGetBatched from "../steps/lib/graph/graph-get-batched.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import graphNeighbors from "../steps/lib/graph/graph-neighbors.js";
import graphSearch from "../steps/lib/graph/graph-search.js";
import graphQuery from "../steps/lib/graph/query.js";
import graphResolve from "../steps/lib/graph/resolve.js";
import { graphCtx } from "../steps/lib/graph/_shared.js";
import { runWalk } from "../steps/lib/graph/walk.js";
import type { Evaluate } from "../evaluate.js";

type Any = Record<string, any>;
const tick = () => new Promise((r) => setTimeout(r, 15));

describe("a cut as query text", () => {
  it("without one leaves out only what a test keeps apart", () => {
    for (const kind of ["neo4j", "ladybug"] as const) assert.equal(cutSql(kind, undefined), NO_CUT);
    assert.deepEqual([NO_CUT.node("n"), NO_CUT.edge("r"), NO_CUT.within("n.namespace = $ns", "n")], ["", ` AND ${notApart("r")}`, "n.namespace = $ns"]);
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
    assert.ok(!JSON.stringify(await run(graphSearch, { q: "Lantern harbour", limit: 10 }, then())).includes(id["Lantern"]!));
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

  it("a page strut ships is read by its name as it is shipped now, unless the run wrote one", async () => {
    const files = { get: async (ask: string) => (ask === "Lantern" || ask === "file:lantern" ? { ref_id: "file:lantern", name: "Lantern", attributes: { description: "how it is lit" }, docs: "Lit at dusk, as shipped.", children: [], parents: [] } : undefined) };
    const shipping = (trial?: Any) => {
      const ctx = ctxOf(withCut(b, graphCutOf({ cut, ...trial })));
      return { ...ctx, services: { ...ctx.services, conceptFiles: files } };
    };
    const read = await run(graphGet, { node_type: "Concept", name: "Lantern" }, shipping());
    assert.deepEqual([read.source, read.properties.docs], ["file", "Lit at dusk, as shipped."]);
    assert.match((await run(concept, concept.input.parse({ name: "Lantern", frame: false }), shipping())).text, /as shipped/);
    // By its name alone: the graph's page made since, and its place under Harbour, stay hidden.
    assert.equal(typeof (await run(graphGet, { ref_id: id["Lantern"] }, shipping())), "string");
    assert.deepEqual(names((await run(graphGet, { ref_id: id["Harbour"], children: "PARENT_OF" }, shipping())).children), ["Pier"]);
    // The page a test is about is the graph's, with the wording under test.
    assert.equal((await run(graphGet, { node_type: "Concept", name: "Lantern" }, shipping({ pages: ["Lantern"] }))).properties.docs, "About Lantern.");
  });

  it("what a sample's runs write is theirs to read, no one else's, and gone when it is over", async () => {
    const branches = createBranches({ dataDir: dir, graph: b, inFlight: () => false });
    const [mine, other] = [await branches.apart({ name: `${APART_NAME}a` }), await branches.apart({ name: `${APART_NAME}b` })];
    await assert.rejects(branches.create({ name: `${APART_NAME}c` }), /name the Concept branch otherwise/);
    /** A run of the sample: each has a view of its own over one namespace. */
    const sample = (own = mine.namespace) => ctxOf(withCut(b, graphCutOf({ cut, own })));
    const docs = async (cfg: Any, ctx: any) => {
      const r = await run(graphGet, { node_type: "Concept", ...cfg }, ctx);
      return typeof r === "string" ? null : r.properties.docs;
    };
    const children = async (name: string, ctx: any) => names((await run(graphGet, { ref_id: id[name], children: "PARENT_OF" }, ctx)).children);
    const link = (parent: string, child: string, ctx: any) => run(createTriplet, createTriplet.input.parse({ source_ref_id: parent, edge_type: "PARENT_OF", target_ref_id: child }), ctx);
    const versions = async () => [await readConceptVersion(b, id["Harbour"]!), await readConceptTreeVersion(b, id["Harbour"]!)];
    const everyone = async () => ({
      harbour: await children("Harbour", now()),
      pier: await children("Pier", now()),
      lantern: await docs({ name: "Lantern" }, now()),
      count: await run(graphCount, {}, now()),
      found: (await run(graphFind, { node_type: "Concept", count: true }, now())).total,
      near: (await b.reader.neighbors(id["Harbour"]!, { include_edge_counts: true })).edges.length,
      versions: await versions(),
    });
    const before = await everyone();

    // A name taken since: made as it would have been then. The one that holds it is neither named nor touched.
    const make = (name: string, words: string, ctx: any) => run(createNode, createNode.input.parse({ node_type: "Concept", node_data: { name, description: `${name}, noted`, docs: words } }), ctx);
    const late = await make("Lantern", "Noted by the replay.", sample());
    assert.equal(late.status, "Success");
    assert.notEqual(late.ref_id, id["Lantern"]);
    const fresh = await make("Buoy", "A new one.", sample());
    assert.deepEqual([await docs({ ref_id: late.ref_id, node_type: undefined }, sample()), await docs({ name: "Lantern" }, sample()), await docs({ name: "Buoy" }, sample())], ["Noted by the replay.", "Noted by the replay.", "A new one."]);
    const again = await make("Lantern", "Twice.", sample());
    assert.deepEqual([again.status, again.ref_id], ["Warning", late.ref_id], "made again, it is the run's own that is there");
    assert.equal((await make("Pier", "Taken then too.", sample())).ref_id, id["Pier"], "a name taken then is taken");

    // Links: to what it made, and one someone else has made since.
    assert.match(JSON.stringify(await link(id["Harbour"]!, late.ref_id, sample())), /Success/);
    assert.match(JSON.stringify(await link(id["Harbour"]!, id["Beacon"]!, sample())), /Success/);
    assert.match(JSON.stringify(await link(id["Pier"]!, id["Moor"]!, sample())), /Success/);
    assert.deepEqual([await children("Harbour", sample()), await children("Pier", sample())], [["Beacon", "Lantern", "Pier"], ["Moor"]]);
    assert.doesNotMatch(JSON.stringify(await link(id["Harbour"]!, id["Lantern"]!, sample())), /Success/, "a hidden node is no end of a link");
    const counted = await run(graphCount, {}, sample());
    assert.deepEqual([counted.nodes.by_type["Concept"], counted.edges.by_type["PARENT_OF"]], [6, 4]);
    assert.deepEqual(names((await run(graphFind, { node_type: "Concept", where: { name: "Lantern" } }, sample())).nodes), ["Lantern"]);
    const near = await sample().services.graph.reader.neighbors(id["Harbour"]!, { include_edge_counts: true });
    assert.deepEqual(near.nodes.map((n: Any) => n["ref_id"]).sort(), [id["Harbour"], id["Beacon"], id["Pier"], late.ref_id].sort());
    assert.ok(JSON.stringify(await run(graphSearch, { q: "Buoy", limit: 10 }, sample())).includes(fresh.ref_id));

    // Its own is edited and deleted; what it does not see is not there to be.
    const edit = (ref_id: string, words: string) => run(editNode, editNode.input.parse({ ref_id, node_data: { description: words } }), sample());
    const edited = await edit(late.ref_id, "Edited by the replay.");
    assert.equal(edited.status, "Success", JSON.stringify(edited));
    assert.equal((await run(graphGet, { ref_id: late.ref_id }, sample())).properties.description, "Edited by the replay.");
    assert.equal(String(await edit(id["Lantern"]!, "Never.")).replaceAll(id["Lantern"]!, "X"), String(await edit("00000000-0000-4000-8000-000000000000", "Never.")).replaceAll("00000000-0000-4000-8000-000000000000", "X"));
    assert.match(String(await run(deleteNode, deleteNode.input.parse({ ref_id: id["Lantern"] }), sample())), /NOT_FOUND/);
    await run(deleteNode, deleteNode.input.parse({ ref_id: fresh.ref_id }), sample());
    assert.equal(await docs({ name: "Buoy" }, sample()), null);

    // An old page put under one the run made keeps its place: that one goes, and it must not be left with none.
    const move = (ref: string, to: string, from?: string) => run(moveNode, moveNode.input.parse({ ref_id: ref, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: to, ...(from ? { from_ref_id: from } : {}) }), sample());
    assert.equal((await move(id["Pier"]!, late.ref_id)).status, "Success");
    assert.deepEqual(names((await run(graphGet, { ref_id: late.ref_id, children: "PARENT_OF" }, sample())).children), ["Pier"]);
    assert.equal((await move(late.ref_id, id["Pier"]!)).status === "Success", false, "still no loop");
    assert.equal((await move(id["Moor"]!, id["Harbour"]!, id["Pier"]!)).status, "Success");
    assert.deepEqual([await children("Harbour", sample()), await children("Pier", sample())], [["Beacon", "Lantern", "Moor", "Pier"], []], "the run's own link moved");

    // No one else sees any of it: another sample, a run with the cut alone, everyone.
    for (const ctx of [sample(other.namespace), then()]) {
      assert.deepEqual([await children("Harbour", ctx), await docs({ name: "Lantern" }, ctx), (await run(graphCount, {}, ctx)).nodes.by_type["Concept"]], [["Pier"], null, 4]);
      assert.equal(typeof (await run(graphGet, { ref_id: late.ref_id }, ctx)), "string");
    }
    assert.deepEqual(await everyone(), before);

    // Over: nothing of it is left, and nothing more is kept.
    await branches.drop(mine.name);
    await branches.drop(other.name);
    const left = async (ns: string) => [
      Number((await b.query(`MATCH (n) WHERE n.namespace = $ns RETURN count(n) AS c`, { ns }))[0]!["c"]),
      Number((await b.query(`MATCH (a:${tb.kind === "neo4j" ? "Data_Bank" : "Node"})-[r]->(z) WHERE r.namespace = $ns RETURN count(r) AS c`, { ns }))[0]!["c"]),
    ];
    assert.deepEqual(await left(mine.namespace), [0, 0]);
    assert.deepEqual(await everyone(), before);
    assert.match(JSON.stringify(await make("Late", "Too late.", sample())), /over/);
    assert.deepEqual(await left(mine.namespace), [0, 0]);
  });

  it("an edge a restart left is found and gone too", async () => {
    const ns = `${APART_PREFIX}left`;
    const { ref_id } = await b.edges.write({ edge: "PARENT_OF", source_ref_id: id["Pier"]!, target_ref_id: id["Beacon"]! });
    await b.tx((tx) => tx.run("MATCH ()-[r:PARENT_OF {ref_id: $ref_id}]->() SET r.namespace = $ns", { ref_id, ns }));
    const linked = async () => (await b.query("MATCH ()-[r:PARENT_OF {ref_id: $ref_id}]->() RETURN count(r) AS c", { ref_id })).map((r) => Number(r["c"]));
    assert.deepEqual(await linked(), [1]);
    await clearApart(b, ns);
    assert.deepEqual(await linked(), [0]);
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
    await assert.rejects(custom.tx((tx) => tx.run("MATCH (n) RETURN count(n) AS c")), why);
    const handles = custom as unknown as Any;
    assert.deepEqual([handles["bolt"], handles["lbug"]], [undefined, undefined]);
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

  it("on a file: a fact a run tells is its own, and ends nothing everyone reads", { skip: tb.kind !== "ladybug" && "a LadybugDB graph's facts" }, async () => {
    await b.schemas.createEdgeSchema("Person", "REPORTS_TO", "Person", { temporal: true, cardinality: "one" });
    const person = async (name: string) => (await b.nodes.write({ type: "Person", data: { name } })).ref_id;
    const [cy, di, ed, flo] = [await person("Cy Vale"), await person("Di Reed"), await person("Ed Holt"), await person("Flo Marr")];
    const tell = (to: string, text: string, ctx: any, more: Any = {}) => run(graphAssert, graphAssert.input.parse({ source_ref_id: cy, edge_type: "REPORTS_TO", target_ref_id: to, text, ...more }), ctx);
    await tell(di, "Cy reports to Di.", now());
    await tick();
    const mid = new Date().toISOString();
    await tick();
    const since = await tell(ed, "Cy reports to Ed.", now());
    const branches = createBranches({ dataDir: dir, graph: b, inFlight: () => false });
    const own = (await branches.apart({ name: `${APART_NAME}facts` })).namespace;
    const sample = ctxOf(withCut(b, graphCutOf({ cut: mid, own })));
    const boss = async (g: GraphBackend) => (await g.reader.neighbors(cy, { edge_types: ["REPORTS_TO"] })).edges.map((e) => e.target).sort();
    assert.deepEqual(await boss(b), [ed]);

    // Told what everyone has been told since: the run's own, and that one is not shown to it.
    const told = await tell(ed, "Cy reports to Ed, the replay says.", sample);
    assert.ok(!JSON.stringify(told).includes(since.ref_id), JSON.stringify(told));
    assert.ok((await boss(sample.services.graph)).includes(ed));
    // And something else: it takes the place of the run's own, not of anyone's.
    await tell(flo, "Cy reports to Flo.", sample);
    const now2 = await boss(sample.services.graph);
    assert.deepEqual([now2.includes(flo), now2.includes(ed)], [true, false]);
    assert.deepEqual(await boss(b), [ed]);
    // Someone tells the same while the test runs: theirs is a fact of its own, which stays.
    await tell(flo, "Cy reports to Flo now.", now());
    await branches.drop(`${APART_NAME}facts`);
    assert.deepEqual(await boss(b), [flo]);
    const [rows] = await b.query("MATCH (n:Node) WHERE n.namespace = $own RETURN count(n) AS c", { own });
    assert.equal(Number(rows!["c"]), 0);
  });
});
