import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import type { PeopleReader } from "../people.js";
import { openGraphBackend, type GraphBackend } from "./backend.js";
import { NEO4J_DIALECT } from "./neo4j-engine.js";
import { composeNodeKey } from "./node-writer.js";
import { CONCEPT_TYPE, HAS_WORK_CONCEPT_EDGE, PERSON_TYPE, SEED_TYPES } from "./seed-types.js";
import {
  ensureWorkConcept,
  findWorkConcept,
  shortActorId,
  workConceptName,
  workConceptStarterDocs,
} from "./work-concept.js";
import addPage from "../steps/lib/knowledge/add-page.js";
import editPage from "../steps/lib/knowledge/edit-page.js";

const makePeople = (map: Record<string, string>): PeopleReader => ({
  names: async (actors) =>
    Object.fromEntries(actors.filter((a) => map[a]).map((a) => [a, { name: map[a]! }])),
});

const stepCtx = (backend: GraphBackend, actor?: string): StepContext<StrutCapabilities> =>
  ({
    runId: "r-test",
    path: "test/step",
    actor,
    services: { graph: backend },
  }) as unknown as StepContext<StrutCapabilities>;

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("work-concept helpers (pure)", () => {
  it("shortActorId takes the last 8 chars of actor", () => {
    assert.equal(shortActorId("02a1b2c3d4e5f60718293a4b"), "18293a4b");
    assert.equal(shortActorId("alice"), "alice");
    assert.equal(shortActorId("  1234567890  "), "34567890");
  });

  it("workConceptName formats display name and shortActorId", () => {
    assert.equal(
      workConceptName("Alex Chen", "02a1b2c3d4e5f60718293a4b"),
      "Alex Chen · Work Preferences (18293a4b)",
    );
    assert.equal(workConceptName("   ", "emp-0001"), "emp-0001 · Work Preferences (emp-0001)");
  });

  it("workConceptStarterDocs scopes the tree to Stadeum work preferences and excludes Peel", () => {
    const docs = workConceptStarterDocs("Alex Chen");
    assert.match(docs, /Alex Chen/);
    assert.match(docs, /Stadeum/i);
    assert.match(docs, /Peel.*out of scope/i);
  });
});

// ── LadybugDB integration tests ─────────────────────────────────────────────

