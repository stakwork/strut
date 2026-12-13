/**
 * PRIVATE DOMAINS (`private.domains` in a package's `strut.yaml`;
 * src/graph/scope.ts `PrivateDomains`, ./graph-types.ts `checkPrivateDomains`):
 * the nodes of the types in a domain a package keeps to itself are read and
 * written through strut's graph doors by that package alone — a step of its
 * own, a step run in one of its workflows or apps — and to anyone else the
 * types are not there. A raw read-only query still reads them. On both graph
 * engines.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import type { GraphBackend } from "../graph/backend.js";
import { createNodeSchema } from "../graph/schema-crud.js";
import { seedStrutDomain } from "../graph/schema-seed.js";
import { graphFor, graphView, KNOWLEDGE_PAGE, ownedBy, PAGE_CALL, privateTo, readsPrivate, ScopeRefused, type PrivateDomains } from "../graph/scope.js";
import { KNOWLEDGE_APP } from "../apps/knowledge-seed.js";
import type { AppRef } from "../core.js";
import { anyNode, seedConceptSchema, testBackends } from "../graph/test-util.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { runSingleStep } from "../run-step.js";
import { MemoryRunStore } from "../store.js";
import { readPackage } from "./format.js";
import type { InstalledPackage } from "./installed.js";

/** A package's step calls strut's own graph steps with its context, as a
 *  package does (the canvas's `call`). */
const CALL = `const call = async (ctx, type, cfg) => { const def = ctx.registry[type]; if (!def) throw new Error("no step " + type); return def.run(def.input.parse(cfg), ctx); };`;
const step = (type: string, input: string, body: string) =>
  `import { z, defineStep } from "strut";\n${CALL}\nexport default defineStep({ type: ${JSON.stringify(type)}, input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });\n`;

const VAULT: Record<string, string> = {
  "strut.yaml": "package: acme/vault\nversion: 1.0.0\nprivate:\n  domains: [vault]\n",
  "graph/VaultItem.yaml": "domain: vault\nattributes: { name: string, secret: ?string }\nerase_on_delete: true\n",
  "steps/put.ts": step("acme/vault/put", "z.object({ name: z.string(), secret: z.string().optional() })", `return call(ctx, "graph/create-node", { node_type: "VaultItem", node_data: { name: cfg.name, ...(cfg.secret ? { secret: cfg.secret } : {}) } });`),
  "steps/list.ts": step("acme/vault/list", "z.object({})", `return call(ctx, "graph/find", { node_type: "VaultItem" });`),
  "steps/edit.ts": step("acme/vault/edit", "z.object({ ref_id: z.string(), secret: z.string() })", `return call(ctx, "graph/edit-node", { ref_id: cfg.ref_id, node_data: { secret: cfg.secret } });`),
  "steps/drop.ts": step("acme/vault/drop", "z.object({ ref_id: z.string() })", `return call(ctx, "graph/delete-node", { ref_id: cfg.ref_id });`),
  // Its own Cypher on its own type, named; and the same with the type left out.
  "steps/raw.ts": step("acme/vault/raw", "z.object({ secret: z.string() })", `const g = ctx.services.graph; try { return await g.tx((t) => t.run("MATCH " + g.dialect.node("n", "VaultItem") + " SET n.secret = $s RETURN count(n) AS c", { s: cfg.secret })); } catch (e) { return { error: e.message }; }`),
  "steps/sloppy.ts": step("acme/vault/sloppy", "z.object({})", `try { return await ctx.services.graph.tx((t) => t.run("MATCH (n) SET n.secret = 'x'")); } catch (e) { return { error: e.message }; }`),
};
/** Another package, which keeps nothing to itself and tries the vault's. */
const NOSY: Record<string, string> = {
  "strut.yaml": "package: acme/nosy\nversion: 1.0.0\n",
  "steps/peek.ts": step("acme/nosy/peek", "z.object({})", `try { return await call(ctx, "graph/find", { node_type: "VaultItem" }); } catch (e) { return { error: e.message }; }`),
  "steps/grab.ts": step("acme/nosy/grab", "z.object({ name: z.string() })", `return call(ctx, "graph/create-node", { node_type: "VaultItem", node_data: { name: cfg.name } });`),
  // Its own Cypher: a sweep that names no type, a write that names one, and a typed writer by ref_id.
  "steps/sweep.ts": step("acme/nosy/sweep", "z.object({})", `try { return await ctx.services.graph.tx((t) => t.run("MATCH (n) DETACH DELETE n")); } catch (e) { return { error: e.message }; }`),
  "steps/raw.ts": step("acme/nosy/raw", "z.object({ type: z.string(), name: z.string() })", `const g = ctx.services.graph; try { return await g.tx((t) => t.run("MATCH " + g.dialect.node("n", cfg.type) + " WHERE n.name = $name SET n.description = 'raw' RETURN count(n) AS c", { name: cfg.name })); } catch (e) { return { error: e.message }; }`),
  "steps/unlink.ts": step("acme/nosy/unlink", "z.object({ ref_id: z.string() })", `try { return await ctx.services.graph.nodes.deleteNode(cfg.ref_id); } catch (e) { return { error: e.message }; }`),
};

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

