/**
 * A package's GRAPH TYPES (`graph/<Type>.yaml`, ./graph-types.ts): the
 * format, then on every graph backend the build — named types read off the
 * ontology with their parents and the edges the graph holds — and the
 * install on a graph that has never seen them.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reservedAppType } from "../apps/graph-types.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { GraphBackend } from "../graph/backend.js";
import { createNodeSchema } from "../graph/schema-crud.js";
import { seedStrutDomain } from "../graph/schema-seed.js";
import { testBackends } from "../graph/test-util.js";
import { titleFields } from "../graph/title.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { MemoryRunStore } from "../store.js";
import { loadYaml } from "../yaml.js";
import { buildPackage, type BuildRequest, type BuildResult } from "./build.js";
import { packageCache } from "./cache.js";
import { readPackage } from "./format.js";
import { packageTypeStamps, parseTypeFile, stampPackageTypes, typeFileText, type TypeStamp } from "./graph-types.js";
import type { InstallResult } from "./install.js";
import type { InstalledPackage } from "./installed.js";

describe("graph types in a package: the format", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-graph-format-"));
    await writeFile(join(dir, "strut.yaml"), "package: acme/legal\nversion: 1.0.0\n");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("reads graph/<Type>.yaml as a type named by its file, and refuses a folder or a bad name", async () => {
    await mkdir(join(dir, "graph"));
    await writeFile(join(dir, "graph", "LegalParty.yaml"), "attributes: { role: ?string }\n");
    const info = await readPackage(dir);
    assert.deepEqual(info.items, [{ kind: "type", name: "LegalParty", path: "graph/LegalParty.yaml" }]);

    await mkdir(join(dir, "graph", "more"));
    await writeFile(join(dir, "graph", "more", "X.yaml"), "attributes: {}\n");
    await writeFile(join(dir, "graph", "9lives.yaml"), "attributes: {}\n");
    await assert.rejects(readPackage(dir), (e: Error) => /graph\/more\/X\.yaml: a graph type is graph\/<Type>\.yaml/.test(e.message) && /graph\/9lives\.yaml/.test(e.message));
  });

  it("parses the create-schema grammar with edges, refuses what is not, and writes it back the same", () => {
    const t = parseTypeFile("LegalParty", "graph/LegalParty.yaml", "parent: Legal\nattributes: { role: ?string, name: string }\nedges:\n  - [PARTY_TO, Agreement]\n  - [MENTIONS, '*']\n");
    assert.deepEqual(t.input, { type: "LegalParty", parent: "Legal", attributes: { role: "?string", name: "string" } });
    assert.deepEqual(t.edges, [["PARTY_TO", "Agreement"], ["MENTIONS", "*"]]);
    const text = typeFileText(t);
    assert.equal(text, "parent: Legal\nattributes:\n  name: string\n  role: '?string'\nedges:\n  - - MENTIONS\n    - '*'\n  - - PARTY_TO\n    - Agreement\n");
    assert.deepEqual(parseTypeFile("LegalParty", "f", text).input, t.input);

    assert.throws(() => parseTypeFile("X", "graph/X.yaml", "attributes: { n: number }\n"), /graph\/X\.yaml: attributes\.n: an attribute type is/);
    assert.throws(() => parseTypeFile("X", "graph/X.yaml", "edges: [[party_to, Y]]\n"), /an edge type is UPPER_SNAKE/);
    assert.throws(() => parseTypeFile("X", "graph/X.yaml", "colour: red\n"), /Unrecognized key/);

    // A type only a search that names it, or its domain, finds.
    const quiet = parseTypeFile("Snippet", "graph/Snippet.yaml", "domain: code\nuntyped_search: false\n");
    assert.deepEqual(quiet.input, { type: "Snippet", domain: "code", attributes: {}, untyped_search: false });
    assert.equal(typeFileText(quiet), "domain: code\nattributes: {}\nuntyped_search: false\n");
    assert.throws(() => parseTypeFile("X", "graph/X.yaml", "untyped_search: no-thanks\n"), /untyped_search/);

    // A type whose delete erases.
    const erased = parseTypeFile("Snippet", "graph/Snippet.yaml", "erase_on_delete: true\n");
    assert.deepEqual(erased.input, { type: "Snippet", attributes: {}, erase_on_delete: true });
    assert.equal(typeFileText(erased), "attributes: {}\nerase_on_delete: true\n");
    assert.throws(() => parseTypeFile("X", "graph/X.yaml", "erase_on_delete: yes-please\n"), /erase_on_delete/);
  });
});

const boot = (workspace: GraphWorkspaceStore, dataDir: string) =>
  createStrut({
    workspace,
    dataDir,
    store: new MemoryRunStore(),
    serveUi: false,
    scheduler: false,
    enableChat: false,
    systemWorkflows: false,
    browserWorkflows: false,
    privacyWorkflows: false, mediaWorkflows: false,
    job: false,
    orchestrator: false,
    builder: false,
    views: false,
    concepts: false,
    stt: false,
  });

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

for (const tb of testBackends()) {
  describe(`graph types in a package (${tb.name})`, { skip: tb.skip }, () => {
    let source: GraphBackend;
    let scratch: string;
    const struts: Strut[] = [];
    const opened: GraphBackend[] = [];

    /** A graph that has never seen the package's types: a new file on
     *  Ladybug, the one database wiped and re-seeded on Neo4j. */
    const freshGraph = async (): Promise<GraphBackend> => {
      if (tb.kind === "ladybug") {
        const b = await tb.open();
        opened.push(b);
        return b;
      }
      await tb.wipe(source);
      await seedStrutDomain(source);
      source.schemas.invalidate();
      return source;
    };
    const strutOn = async (graph: GraphBackend, name: string) => {
      const dir = join(scratch, name);
      const s = await boot(new GraphWorkspaceStore(graph, { materializeDir: join(dir, "steps"), appsDir: join(dir, "apps") }), dir);
      struts.push(s);
      return s;
    };
    const build = (s: Strut, graph: GraphBackend, req: Partial<BuildRequest>): Promise<BuildResult> =>
      buildPackage(
        { workspace: s.workspace, cache: packageCache(s.dataDir), graph, getRegistry: async () => s.getRegistry() },
        { package: "acme/legal", version: "1.0.0", ...req },
      );
    const refusal = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        return (e as Error).message;
      }
      assert.fail("not refused");
    };
    const install = async (s: Strut, ref: string) => {
      const res = await s.app.request("/packages/install", json({ ref }));
      return { status: res.status, body: (await res.json()) as InstallResult & { error?: string } };
    };
    /** Schema rows as an older Neo4j graph holds them (openlaw1's, written
     *  while jarvis shared it), written raw: shapes `createNodeSchema`
     *  refuses today — a keyless anchor, settings that name fields the type
     *  never declares. */
    const rawTypes = async (g: GraphBackend, types: Array<Record<string, unknown>>, edges: Array<[string, string, string]> = []) => {
      for (const t of types) {
        await g.schemaSource.createSchema({ parent: "Thing", ...t, ref_id: randomUUID() });
        await g.schemaSource.ensureChildOf(String(t["type"]), String(t["parent"] ?? "Thing"), randomUUID());
      }
      for (const [s, e, t] of edges) await g.schemaSource.ensureEdgeSchema(s, e, t, { ref_id: randomUUID() });
      g.schemas.invalidate();
    };

    before(async () => {
      source = await tb.open();
      await tb.wipe(source);
      await seedStrutDomain(source);
      source.schemas.invalidate();
    });
    after(async () => {
      for (const b of opened.splice(0)) await tb.close(b);
      await tb.close(source);
    });
    beforeEach(async () => {
      scratch = await mkdtemp(join(tmpdir(), "strut-graph-types-"));
    });
    afterEach(async () => {
      for (const s of struts.splice(0)) await s.close?.();
      await rm(scratch, { recursive: true, force: true });
    });

    it("builds the named types with their parents and the edges the graph holds, the same bytes twice, and installs them on a graph without them", async () => {
      // The source's ontology: a domain anchor, two types under it, one beside.
      await createNodeSchema(source, source.schemas, { type: "Legal", attributes: {}, domain: "Legal", type_description: "The legal domain" });
      await createNodeSchema(source, source.schemas, { type: "LegalParty", parent: "Legal", attributes: { capacity: "?string", description: "?string" }, domain: "Legal" });
      await createNodeSchema(source, source.schemas, { type: "Agreement", parent: "Legal", attributes: { effective: "?string", ref: "string" }, key_spec: "ref", domain: "Legal", untyped_search: false, erase_on_delete: true });
      await createNodeSchema(source, source.schemas, { type: "Advocate", attributes: {} });
      // An edge rule of its own, and edges the graph holds under a wildcard
      // rule — as an older graph holds edges written with no rule between
      // the two types.
      await source.schemas.createEdgeSchema("Agreement", "AMENDS", "Agreement");
      await source.schemas.createEdgeSchema("*", "PARTY_TO", "*");
      await source.schemas.createEdgeSchema("*", "REPRESENTED_BY", "*");
      const party = (await source.nodes.write({ type: "LegalParty", data: { name: "Acme" } }, "create")).ref_id;
      const deal = (await source.nodes.write({ type: "Agreement", data: { name: "MSA", ref: "msa-1" } }, "create")).ref_id;
      const lawyer = (await source.nodes.write({ type: "Advocate", data: { name: "Kim" } }, "create")).ref_id;
      await source.edges.write({ edge: "PARTY_TO", source_ref_id: party, target_ref_id: deal });
      await source.edges.write({ edge: "REPRESENTED_BY", source_ref_id: party, target_ref_id: lawyer });

      const src = await strutOn(source, "source");
      const built = await build(src, source, { types: ["LegalParty", "agreement"] });
      assert.deepEqual(built.files, ["graph/Agreement.yaml", "graph/Legal.yaml", "graph/LegalParty.yaml", "strut.yaml"]);
      // `description` is read as a Schema setting; its value says it is an
      // attribute. Where Thing declares it, LegalParty inherits it.
      const thingHas = "description" in ((await source.schemas.schema("Thing"))?.attributes ?? {});
      assert.deepEqual(loadYaml(await readFile(join(built.dir, "graph/LegalParty.yaml"), "utf-8")), {
        parent: "Legal",
        domain: "Legal",
        attributes: { capacity: "?string", ...(thingHas ? {} : { description: "?string" }) },
        edges: [["PARTY_TO", "Agreement"]],
      });
      assert.deepEqual(loadYaml(await readFile(join(built.dir, "graph/Agreement.yaml"), "utf-8")), {
        parent: "Legal",
        domain: "Legal",
        attributes: { effective: "?string", ref: "string" },
        key_spec: "ref",
        untyped_search: false,
        erase_on_delete: true,
        edges: [["AMENDS", "Agreement"]],
      });
      assert.deepEqual(loadYaml(await readFile(join(built.dir, "graph/Legal.yaml"), "utf-8")), { domain: "Legal", type_description: "The legal domain", attributes: {} });
      assert.match(built.warnings.join("\n"), /the graph holds LegalParty -\[REPRESENTED_BY\]-> Advocate, and Advocate is not in the package/);
      assert.equal((await build(src, source, { types: ["Agreement", "LegalParty"] })).digest, built.digest);

      // What no package carries, and what the graph does not hold.
      assert.match(await refusal(build(src, source, { types: ["Nope"] })), /no graph type Nope in this graph's ontology/);
      assert.match(await refusal(build(src, source, { types: ["Concept"] })), /the graph type Concept is this server's notes/);

      // A graph that has never seen them: the install registers them, parents first, and the edge writes.
      const buyerGraph = await freshGraph();
      assert.equal(await buyerGraph.schemas.resolveType("LegalParty"), null);
      const buyer = await strutOn(buyerGraph, "buyer");
      const r = await install(buyer, `file:${built.dir}`);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.deepEqual(
        r.body.packages[0]!.items.map((i) => [i.kind, i.name, i.status]),
        [["type", "Agreement", "installed"], ["type", "Legal", "installed"], ["type", "LegalParty", "installed"]],
      );
      assert.equal((await buyerGraph.schemas.schema("LegalParty"))?.parent, "Legal");
      assert.equal((await buyerGraph.reader.listSchemas()).schemas.find((s) => s.type === "Agreement")?.["untyped_search"], false, "the setting travels");
      assert.equal((await buyerGraph.schemas.schema("Agreement"))?.erase_on_delete, true, "and so does erase_on_delete");
      const p = (await buyerGraph.nodes.write({ type: "LegalParty", data: { name: "Acme" } }, "create")).ref_id;
      const a = (await buyerGraph.nodes.write({ type: "Agreement", data: { name: "MSA", ref: "msa-1" } }, "create")).ref_id;
      await buyerGraph.edges.write({ edge: "PARTY_TO", source_ref_id: p, target_ref_id: a });
      await assert.rejects(buyerGraph.edges.write({ edge: "AMENDS", source_ref_id: p, target_ref_id: a }));

      // Again: as it is.
      const again = await install(buyer, `file:${built.dir}`);
      assert.equal(again.status, 201, JSON.stringify(again.body));
      assert.deepEqual(again.body.packages[0]!.items.map((i) => i.status), ["present", "present", "present"]);
    });

    // openlaw1's legal desk: a domain anchor (`Legal`) that declares no key
    // of its own and inherits Thing's `thing-name`, and `Document` under
    // `Content`, which strut now seeds — installed on a graph that has only
    // strut's seed.
    it("exports types under a keyless parent, and installs them on a fresh graph", { skip: tb.kind === "neo4j" ? false : "Schema rows written raw: a Neo4j graph's" }, async () => {
      await tb.wipe(source);
      await seedStrutDomain(source);
      await rawTypes(
        source,
        [
          { type: "Legal", domain: "Legal" },
          { type: "Figure", parent: "Legal", domain: "Legal", node_key: "figure-matter_slug-source_ref-locator", label: "?string", matter_slug: "string", source_ref: "string", locator: "string", value_as_stated: "?string" },
          { type: "DataAnomalyRecord", parent: "Legal", domain: "Legal", node_key: "dataanomalyrecord-source_doc_ref-field_name", anomaly_type: "?string", field_name: "string", source_doc_ref: "string", detected_at: "?datetime", resolved: "?boolean" },
          { type: "Document", parent: "Content", domain: "Content", node_key: "document-source_link", index: ["source_link", "title"], source_link: "string", title: "?string" },
        ],
        [["Figure", "EXTRACTED_FROM", "Document"], ["DataAnomalyRecord", "FLAGS", "Concept"]],
      );
      const legal = ["Figure", "DataAnomalyRecord", "Document"];
      const fig = { label: "Fee", matter_slug: "m1", source_ref: "msa.pdf", locator: "p1§2", value_as_stated: "$10" };
      const writeDesk = async (g: GraphBackend) => {
        const doc = (await g.nodes.write({ type: "Document", data: { source_link: "file://msa.pdf", title: "MSA" } }, "create")).ref_id;
        const figure = (await g.nodes.write({ type: "Figure", data: fig }, "create")).ref_id;
        const fees = (await g.nodes.write({ type: "Concept", data: { name: "Fees" } }, "create")).ref_id;
        const flag = (await g.nodes.write({ type: "DataAnomalyRecord", data: { anomaly_type: "stale", field_name: "fee", source_doc_ref: "msa.pdf", detected_at: "2026-11-09T00:00:00Z", resolved: false } }, "create")).ref_id;
        await g.edges.write({ edge: "EXTRACTED_FROM", source_ref_id: figure, target_ref_id: doc });
        await g.edges.write({ edge: "FLAGS", source_ref_id: flag, target_ref_id: fees });
        return { doc, figure };
      };
      await writeDesk(source);

      const src = await strutOn(source, "source");
      const built = await build(src, source, { types: legal });
      assert.deepEqual(
        built.files.filter((f) => f.startsWith("graph/")),
        [...legal, "Legal"].sort().map((t) => `graph/${t}.yaml`),
      );
      // The anchor carries no key: Thing's prefix is not an attribute.
      const legalDoc = loadYaml(await readFile(join(built.dir, "graph/Legal.yaml"), "utf-8")) as Record<string, unknown>;
      assert.equal(legalDoc["key_spec"], undefined, "Legal");
      assert.equal((loadYaml(await readFile(join(built.dir, "graph/Figure.yaml"), "utf-8")) as Record<string, unknown>)["key_spec"], "matter_slug-source_ref-locator");
      assert.deepEqual((loadYaml(await readFile(join(built.dir, "graph/DataAnomalyRecord.yaml"), "utf-8")) as { edges: string[][] }).edges.filter(([, t]) => t === "Concept"), [["FLAGS", "Concept"]]);

      // A graph with strut's seed only.
      const buyerGraph = await freshGraph();
      assert.equal(await buyerGraph.schemas.resolveType("Legal"), null);
      const buyer = await strutOn(buyerGraph, "buyer");
      const r = await install(buyer, `file:${built.dir}`);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.packages[0]!.items.filter((i) => i.kind === "type" && i.status === "installed").length, legal.length + 1);
      assert.equal((await buyerGraph.schemas.schema("Document"))?.parent, "Content");
      assert.equal((await buyerGraph.schemas.schema("Figure"))?.parent, "Legal");
      // The children write, with their edges among them and to a Concept, and keep their keys.
      const { figure } = await writeDesk(buyerGraph);
      const again = await buyerGraph.nodes.write({ type: "Figure", data: { ...fig, label: "Fee (restated)" } }, "upsert");
      assert.equal(again.ref_id, figure);
    });

    // A graph's ontology may name fields its types never declare
    // (openlaw1's: ComputedFigure's index lists `matter_slug`, Hint's index
    // and title read `ref_id`). The install refuses such a setting, so the
    // build leaves it out — its default in its place — and says so, rather
    // than refusing the graph's own inconsistency (2026-11-09).
    it("exports types whose settings name attributes they never declare, and installs and writes them on a fresh graph", { skip: tb.kind === "neo4j" ? false : "Schema rows written raw: a Neo4j graph's" }, async () => {
      await tb.wipe(source);
      await seedStrutDomain(source);
      // A Person a box declared keyed by its name, with a `title` of its own
      // (a job title), in place of the seed's.
      await source.query(`MATCH (s:Schema {type: "Person"}) DETACH DELETE s`);
      await rawTypes(source, [
        { type: "Person", domain: "Entity", node_key: "person-name", index: ["name"], title: "?string" },
        { type: "Legal", domain: "Legal" },
        { type: "KnowledgeArtifact", domain: "KnowledgeArtifact" },
        { type: "ComputedFigure", parent: "Legal", domain: "Legal", node_key: "computedfigure-label", index: ["label", "matter_slug", "discrepancy_flag"], label: "string", discrepancy_flag: "?string" },
        { type: "Hint", parent: "KnowledgeArtifact", domain: "KnowledgeArtifact", node_key: "ref_id", index: ["question", "ref_id", "answer"], title_key: "ref_id", question: "?string", answer: "?string" },
        { type: "EvalTriggerOutput", domain: "Eval", node_key: "evaltriggeroutput-id", index: "evaltriggeroutput-id", id: "string", result: "?string" },
      ]);

      // Every such type, read off the ontology: a key token, an index field,
      // a title_key field or the description_key that is not an attribute.
      const odd: Record<string, string[]> = {};
      for (const { type } of (await source.reader.listSchemas()).schemas) {
        if (type === "*" || reservedAppType(type)) continue;
        const s = (await source.schemas.schema(type))!;
        const missing = (f: string) => f !== "name" && !(f in s.attributes);
        const key = s.key_spec === "ref_id" ? "ref_id" : s.key_spec.split("-").slice(1).join("-");
        const named = [
          ...(key === "ref_id" ? [] : key.split("-")).map((f) => ["key_spec", f]),
          ...s.index.filter((f) => f !== "node_key").map((f) => ["index", f]),
          ...titleFields(s.title_key).map((f) => ["title_key", f]),
          ["description_key", s.description_key],
        ].filter(([, f]) => missing(f!));
        if (named.length) odd[type] = named.map(([k, f]) => `${k} ${f}`);
      }
      assert.deepEqual(odd, {
        ComputedFigure: ["index matter_slug"],
        EvalTriggerOutput: ["index evaltriggeroutput-id"],
        Hint: ["index ref_id", "title_key ref_id"],
      });

      // Built with their parents, and Person: it declares its own `title`
      // (a job title) and the graph titles it by name.
      const named = [...Object.keys(odd), "Person"];
      const src = await strutOn(source, "source");
      const built = await build(src, source, { types: named });
      const files = built.files.filter((f) => f.startsWith("graph/"));
      for (const t of [...named, "Legal", "KnowledgeArtifact"]) assert.ok(files.includes(`graph/${t}.yaml`), `${t} in ${files.join(", ")}`);
      const warned = built.warnings.join("\n");
      for (const [type, fields] of Object.entries(odd)) {
        const line = built.warnings.find((w) => w.startsWith(`graph/${type}.yaml: left out of the file`));
        assert.ok(line, `${type}: ${warned}`);
        for (const f of fields) assert.match(line, new RegExp(`${f.split(" ")[0]} names [^;]*${f.split(" ")[1]}`), line);
      }
      assert.match(warned, /graph\/Person\.yaml: Person declares its own title attribute and this graph titles it by name/);
      const file = async (t: string) => loadYaml(await readFile(join(built.dir, `graph/${t}.yaml`), "utf-8")) as Record<string, unknown>;
      assert.deepEqual((await file("ComputedFigure"))["index"], ["label", "discrepancy_flag"]);
      assert.equal((await file("EvalTriggerOutput"))["index"], undefined);
      const hint = await file("Hint");
      assert.deepEqual([hint["key_spec"], hint["index"], hint["title_key"]], ["ref_id", ["question", "answer"], undefined]);
      assert.equal((await file("Person"))["title_key"], undefined);

      // The same without Person, built before the buyer's graph is made.
      const others = named.filter((t) => t !== "Person");
      const builtOthers = await build(src, source, { types: others });
      const otherFiles = builtOthers.files.filter((f) => f.startsWith("graph/"));

      // A graph with strut's seed keeps its own Person, keyed by its
      // ref_id: one keyed by its name is refused, and nothing installs.
      const buyerGraph = await freshGraph();
      assert.equal(await buyerGraph.schemas.resolveType("ComputedFigure"), null);
      const buyer = await strutOn(buyerGraph, "buyer");
      const refused = await install(buyer, `file:${built.dir}`);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.match(refused.body.error!, /graph\/Person\.yaml: key_spec: Person is keyed by \[\] in the graph, and this package declares \[name\]/);
      assert.equal(await buyerGraph.schemas.resolveType("ComputedFigure"), null);

      // Without Person: they install, parents first, and each writes.
      const r = await install(buyer, `file:${builtOthers.dir}`);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const installed = r.body.packages[0]!.items.filter((i) => i.kind === "type");
      assert.deepEqual(installed.map((i) => i.name).sort(), otherFiles.map((f) => f.slice("graph/".length, -".yaml".length)).sort());
      assert.ok(installed.every((i) => i.status === "installed"), JSON.stringify(installed));
      assert.deepEqual((await buyerGraph.schemas.schema("ComputedFigure"))?.index, ["label", "discrepancy_flag"]);
      assert.equal((await buyerGraph.schemas.schema("Hint"))?.title_key, "name");
      const sample: Record<string, unknown> = { boolean: false, int: 1, float: 1.5, datetime: "2026-11-09T00:00:00Z", list: ["x"] };
      for (const type of others) {
        const s = (await buyerGraph.schemas.schema(type))!;
        const data: Record<string, unknown> = { name: `A ${type}` };
        for (const [k, v] of Object.entries(s.attributes)) if (!v.startsWith("?")) data[k] = sample[v] ?? `${k} of ${type}`;
        const w = await buyerGraph.nodes.write({ type, data }, "create");
        assert.ok(w.ref_id, type);
      }
    });

    it("lists a package of graph types alone, unlists it on an uninstall that keeps its types, and lists the next release", async () => {
      const graph = await freshGraph();
      const pkgDir = async (name: string, version: string, types: Record<string, string>) => {
        const dir = join(scratch, name.replace("/", "-"), version);
        await mkdir(join(dir, "graph"), { recursive: true });
        await writeFile(join(dir, "strut.yaml"), `package: ${name}\nversion: ${version}\n`);
        for (const [t, body] of Object.entries(types)) await writeFile(join(dir, "graph", `${t}.yaml`), body);
        return dir;
      };
      const buyer = await strutOn(graph, "buyer");
      const listed = async (name: string) => ((await (await buyer.app.request("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === name);

      const v1 = await pkgDir("acme/media", "1.0.0", { Clip: "attributes: { url: ?string }\n", Reel: "attributes: {}\n" });
      const r1 = await install(buyer, `file:${v1}`);
      assert.equal(r1.status, 201, JSON.stringify(r1.body));
      const one = (await listed("acme/media"))!;
      assert.ok(one, "a package of types alone is listed");
      assert.equal(one.version, "1.0.0");
      assert.equal(one.digest, r1.body.digest);
      assert.deepEqual(one.graphTypes, ["Clip", "Reel"]);
      assert.deepEqual(one.items, []);
      assert.equal(one.door, "install");
      assert.equal(one.source?.ref, `file:${v1}`);
      assert.equal((await install(buyer, `file:${v1}`)).body.packages[0]!.status, "present", "the same release again is all here");

      // Another package that ships one of the same types: both are listed with it.
      const other = await pkgDir("acme/clips", "1.0.0", { Clip: "attributes: { url: ?string }\n" });
      assert.equal((await install(buyer, `file:${other}`)).status, 201);
      assert.deepEqual((await listed("acme/clips"))?.graphTypes, ["Clip"]);

      // A person's door installs no other release over it, as for any package (a subscription updates).
      const v2 = await pkgDir("acme/media", "1.1.0", { Clip: "attributes: { url: ?string }\n", Frame: "attributes: {}\n" });
      const r2 = await install(buyer, `file:${v2}`);
      assert.equal(r2.status, 409, JSON.stringify(r2.body));
      assert.match(r2.body.error!, /package_update_not_built: acme\/media 1\.0\.0 is installed here/);

      // An uninstall: no longer listed, its types stay, the other package keeps its own.
      const del = await buyer.app.request("/packages/acme/media", { method: "DELETE" });
      assert.equal(del.status, 200);
      const out = (await del.json()) as { removed: unknown[]; kept: Array<{ kind: string; name: string }> };
      assert.deepEqual(out.removed, []);
      assert.deepEqual(out.kept.map((k) => `${k.kind}:${k.name}`).sort(), ["type:Clip", "type:Reel"]);
      assert.equal(await listed("acme/media"), undefined);
      for (const t of ["Clip", "Reel"]) assert.ok(await graph.schemas.resolveType(t), `${t} stays`);
      assert.deepEqual((await listed("acme/clips"))?.graphTypes, ["Clip"]);

      // Installed again at the next release: listed with that release's types alone.
      const r3 = await install(buyer, `file:${v2}`);
      assert.equal(r3.status, 201, JSON.stringify(r3.body));
      const two = (await listed("acme/media"))!;
      assert.equal(two.version, "1.1.0");
      assert.deepEqual(two.graphTypes, ["Clip", "Frame"]);
    });

    it("stamps each release's types, takes a dropped type's stamp away, and keeps another package's", async () => {
      const graph = await freshGraph();
      for (const type of ["Xa", "Ya", "Za"]) await createNodeSchema(graph, graph.schemas, { type, attributes: {} });
      const stamp = (pkg: string, version: string, at: string): TypeStamp => ({ package: pkg, version, digest: `sha256:${version.replace(/\./g, "")}`, source: { ref: `file:/${pkg}` }, door: "distro", at });
      const of = async () => Object.fromEntries((await packageTypeStamps(graph)).map((t) => [t.type, t.stamps.map((s) => `${s.package}@${s.version}`)]));
      await stampPackageTypes(graph, [{ package: "acme/a", stamp: stamp("acme/a", "1.0.0", "2026-01-01"), types: ["Xa", "Ya"] }, { package: "acme/b", stamp: stamp("acme/b", "1.0.0", "2026-01-01"), types: ["Xa"] }]);
      assert.deepEqual(await of(), { Xa: ["acme/a@1.0.0", "acme/b@1.0.0"], Ya: ["acme/a@1.0.0"] });
      graph.schemas.invalidate();
      assert.ok(!("package_stamps" in (await graph.reader.getSchema("Xa"))!), "the ontology a reader lists leaves the stamps out");
      assert.ok(!("package_stamps" in (await graph.reader.listSchemas()).schemas.find((t) => t.type === "Xa")!));
      await stampPackageTypes(graph, [{ package: "acme/a", stamp: stamp("acme/a", "2.0.0", "2026-02-01"), types: ["Xa", "Za"] }]);
      assert.deepEqual(await of(), { Xa: ["acme/a@2.0.0", "acme/b@1.0.0"], Za: ["acme/a@2.0.0"] }, "Ya, dropped, loses acme/a's stamp");
      await stampPackageTypes(graph, [{ package: "acme/a", types: [] }]);
      assert.deepEqual(await of(), { Xa: ["acme/b@1.0.0"] }, "no stamp: every one of the package's goes");
      for (const type of ["Xa", "Ya", "Za"]) assert.ok(await graph.schemas.resolveType(type), `${type} stays`);
    });

    it("refuses a type the graph holds with another key, before anything is written", async () => {
      const graph = await freshGraph();
      await createNodeSchema(graph, graph.schemas, { type: "Agreement", attributes: { ref: "string" }, key_spec: "ref" });
      const dir = join(scratch, "pkg");
      await mkdir(join(dir, "graph"), { recursive: true });
      await writeFile(join(dir, "strut.yaml"), "package: acme/legal\nversion: 1.0.0\n");
      await writeFile(join(dir, "graph", "Agreement.yaml"), "attributes: { ref: string }\n");
      await writeFile(join(dir, "graph", "Clause.yaml"), "attributes: {}\nedges: [[PART_OF, Agreement]]\n");
      const buyer = await strutOn(graph, "buyer");
      const r = await install(buyer, `file:${dir}`);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(r.body.error!, /graph\/Agreement\.yaml: key_spec: Agreement is keyed by \[ref\] in the graph, and this package declares \[name\]/);
      assert.equal(await graph.schemas.resolveType("Clause"), null);
    });
  });
}