describe("work-concept & ownership guards (LadybugDB)", () => {
  let dir: string;
  let backend: GraphBackend;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-work-concept-"));
    backend = await openGraphBackend(
      { kind: "ladybug", path: join(dir, "graph.lbug"), namespace: "default" },
      { embeddings: false, skipBoot: true },
    );
  });

  afterEach(async () => {
    await backend?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("findWorkConcept is read-only and returns null before bootstrap", async () => {
    assert.equal(await findWorkConcept(backend, "actor-alice-00001111"), null);
    assert.equal(await findWorkConcept(backend, "   "), null);
    const persons = await backend.query(
      `MATCH ${backend.dialect.node("p", PERSON_TYPE, { namespace: "$ns" })} RETURN count(p) AS c`,
      { ns: backend.namespace },
    );
    assert.equal(Number(persons[0]?.["c"] ?? 0), 0, "findWorkConcept creates no Person");
  });

  it("ensureWorkConcept lazily creates Person + root Concept + HAS_WORK_CONCEPT and is idempotent under concurrency", async () => {
    const actor = "02deadbeef00001111aabbcc";
    const people = makePeople({ [actor]: "Alex Chen" });

    const results = await Promise.all([
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
    ]);
    const first = results[0]!;
    assert.ok(first, "returns WorkConcept");
    for (const r of results) assert.deepEqual(r, first, "all concurrent callers get the same root");

    assert.equal(first.name, "Alex Chen · Work Preferences (11aabbcc)");
    assert.equal(first.owner_actor, actor);

    const stored = await backend.reader.getNode(first.ref_id);
    assert.equal(stored?.properties["owner_actor"], actor);
    assert.match(String(stored?.properties["docs"] ?? ""), /Peel.*out of scope/i);

    const found = await findWorkConcept(backend, actor);
    assert.deepEqual(found, first);

    // Calling ensureWorkConcept again after completion returns the same node without duplicates.
    const again = await ensureWorkConcept(backend, actor, people);
    assert.deepEqual(again, first);

    const edgeCount = await backend.query(
      `MATCH ${backend.dialect.node("p", PERSON_TYPE, { namespace: "$ns", actor: "$actor" })}-[r:${HAS_WORK_CONCEPT_EDGE}]->${backend.dialect.node("c", CONCEPT_TYPE, { namespace: "$ns" })} RETURN count(r) AS c`,
      { ns: backend.namespace, actor },
    );
    assert.equal(Number(edgeCount[0]?.["c"] ?? 0), 1, "exactly one HAS_WORK_CONCEPT edge");
  });

  it("keeps two employees with the same display name completely distinct", async () => {
    const actorA = "emp-0000aaaa1111";
    const actorB = "emp-0000bbbb2222";
    const people = makePeople({ [actorA]: "Alex Chen", [actorB]: "Alex Chen" });

    const rootA = (await ensureWorkConcept(backend, actorA, people))!;
    const rootB = (await ensureWorkConcept(backend, actorB, people))!;

    assert.notEqual(rootA.ref_id, rootB.ref_id);
    assert.notEqual(rootA.person_ref_id, rootB.person_ref_id);
    assert.equal(rootA.name, "Alex Chen · Work Preferences (aaaa1111)");
    assert.equal(rootB.name, "Alex Chen · Work Preferences (bbbb2222)");
    assert.equal((await findWorkConcept(backend, actorA))?.ref_id, rootA.ref_id);
    assert.equal((await findWorkConcept(backend, actorB))?.ref_id, rootB.ref_id);
  });

  it("knowledge/add-page recursively inherits owner_actor down an employee's subtree", async () => {
    const alice = "emp-alice-11112222";
    const root = (await ensureWorkConcept(backend, alice, makePeople({ [alice]: "Alice" })))!;
    const ctx = stepCtx(backend, alice);

    // Level 1: child under root
    const childCfg = addPage.input.parse({
      source_ref_id: root.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Alice · Code Reviews", description: "How Alice reviews PRs", docs: "Prefers small PRs." },
    });
    assert.equal(await addPage.answerGated!(childCfg, ctx), undefined);
    const childRes = (await addPage.run(childCfg, ctx)) as { status: string; target_ref_id: string };
    assert.equal(childRes.status, "Success");
    const childNode = await backend.reader.getNode(childRes.target_ref_id);
    assert.equal(childNode?.properties["owner_actor"], alice);

    // Level 2: grandchild under child
    const grandCfg = addPage.input.parse({
      source_ref_id: childRes.target_ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Alice · TypeScript Style", description: "TS preferences", docs: "Strict null checks." },
    });
    assert.equal(await addPage.answerGated!(grandCfg, ctx), undefined);
    const grandRes = (await addPage.run(grandCfg, ctx)) as { status: string; target_ref_id: string };
    assert.equal(grandRes.status, "Success");
    const grandNode = await backend.reader.getNode(grandRes.target_ref_id);
    assert.equal(grandNode?.properties["owner_actor"], alice);

    // Shared tree leaves owner_actor unset
    const sharedParent = await backend.nodes.write(
      { type: CONCEPT_TYPE, data: { name: "Engineering Playbook", description: "Shared" } },
      "create",
    );
    const sharedChildCfg = addPage.input.parse({
      source_ref_id: sharedParent.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Release Checklist", description: "Shared checklist" },
    });
    const sharedRes = (await addPage.run(sharedChildCfg, ctx)) as { status: string; target_ref_id: string };
    assert.equal(sharedRes.status, "Success");
    const sharedChild = await backend.reader.getNode(sharedRes.target_ref_id);
    assert.equal(sharedChild?.properties["owner_actor"], undefined);
  });

  it("knowledge/add-page refuses shared/cross-employee key collisions and mismatched target_ref_id links", async () => {
    const alice = "emp-alice-11112222";
    const bob = "emp-bob-33334444";
    const people = makePeople({ [alice]: "Alice", [bob]: "Bob" });
    const rootAlice = (await ensureWorkConcept(backend, alice, people))!;
    const rootBob = (await ensureWorkConcept(backend, bob, people))!;
    const ctx = stepCtx(backend, alice);

    // Seed a shared Concept "Code Review"
    const shared = await backend.nodes.write(
      { type: CONCEPT_TYPE, data: { name: "Code Review", description: "Company shared policy" } },
      "create",
    );

    // 1. Adding inline "Code Review" under Alice collides with the shared Concept
    const collideShared = addPage.input.parse({
      source_ref_id: rootAlice.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Code Review", description: "Alice's review habits" },
    });
    const r1 = (await addPage.answerGated!(collideShared, ctx)) as { status?: string; note?: string };
    assert.equal(r1?.status, "refused");
    assert.match(r1.note!, /shared Concept/);
    assert.match(r1.note!, /<Display Name> · Code Review/);
    assert.deepEqual(await addPage.run(collideShared, ctx), r1);
    assert.equal((await backend.reader.getNode(shared.ref_id))?.properties["owner_actor"], undefined, "shared Concept untouched");

    // 2. Alice creates "Standup Notes", then Bob tries to create "Standup Notes" -> refused
    const aliceStandup = addPage.input.parse({
      source_ref_id: rootAlice.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Standup Notes", description: "Alice's standup format" },
    });
    const aliceStandupRes = (await addPage.run(aliceStandup, ctx)) as { status: string; target_ref_id: string };
    assert.equal(aliceStandupRes.status, "Success");

    const bobCollide = addPage.input.parse({
      source_ref_id: rootBob.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Standup Notes", description: "Bob's standup format" },
    });
    const r2 = (await addPage.answerGated!(bobCollide, stepCtx(backend, bob))) as { status?: string; note?: string };
    assert.equal(r2?.status, "refused");
    assert.match(r2.note!, new RegExp(alice));
    assert.deepEqual(await addPage.run(bobCollide, stepCtx(backend, bob)), r2);

    // 3. Adding "Standup Notes" under a shared parent collides with Alice's owned Concept -> refused
    const sharedCollide = addPage.input.parse({
      source_ref_id: shared.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Standup Notes", description: "Shared standup" },
    });
    const r3 = (await addPage.answerGated!(sharedCollide, ctx)) as { status?: string; note?: string };
    assert.equal(r3?.status, "refused");
    assert.match(r3.note!, /employee-owned Concept/);
    assert.deepEqual(await addPage.run(sharedCollide, ctx), r3);

    // 4. Linking existing target_ref_id with mismatched owner_actor -> refused
    const linkSharedUnderAlice = addPage.input.parse({
      source_ref_id: rootAlice.ref_id,
      edge_type: "PARENT_OF",
      target_ref_id: shared.ref_id,
    });
    const r4 = (await addPage.answerGated!(linkSharedUnderAlice, ctx)) as { status?: string; note?: string };
    assert.equal(r4?.status, "refused");
    assert.match(r4.note!, /cannot link existing Concept/);
    assert.deepEqual(await addPage.run(linkSharedUnderAlice, ctx), r4);

    const linkAliceUnderBob = addPage.input.parse({
      source_ref_id: rootBob.ref_id,
      edge_type: "PARENT_OF",
      target_ref_id: aliceStandupRes.target_ref_id,
    });
    const r5 = (await addPage.answerGated!(linkAliceUnderBob, stepCtx(backend, bob))) as { status?: string; note?: string };
    assert.equal(r5?.status, "refused");
    assert.match(r5.note!, /cannot link existing Concept/);
    assert.deepEqual(await addPage.run(linkAliceUnderBob, stepCtx(backend, bob)), r5);

    const linkAliceUnderShared = addPage.input.parse({
      source_ref_id: shared.ref_id,
      edge_type: "PARENT_OF",
      target_ref_id: aliceStandupRes.target_ref_id,
    });
    const r6 = (await addPage.answerGated!(linkAliceUnderShared, ctx)) as { status?: string; note?: string };
    assert.equal(r6?.status, "refused");
    assert.match(r6.note!, /cannot link employee-owned Concept/);
    assert.deepEqual(await addPage.run(linkAliceUnderShared, ctx), r6);

    // 5. Spoofing owner_actor in target_data -> refused
    const spoofUnderAlice = addPage.input.parse({
      source_ref_id: rootAlice.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Alice · Spoof", owner_actor: bob },
    });
    const r7 = (await addPage.answerGated!(spoofUnderAlice, ctx)) as { status?: string; note?: string };
    assert.equal(r7?.status, "refused");
    assert.match(r7.note!, /cannot set owner_actor/);
  });

  it("knowledge/edit-page forbids setting, altering, or deleting owner_actor while allowing normal edits", async () => {
    const alice = "emp-alice-11112222";
    const bob = "emp-bob-33334444";
    const root = (await ensureWorkConcept(backend, alice, makePeople({ [alice]: "Alice" })))!;
    const shared = await backend.nodes.write(
      { type: CONCEPT_TYPE, data: { name: "Shared Handbook", description: "Team rules" } },
      "create",
    );
    const ctx = stepCtx(backend, alice);

    // Alter owner_actor via node_data
    const alterCfg = editPage.input.parse({ ref_id: root.ref_id, node_data: { owner_actor: bob } });
    const alterGated = await editPage.answerGated!(alterCfg, ctx);
    assert.match(String(alterGated), /owner_actor is immutable/);
    assert.match(String(await editPage.run(alterCfg, ctx)), /owner_actor is immutable/);

    // Set owner_actor on a shared Concept via node_data
    const setCfg = editPage.input.parse({ ref_id: shared.ref_id, node_data: { owner_actor: alice } });
    assert.match(String(await editPage.answerGated!(setCfg, ctx)), /owner_actor is immutable/);
    assert.match(String(await editPage.run(setCfg, ctx)), /owner_actor is immutable/);

    // Delete owner_actor via properties_to_be_deleted
    const delCfg = editPage.input.parse({ ref_id: root.ref_id, properties_to_be_deleted: ["owner_actor"] });
    assert.match(String(await editPage.answerGated!(delCfg, ctx)), /owner_actor is immutable/);
    assert.match(String(await editPage.run(delCfg, ctx)), /owner_actor is immutable/);

    // Edit owner_actor via edits array
    const editAttrCfg = editPage.input.parse({
      ref_id: root.ref_id,
      edits: [{ property: "owner_actor", old: alice, new: bob }],
    });
    assert.match(String(await editPage.answerGated!(editAttrCfg, ctx)), /owner_actor is immutable/);
    assert.match(String(await editPage.run(editAttrCfg, ctx)), /owner_actor is immutable/);

    // Normal edit succeeds and preserves owner_actor
    const okCfg = editPage.input.parse({
      ref_id: root.ref_id,
      node_data: { description: "Updated work preferences summary" },
    });
    assert.equal(await editPage.answerGated!(okCfg, ctx), undefined);
    const okRes = (await editPage.run(okCfg, ctx)) as { status: string };
    assert.equal(okRes.status, "Success");
    const updated = await backend.reader.getNode(root.ref_id);
    assert.equal(updated?.properties["owner_actor"], alice);
    assert.equal(updated?.properties["description"], "Updated work preferences summary");
  });
});