describe("who reads another package's private domain", () => {
  it("Knowledge's page shown to an admin, in its own calls: never a run it launches, a member, or another page", () => {
    assert.equal(KNOWLEDGE_PAGE, KNOWLEDGE_APP);
    const admin = { name: KNOWLEDGE_APP, firstParty: true as const, admin: true as const };
    assert.equal(readsPrivate({ app: admin, workflow: PAGE_CALL }), true);
    assert.equal(readsPrivate({ app: admin, path: `${PAGE_CALL}/graph.find` }), true);
    assert.equal(readsPrivate({ app: admin, workflow: PAGE_CALL, nested: true }), false);
    assert.equal(readsPrivate({ app: admin, workflow: "tidy" }), false);
    assert.equal(readsPrivate({ app: { name: KNOWLEDGE_APP, firstParty: true }, workflow: PAGE_CALL }), false);
    assert.equal(readsPrivate({ app: { name: KNOWLEDGE_APP, admin: true }, workflow: PAGE_CALL }), false);
    assert.equal(readsPrivate({ app: { ...admin, name: "strut/jamie" }, workflow: PAGE_CALL }), false);
    assert.equal(readsPrivate({ workflow: PAGE_CALL }), false);
  });
});

describe("private.domains in strut.yaml", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-private-format-"));
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("names lowercase domains, once each, in a package that ships a graph type", async () => {
    const info = await readPackage(await writeTree(join(root, "ok"), VAULT));
    assert.deepEqual(info.manifest.private, { domains: ["vault"] });
    let n = 0;
    const read = (manifest: string, files: Record<string, string> = VAULT) => async () => readPackage(await writeTree(join(root, `bad-${++n}`), { ...files, "strut.yaml": manifest }));
    const head = "package: acme/vault\nversion: 1.0.0\nprivate:\n";
    await assert.rejects(read(`${head}  domains: [Vault]\n`), /private\.domains\[0\]: a private domain is lowercase letters, digits and _/);
    await assert.rejects(read(`${head}  domains: []\n`), /private\.domains names at least one domain/);
    await assert.rejects(read(`${head}  domains: [vault, vault]\n`), /private\.domains names a domain twice/);
    await assert.rejects(read(`${head}  domains: [vault]\n  types: [VaultItem]\n`), /bad_package/);
    const { "graph/VaultItem.yaml": _type, ...noTypes } = VAULT;
    await assert.rejects(read(`${head}  domains: [vault]\n`, noTypes), /private\.domains: the package ships no graph type/);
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
    privacyWorkflows: false,
    mediaWorkflows: false,
    job: false,
    orchestrator: false,
    builder: false,
    views: false,
    concepts: false,
    stt: false,
    tasksApp: false,
  });

for (const tb of testBackends()) {
  describe(`a package's private domain (${tb.name})`, { skip: tb.skip }, () => {
    let graph: GraphBackend;
    let scratch = "";
    let strut: Strut;
    let item = "";

    const install = async (files: Record<string, string>, name: string) => {
      const res = await strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(join(scratch, "src", name), files)}` }) });
      return { status: res.status, body: (await res.json()) as { error?: string } };
    };
    /** One step run: as nobody's, or in a package's frame (`pkg`). */
    const run = async (type: string, config: Record<string, unknown>, pkg?: string) => {
      const r = await runSingleStep(type, strut.getRegistry(), strut.services, { config, literalConfig: true, ...(pkg ? { package: pkg } : {}) });
      return { status: r.status, output: r.output as any, error: r.error?.message };
    };
    const said = (r: { output: unknown; error?: string }) => (typeof r.output === "string" ? r.output : (r.error ?? JSON.stringify(r.output)));

    before(async () => {
      graph = await tb.open();
      await tb.wipe(graph);
      if (graph.kind === "neo4j") await seedStrutDomain(graph);
      await seedConceptSchema(graph);
      graph.schemas.invalidate();
      scratch = await mkdtemp(join(tmpdir(), "strut-private-domains-"));
      strut = await boot(new GraphWorkspaceStore(graph, { materializeDir: join(scratch, "steps"), appsDir: join(scratch, "apps") }), scratch);
      const vault = await install(VAULT, "vault");
      assert.equal(vault.status, 201, vault.body.error);
      const nosy = await install(NOSY, "nosy");
      assert.equal(nosy.status, 201, nosy.body.error);
    });
    after(async () => {
      await strut?.close?.().catch(() => {});
      await tb.close(graph);
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    });

    it("says what it keeps to itself on GET /packages", async () => {
      const { packages } = (await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] };
      assert.deepEqual(packages.find((p) => p.package === "acme/vault")!.privateDomains, ["vault"]);
      assert.equal(packages.find((p) => p.package === "acme/nosy")!.privateDomains, undefined);
    });

    it("the package's own steps write, read, change and delete its nodes through strut's graph steps", async () => {
      const put = await run("acme/vault/put", { name: "door-code", secret: "4f2c" });
      assert.equal(put.output?.status, "Success", said(put));
      item = put.output.ref_id;
      const list = await run("acme/vault/list", {});
      assert.deepEqual(list.output.nodes.map((n: { name: string }) => n.name), ["door-code"], said(list));
      const edit = await run("acme/vault/edit", { ref_id: item, secret: "9a1b" });
      assert.notEqual(typeof edit.output, "string", said(edit));
      // A step of strut's own run in one of the package's workflows or apps is the package's too.
      const framed = await run("graph/find", { node_type: "VaultItem" }, "acme/vault");
      assert.equal(framed.output.nodes[0].properties.secret, "9a1b", said(framed));
      const gone = await run("acme/vault/put", { name: "to-drop" });
      const dropped = await run("acme/vault/drop", { ref_id: gone.output.ref_id });
      assert.notEqual(typeof dropped.output, "string", said(dropped));
      assert.equal((await run("acme/vault/list", {})).output.nodes.length, 1);
    });

    it("to anyone else the type is not there: every typed read leaves it out", async () => {
      // Nobody's step, another package's step, a step in another package's frame.
      const find = await run("graph/find", { node_type: "VaultItem" });
      assert.match(said(find), /unknown node type "VaultItem"/);
      assert.match(said(await run("acme/nosy/peek", {})), /unknown node type "VaultItem"/);
      assert.match(said(await run("graph/find", { node_type: "VaultItem" }, "acme/nosy")), /unknown node type "VaultItem"/);
      const get = await run("graph/graph-get", { ref_id: item });
      assert.equal(typeof get.output, "string", "a node of the type reads as missing");
      assert.doesNotMatch(said(get), /door-code|9a1b/);
      const search = await run("graph/graph-search", { query: "door-code" });
      assert.doesNotMatch(JSON.stringify(search.output ?? search.error), /door-code|9a1b/);
      const ontology = await run("graph/get-ontology", {});
      assert.doesNotMatch(JSON.stringify(ontology.output), /VaultItem|vault/);
      assert.match(said(await run("graph/get-ontology-type", { type: "VaultItem" })), /unknown type VaultItem/);
      // The package reads its own.
      assert.match(JSON.stringify((await run("graph/get-ontology", {}, "acme/vault")).output), /VaultItem/);
      const own = Object.keys((await run("graph/get-ontology-type", { type: "VaultItem" }, "acme/vault")).output.attributes);
      assert.ok(own.includes("name") && own.includes("secret"), own.join(", "));
      // The routes a person's page reads.
      assert.equal((await strut.app.request(`/graph/nodes/${item}`)).status, 404);
      const { types } = (await (await strut.app.request("/graph/types")).json()) as { types: Array<{ type: string }> };
      assert.ok(!types.some((t) => t.type === "VaultItem"));
    });

    it("and no write by anyone else lands: a node of the type, a change, a delete, an edge, a type in the domain", async () => {
      const refused = /acme\/vault's own \(its private domain "vault"\)/;
      assert.match(said(await run("graph/create-node", { node_type: "VaultItem", node_data: { name: "planted" } })), refused);
      assert.match(said(await run("acme/nosy/grab", { name: "planted" })), refused);
      assert.match(said(await run("graph/edit-node", { ref_id: item, node_data: { secret: "0000" } })), refused);
      // A delete reads the node first, and to this caller it is not there.
      assert.match(said(await run("graph/delete-node", { ref_id: item })), /NOT_FOUND: no live node/);
      const other = await run("graph/create-node", { node_type: "Concept", node_data: { name: "A page" } });
      assert.equal(other.output?.status, "Success", said(other));
      // The writers themselves, as a door's view holds them.
      const outsider = graphFor(strut.services.graph!, undefined);
      await assert.rejects(outsider.edges.write({ edge: "MENTIONS", source_ref_id: other.output.ref_id, target_ref_id: item }), (e: unknown) => e instanceof ScopeRefused && refused.test(e.message));
      await assert.rejects(outsider.nodes.write({ type: "VaultItem", data: { name: "planted" } }), ScopeRefused);
      await assert.rejects(outsider.nodes.deleteNode(item), ScopeRefused);
      // A type declared into the domain, and the package's type extended.
      assert.match(said(await run("graph/create-schema", { type: "Lockpick", attributes: { name: "string" }, domain: "vault" })), /the domain "vault" is acme\/vault's own/);
      assert.match(said(await run("graph/create-schema", { type: "VaultItem", attributes: { note: "?string" } })), /the domain "vault" is acme\/vault's own/);
      // Nothing changed.
      const list = await run("acme/vault/list", {});
      assert.deepEqual(list.output.nodes.map((n: { name: string; properties: { secret?: string } }) => [n.name, n.properties.secret]), [["door-code", "9a1b"]]);
    });

    it("Knowledge's page shown to an admin reads it, marked as the package's, and writes none of it", async () => {
      const knowledge = { name: KNOWLEDGE_APP, version: "1.0.0", firstParty: true as const };
      /** A call of a page, as the app door makes it (src/apps/tools.ts). */
      const page = async (app: AppRef, type: string, config: Record<string, unknown>) => {
        const r = await runSingleStep(type, strut.getRegistry(), strut.services, { config, literalConfig: true, app });
        return { status: r.status, output: r.output as any, error: r.error?.message };
      };
      const admin: AppRef = { ...knowledge, admin: true };
      // The ontology lists the type, saying whose it is; a type of nobody's is not marked.
      const ontology = (await page(admin, "graph/get-ontology", { include_attributes: true })).output;
      const vault = ontology.node_types.vault as Array<{ type: string; kept_by?: string }>;
      assert.deepEqual(vault.map((t) => [t.type, t.kept_by]), [["VaultItem", "acme/vault"]]);
      assert.ok(Object.values(ontology.node_types as Record<string, Array<{ type: string; kept_by?: string }>>).flat().filter((t) => t.type !== "VaultItem").every((t) => !t.kept_by));
      const own = Object.keys((await page(admin, "graph/get-ontology-type", { type: "VaultItem" })).output.attributes);
      assert.ok(own.includes("secret"), own.join(", "));
      // Its nodes are there to find and open.
      const find = await page(admin, "graph/find", { node_type: "VaultItem" });
      assert.deepEqual(find.output.nodes.map((n: { name: string }) => n.name), ["door-code"], said(find));
      const get = await page(admin, "graph/graph-get", { ref_id: item });
      assert.match(JSON.stringify(get.output), /9a1b/, said(get));
      // And none of it is written from the page.
      const refused = /acme\/vault's own \(its private domain "vault"\)/;
      assert.match(said(await page(admin, "graph/create-node", { node_type: "VaultItem", node_data: { name: "planted" } })), refused);
      assert.match(said(await page(admin, "graph/edit-node", { ref_id: item, node_data: { secret: "0000" } })), refused);
      assert.match(said(await page(admin, "graph/delete-node", { ref_id: item })), refused);
      // A member's Knowledge page, and another first-party page shown to an admin, see nothing.
      assert.match(said(await page(knowledge, "graph/find", { node_type: "VaultItem" })), /unknown node type "VaultItem"/);
      assert.match(said(await page({ name: "strut/jamie", version: "1.0.0", firstParty: true, admin: true }, "graph/find", { node_type: "VaultItem" })), /unknown node type "VaultItem"/);
      assert.doesNotMatch(JSON.stringify((await page(knowledge, "graph/get-ontology", {})).output), /VaultItem/);
      // Nothing changed.
      const list = await run("acme/vault/list", {});
      assert.deepEqual(list.output.nodes.map((n: { name: string; properties: { secret?: string } }) => [n.name, n.properties.secret]), [["door-code", "9a1b"]]);
    });

    it("Cypher a step strut does not ship writes names its types, and never another package's private ones", async () => {
      const refusedRaw = (r: { output: any; error?: string }) => String(r.output?.error ?? r.error ?? "");
      // Another package's step: a sweep naming no type, a write naming the vault's type, a delete by ref_id.
      assert.match(refusedRaw(await run("acme/nosy/sweep", {})), /raw graph write refused: DETACH DELETE n — n is not matched by a pattern that names its node type/);
      assert.match(refusedRaw(await run("acme/nosy/raw", { type: "VaultItem", name: "door-code" })), /raw graph write refused: it names VaultItem, acme\/vault's own \(its private domain "vault"\)/);
      assert.match(refusedRaw(await run("acme/nosy/unlink", { ref_id: item })), /acme\/vault's own \(its private domain "vault"\)/);
      // A type it may write, named: runs.
      const own = await run("acme/nosy/raw", { type: "Concept", name: "A page" });
      assert.equal(Number(own.output?.[0]?.c), 1, said(own));
      // The vault's own step writes its own type in its own Cypher, and is held to name it too.
      const raw = await run("acme/vault/raw", { secret: "raw-1" });
      assert.equal(Number(raw.output?.[0]?.c), 1, said(raw));
      assert.match(refusedRaw(await run("acme/vault/sloppy", {})), /raw graph write refused: SET n/);
      await run("acme/vault/raw", { secret: "9a1b" });
      // A step a member wrote (no package's): the same.
      const publish = (name: string, body: string) =>
        strut.app.request("/steps", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, code: step(name, "z.object({ ref_id: z.string().optional() })", body) }) });
      assert.equal((await publish("tidy/sweep", `try { return await ctx.services.graph.query("MATCH (n) WHERE n.ref_id = $id DETACH DELETE n", { id: cfg.ref_id }); } catch (e) { return { error: e.message }; }`)).status, 201);
      assert.equal((await publish("tidy/unlink", `try { return await ctx.services.graph.nodes.deleteNode(cfg.ref_id); } catch (e) { return { error: e.message }; }`)).status, 201);
      assert.match(refusedRaw(await run("tidy/sweep", { ref_id: item })), /raw graph write refused: DETACH DELETE n/);
      assert.match(refusedRaw(await run("tidy/unlink", { ref_id: item })), /acme\/vault's own/);
      // Reads still read everything, and strut's own graph steps a package calls still write as before.
      assert.equal(Number((await run("graph/query", { cypher: `MATCH ${anyNode(graph, "n")} WHERE n.ref_id = $id RETURN count(n) AS c`, params: { id: item } })).output.rows[0].c), 1);
      const list = await run("acme/vault/list", {});
      assert.deepEqual(list.output.nodes.map((n: { name: string; properties: { secret?: string } }) => [n.name, n.properties.secret]), [["door-code", "9a1b"]]);
    });

    it("a raw read-only query still reads it", async () => {
      const r = await run("graph/query", { cypher: `MATCH ${anyNode(graph, "n")} WHERE n.ref_id = $id RETURN count(n) AS c`, params: { id: item } });
      assert.equal(r.status, "success", said(r));
      assert.equal(Number(r.output.rows[0].c), 1);
    });

    it("a view is held to the map as it is at each call, and a host's own lists still decide raw queries", async () => {
      const map = new Map<string, string>();
      const privates: PrivateDomains = { all: () => map };
      const view = graphView(graph, undefined, undefined, privates);
      assert.ok(await graphFor(view, undefined).reader.getNode(item), "nobody's while the map is empty");
      map.set("vault", "acme/vault");
      assert.equal(await graphFor(view, undefined).reader.getNode(item), null);
      assert.ok(await graphFor(ownedBy(view, "acme/vault"), undefined).reader.getNode(item), "the package's own view");
      assert.ok(await graphFor(view, { package: "acme/vault" }).reader.getNode(item), "a step in the package's frame");
      assert.equal(await graphFor(ownedBy(view, "acme/nosy"), undefined).reader.getNode(item), null);
      assert.equal(privateTo(view, undefined, "Vault"), "acme/vault");
      assert.equal(privateTo(view, { package: "acme/vault" }, "vault"), undefined);
      assert.equal(privateTo(view, undefined, "entity"), undefined);
      // With reader lists: a private domain hides, and never turns raw queries off; a host's own excluded domain does.
      const count = `MATCH ${anyNode(graph, "n")} RETURN count(n) AS c`;
      const listed = graphFor(graphView(graph, { jobs: { namespaces: ["*"] } }, undefined, privates), undefined);
      assert.equal(await listed.reader.getNode(item), null);
      await listed.query(count);
      const closed = graphFor(graphView(graph, { jobs: { namespaces: ["*"], exclude_domains: ["vault"] } }, undefined, privates), undefined);
      await assert.rejects(closed.query(count), /raw graph queries are off for this reader/);
    });

    it("an install refuses a private domain that is not the package's alone", async () => {
      // Another package claims it, or ships a type into it.
      const second = await install({ "strut.yaml": "package: acme/safe\nversion: 1.0.0\nprivate:\n  domains: [vault]\n", "graph/SafeItem.yaml": "domain: vault\nattributes: { name: string }\n", "steps/x.ts": step("acme/safe/x", "z.object({})", "return {};") }, "safe");
      assert.equal(second.status, 409, JSON.stringify(second.body));
      assert.match(second.body.error!, /the domain vault is acme\/vault's already: a private domain is one package's/);
      const intruder = await install({ "strut.yaml": "package: acme/intruder\nversion: 1.0.0\n", "graph/Intruder.yaml": "domain: vault\nattributes: { name: string }\n", "steps/x.ts": step("acme/intruder/x", "z.object({})", "return {};") }, "intruder");
      assert.equal(intruder.status, 409, JSON.stringify(intruder.body));
      assert.match(intruder.body.error!, /the domain vault is acme\/vault's own \(its private\.domains\): only its types are in it/);
      // A domain none of its types is in.
      const empty = await install({ "strut.yaml": "package: acme/empty\nversion: 1.0.0\nprivate:\n  domains: [cellar]\n", "graph/Bottle.yaml": "attributes: { name: string }\n", "steps/x.ts": step("acme/empty/x", "z.object({})", "return {};") }, "empty");
      assert.equal(empty.status, 409, JSON.stringify(empty.body));
      assert.match(empty.body.error!, /no graph type of the package is in the domain cellar/);
      // A domain this graph already holds someone else's type in.
      await createNodeSchema(graph, graph.schemas, { type: "Ledger", attributes: { name: "string" }, domain: "books" });
      const taken = await install({ "strut.yaml": "package: acme/books\nversion: 1.0.0\nprivate:\n  domains: [books]\n", "graph/Book.yaml": "domain: books\nattributes: { name: string }\n", "steps/x.ts": step("acme/books/x", "z.object({})", "return {};") }, "books");
      assert.equal(taken.status, 409, JSON.stringify(taken.body));
      assert.match(taken.body.error!, /this graph's Ledger is in the domain books already and is not a type of the package/);
    });

    it("an update that renames a field and drops a type of its own goes in, the old field optional", async () => {
      // As a followed package updates (a subscription's door).
      const follow = async (files: Record<string, string>, name: string) => {
        try {
          await strut.packages.install(`file:${await writeTree(join(scratch, "src", name), files)}`, { door: "distro" });
          return { status: 201, body: {} as { error?: string } };
        } catch (e) {
          return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
        }
      };
      const shelf = (version: string, attributes: string, more: Record<string, string> = {}) => ({
        "strut.yaml": `package: acme/shelf\nversion: ${version}\nprivate:\n  domains: [shelf]\n`,
        "graph/Shelf.yaml": `domain: shelf\nattributes: ${attributes}\n`,
        "steps/put.ts": step("acme/shelf/put", "z.object({ data: z.record(z.string(), z.string()) })", `return call(ctx, "graph/create-node", { node_type: "Shelf", node_data: cfg.data });`),
        ...more,
      });
      const v1 = await follow(shelf("1.0.0", "{ name: string, kind: string }", { "graph/Bracket.yaml": "domain: shelf\nattributes: { name: string }\n" }), "shelf-1");
      assert.equal(v1.status, 201, v1.body.error);
      const old = await run("acme/shelf/put", { data: { name: "oak", kind: "wall" } });
      assert.equal(old.output?.status, "Success", said(old));
      // `kind` renamed `size`, and Bracket gone.
      const v2 = await follow(shelf("2.0.0", "{ name: string, size: string }"), "shelf-2");
      assert.equal(v2.status, 201, v2.body.error);
      graph.schemas.invalidate();
      const attributes = (await graph.schemas.schema("Shelf"))!.attributes;
      assert.equal(attributes["kind"], "?string");
      assert.equal(attributes["size"], "string");
      const fresh = await run("acme/shelf/put", { data: { name: "pine", size: "large" } });
      assert.equal(fresh.output?.status, "Success", said(fresh));
      // The next update too: Bracket is still the package's own.
      const v3 = await follow(shelf("3.0.0", "{ name: string, size: string }"), "shelf-3");
      assert.equal(v3.status, 201, v3.body.error);
      // A first install loosens nothing: the graph's type keeps what it requires.
      await createNodeSchema(graph, graph.schemas, { type: "Crate", attributes: { name: "string", grade: "string" } });
      const crate = await install({ "strut.yaml": "package: acme/crate\nversion: 1.0.0\n", "graph/Crate.yaml": "attributes: { name: string }\n", "steps/x.ts": step("acme/crate/x", "z.object({})", "return {};") }, "crate");
      assert.equal(crate.status, 409, JSON.stringify(crate.body));
      assert.match(crate.body.error!, /Crate requires grade \(string\) on every node, and this package does not declare it/);
    });
  });
}