// ── Neo4j-dialect fake tests ────────────────────────────────────────────────

interface FakeNode {
  ref_id: string;
  node_type: string;
  namespace: string;
  key: string;
  properties: Record<string, unknown>;
}

interface FakeEdge {
  edge: string;
  source_ref_id: string;
  target_ref_id: string;
}

function createNeo4jFake(opts: { foreignPerson?: boolean; conceptHasOwner?: boolean } = {}) {
  const nodes = new Map<string, FakeNode>();
  const edges: FakeEdge[] = [];
  const queries: string[] = [];
  const personSchema = SEED_TYPES.find((s) => s.type === PERSON_TYPE)!;
  const conceptSchema = SEED_TYPES.find((s) => s.type === CONCEPT_TYPE)!;

  const backend = {
    kind: "neo4j" as const,
    namespace: "default",
    dialect: NEO4J_DIALECT,
    schemas: {
      schema: async (type: string) => {
        if (type === PERSON_TYPE) {
          return opts.foreignPerson ? { ...personSchema, key_spec: "person-name", attributes: { name: "string" } } : personSchema;
        }
        if (type === CONCEPT_TYPE) {
          if (opts.conceptHasOwner === false) {
            const { owner_actor: _drop, ...rest } = conceptSchema.attributes;
            return { ...conceptSchema, attributes: rest };
          }
          return conceptSchema;
        }
        return null;
      },
    },
    query: async (cypher: string, params: Record<string, unknown> = {}) => {
      queries.push(cypher);
      // Person -[:HAS_WORK_CONCEPT]-> Concept lookup (by actor or by personRef)
      if (cypher.includes(`:${HAS_WORK_CONCEPT_EDGE}`)) {
        const ns = String(params["ns"] ?? "default");
        const matchPerson = (p: FakeNode) => {
          if (p.node_type !== PERSON_TYPE || p.namespace !== ns) return false;
          if (typeof params["personRef"] === "string") return p.ref_id === params["personRef"];
          if (typeof params["actor"] === "string") return p.properties["actor"] === params["actor"];
          return false;
        };
        for (const e of edges) {
          if (e.edge !== HAS_WORK_CONCEPT_EDGE) continue;
          const p = nodes.get(e.source_ref_id);
          const c = nodes.get(e.target_ref_id);
          if (p && c && matchPerson(p) && c.node_type === CONCEPT_TYPE && c.namespace === ns) {
            return [{ person_ref_id: p.ref_id, ref_id: c.ref_id, name: c.properties["name"], owner_actor: c.properties["owner_actor"] }];
          }
        }
        return [];
      }
      // Person lookup by actor (from personNode)
      if (cypher.includes("`Person`") && typeof params["actor"] === "string") {
        const ns = String(params["ns"] ?? "default");
        for (const p of nodes.values()) {
          if (p.node_type === PERSON_TYPE && p.namespace === ns && p.properties["actor"] === params["actor"]) {
            return [{ ref_id: p.ref_id, name: p.properties["name"] }];
          }
        }
        return [];
      }
      return [];
    },
    nodes: {
      write: async (input: { type: string; data: Record<string, unknown> }, _mode?: string, wOpts?: { namespace?: string }) => {
        const ns = wOpts?.namespace ?? "default";
        const key =
          input.type === CONCEPT_TYPE
            ? composeNodeKey(conceptSchema, input.data)
            : `person-${randomUUID()}`;
        if (input.type === CONCEPT_TYPE) {
          for (const existing of nodes.values()) {
            if (existing.node_type === CONCEPT_TYPE && existing.namespace === ns && existing.key === key) {
              existing.properties = { ...existing.properties, ...input.data };
              return { ref_id: existing.ref_id, key, created: false };
            }
          }
        }
        const ref_id = randomUUID();
        nodes.set(ref_id, { ref_id, node_type: input.type, namespace: ns, key, properties: { ...input.data } });
        return { ref_id, key, created: true };
      },
      update: async (ref_id: string, patch: { set?: Record<string, unknown>; remove?: string[] }) => {
        const n = nodes.get(ref_id);
        if (!n) throw new Error(`not found: ${ref_id}`);
        if (patch.set) Object.assign(n.properties, patch.set);
        for (const k of patch.remove ?? []) delete n.properties[k];
      },
    },
    edges: {
      write: async (input: { edge: string; source_ref_id: string; target_ref_id: string }) => {
        const exists = edges.some(
          (e) => e.edge === input.edge && e.source_ref_id === input.source_ref_id && e.target_ref_id === input.target_ref_id,
        );
        if (!exists) edges.push({ edge: input.edge, source_ref_id: input.source_ref_id, target_ref_id: input.target_ref_id });
        return {
          ref_id: randomUUID(),
          created: !exists,
          source_ref_id: input.source_ref_id,
          target_ref_id: input.target_ref_id,
        };
      },
      writeMany: async (items: Array<{ edge: string; source_ref_id: string; target_ref_id: string }>) => {
        for (const item of items) {
          const exists = edges.some(
            (e) => e.edge === item.edge && e.source_ref_id === item.source_ref_id && e.target_ref_id === item.target_ref_id,
          );
          if (!exists) edges.push({ edge: item.edge, source_ref_id: item.source_ref_id, target_ref_id: item.target_ref_id });
        }
      },
    },
    reader: {
      resolveNamespace: async (ns?: string) => ns ?? "default",
      getNode: async (ref_id: string) => {
        const n = nodes.get(ref_id);
        if (!n) return null;
        return { ref_id: n.ref_id, node_type: n.node_type, name: String(n.properties["name"] ?? ""), properties: { ...n.properties } };
      },
      getNodeByKey: async (type: string, key: string, namespace?: string) => {
        const ns = namespace ?? "default";
        for (const n of nodes.values()) {
          if (n.node_type === type && n.namespace === ns && n.key === key) {
            return { ref_id: n.ref_id, node_type: n.node_type, name: String(n.properties["name"] ?? ""), properties: { ...n.properties } };
          }
        }
        return null;
      },
    },
  } as unknown as GraphBackend;

  return { backend, nodes, edges, queries };
}

describe("work-concept & ownership guards (Neo4j-dialect fake)", () => {
  it("uses Neo4j label/live dialect and deduplicates concurrent ensureWorkConcept calls", async () => {
    const { backend, nodes, edges, queries } = createNeo4jFake();
    const actor = "03cafe000011223344";
    const people = makePeople({ [actor]: "Sam Rivera" });

    assert.equal(await findWorkConcept(backend, actor), null);

    const [a, b, c] = await Promise.all([
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
      ensureWorkConcept(backend, actor, people),
    ]);
    assert.ok(a);
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    assert.equal(a.name, "Sam Rivera · Work Preferences (11223344)");
    assert.equal(a.owner_actor, actor);
    assert.equal(nodes.size, 2, "one Person + one Concept");
    assert.equal(edges.length, 1, "one HAS_WORK_CONCEPT edge");
    assert.ok(queries.some((q) => q.includes("(p:`Person`") && q.includes("`Concept`")), "used Neo4j label dialect");

    const found = await findWorkConcept(backend, actor);
    assert.deepEqual(found, a);
  });

  it("returns null gracefully when Person is foreign or Concept lacks owner_actor", async () => {
    const f1 = createNeo4jFake({ foreignPerson: true });
    assert.equal(await ensureWorkConcept(f1.backend, "alice"), null);
    assert.equal(await findWorkConcept(f1.backend, "alice"), null);

    const f2 = createNeo4jFake({ conceptHasOwner: false });
    assert.equal(await ensureWorkConcept(f2.backend, "alice"), null);
    assert.equal(await findWorkConcept(f2.backend, "alice"), null);
  });

  it("enforces recursive inheritance, collision refusal, and owner_actor immutability on Neo4j-dialect fake", async () => {
    const { backend } = createNeo4jFake();
    const alice = "emp-alice-99887766";
    const root = (await ensureWorkConcept(backend, alice, makePeople({ [alice]: "Alice" })))!;
    const ctx = stepCtx(backend, alice);

    // Seed shared Concept
    await backend.nodes.write({ type: CONCEPT_TYPE, data: { name: "Deployment" } }, "create");

    // Collision with shared Concept refused
    const collideCfg = addPage.input.parse({
      source_ref_id: root.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Deployment" },
    });
    const refused = (await addPage.answerGated!(collideCfg, ctx)) as { status?: string; note?: string };
    assert.equal(refused?.status, "refused");
    assert.match(refused.note!, /shared Concept/);

    // Disambiguated child inherits owner_actor
    const childCfg = addPage.input.parse({
      source_ref_id: root.ref_id,
      edge_type: "PARENT_OF",
      target_type: "Concept",
      target_data: { name: "Alice · Deployment", description: "Alice's deploy habits" },
    });
    const res = (await addPage.run(childCfg, ctx)) as { status: string; target_ref_id: string };
    assert.equal(res.status, "Success");
    const child = await backend.reader.getNode(res.target_ref_id);
    assert.equal(child?.properties["owner_actor"], alice);

    // Editing owner_actor refused
    const editCfg = editPage.input.parse({ ref_id: res.target_ref_id, properties_to_be_deleted: ["owner_actor"] });
    assert.match(String(await editPage.answerGated!(editCfg, ctx)), /owner_actor is immutable/);
  });
});
