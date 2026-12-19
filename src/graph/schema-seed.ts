/**
 * Strut domain registration — the schema meta-graph, constraints, and
 * indexes jarvis would have created for a domain of its own
 * (`plans/jarvis-graph-compat.md` §4).
 *
 * Runs at every boot of the graph backend. Idempotent and ADD-ONLY: every
 * statement is `IF NOT EXISTS` or a guarded MERGE/CREATE, and an existing
 * Schema node is only ever extended with keys it lacks — never overwritten.
 * Running it twice produces zero graph diff; running it against a
 * jarvis-seeded database changes nothing jarvis owns.
 *
 * Two deployment modes fall out of the same code path: **standalone** (a
 * fresh Neo4j — we create `Thing`, the global constraints, and the global
 * vector index too) and **shared** (jarvis already seeded those; our
 * `IF NOT EXISTS` forms are no-ops).
 *
 * Beside the Strut types it seeds the types both engines share
 * (`seed-types.ts`: Claim, Check, Evidence, Concept), each only when the
 * graph has no Schema of that name, through `createNodeSchema` — the call
 * an agent makes — and each of their edge rules only where the graph does
 * not already allow that edge. On a swarm (or a graph seeded with jarvis's
 * library) jarvis's own rows are there and allow every one of them, so
 * nothing is written (plans/ontology.md §8). Dictation's vocabulary
 * (`Lingo`, `Mishearing`) is seeded the same way; one the graph holds as
 * another type (an app's own `Lingo`) is replaced when nothing of it is
 * there and jarvis does not share the graph (`replaced`), else left as it
 * is (`foreign`: jarvis's own `Lingo` on a swarm).
 *
 * The Schema rows go through `SchemaSource` (`engine.ts`). A Ladybug file
 * seeds its own Strut types at open (`ladybug/registry.ts`, without the
 * agent-session and chat types it does not keep), so there this has nothing
 * to add; the constraints and search indexes are Neo4j DDL and run only
 * there (`engine.bolt`).
 */
import { randomUUID } from "node:crypto";
import type { Bolt } from "./bolt.js";
import type { EngineLike, GraphEngine, SchemaSource } from "./engine.js";
import { asEngine } from "./neo4j-engine.js";
import { createNodeSchema, type NodeSchemaInput } from "./schema-crud.js";
import { SchemaResolver, type NodeSchema } from "./schema-resolver.js";
import { SEED_DOMAINS, SEED_EDGES, SEED_TYPES, VOCABULARY_TYPES, notDictations } from "./seed-types.js";
import {
  THING_SCHEMA,
  THING_TYPE,
  STRUT_DOMAIN_LABEL,
  STRUT_EDGES,
  JARVIS_SOURCED_EDGES,
  STRUT_SCHEMAS,
  embeddingColumn,
  searchableAttributes,
  vectorIndexName,
  vectorIndexedPairs,
  type StrutEdgeDef,
  type StrutSchema,
} from "./strut-schemas.js";

export const STRUT_MIGRATION_ID = "strut_domain_seed_v1";
export const DOMAIN_VECTOR_INDEX = `${STRUT_DOMAIN_LABEL.toLowerCase()}_vector_index`; // domain_strut_vector_index
export const DOMAIN_FULLTEXT_INDEX_V2 = `${STRUT_DOMAIN_LABEL.toLowerCase()}_attribute_index_v2`;
export const GLOBAL_VECTOR_INDEX = "text_embeddings_vector_index";
/** The one keyword index of a Neo4j graph strut alone holds: every node's
 *  composed search text (`Data_Bank`, the writer's `search_text`), as a
 *  Ladybug file's one FTS index (plans/ontology.md item 4). A graph jarvis
 *  shares keeps jarvis's per-domain attribute indexes instead. */
export const SEARCH_TEXT_INDEX = "strut_search_text_index";
/** The same search text, one domain's nodes: what an untyped search reads
 *  on such a graph around a type that says `untyped_search: false`
 *  (search.ts `untypedOut`), as it reads `domain_<d>_vector_index`. */
export const domainSearchTextIndex = (domain: string): string => `domain_${domain.toLowerCase()}_search_text_index`;
export const domainSearchTextIndexDdl = (domain: string): string =>
  `CREATE FULLTEXT INDEX \`${domainSearchTextIndex(domain)}\` IF NOT EXISTS FOR (n:\`Domain_${domain.toLowerCase()}\`) ON EACH [n.Data_Bank]
   OPTIONS { indexConfig: { \`fulltext.analyzer\`: 'english' } }`;

const VECTOR_OPTIONS =
  "OPTIONS { indexConfig: { `vector.dimensions`: 384, `vector.similarity_function`: 'cosine' } }";

/**
 * Run one schema statement (CREATE CONSTRAINT / INDEX … IF NOT EXISTS),
 * tolerating a pre-existing EQUIVALENT object under a different shape: a
 * jarvis database may carry a plain index on `Data_Bank(ref_id)` where we
 * ask for a uniqueness constraint (Neo4j then refuses: "A constraint cannot
 * be created until the index has been dropped"). jarvis's own seeder logs
 * and continues in that case; so do we — the existing object serves the
 * same purpose and is jarvis-owned. Returns the skip reason, or null.
 */
export async function schemaStatement(bolt: Bolt, cypher: string): Promise<string | null> {
  try {
    await bolt.run(cypher);
    return null;
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (/already exists|cannot be created until|equivalent/i.test(msg)) return msg.split("\n")[0]!;
    throw e;
  }
}

export interface SeedReport {
  /** `file`: the store seeded its Strut types itself at open (Ladybug). */
  mode: "standalone" | "shared" | "file";
  /** Schema types created on this run. */
  createdSchemas: string[];
  /** Existing schemas that were extended with missing keys (add-only). */
  reconciled: Record<string, string[]>;
  /** Edge-schema rows created on this run, as `SRC-[EDGE]->TGT`. */
  createdEdgeSchemas: string[];
  /** Edge-schema rows skipped because an endpoint Schema is absent. */
  skippedEdgeSchemas: string[];
  /** Schema statements skipped because an equivalent jarvis-owned object
   *  already exists under another shape (see `schemaStatement`). */
  skippedSchemaObjects: string[];
  /** A seed type the graph already holds under another key (jarvis's
   *  `Person`, keyed by its name), or a vocabulary type it holds as another
   *  type (an app's own `Lingo`) with something of it there, left exactly as
   *  it is: type → why. Strut writes none of its own nodes of such a type
   *  (the projector's `Person`, dictation's words). */
  foreign: Record<string, string>;
  /** A vocabulary type the graph held as another type with nothing of it
   *  (no node, live or deleted, no subtype), replaced by dictation's: type → why. */
  replaced: Record<string, string>;
}

/**
 * Flatten a schema the way jarvis stores it: core keys and attributes as
 * top-level properties, no `attributes` blob (`schema_crud.py:932,989`).
 * `Thing`'s `name` sits at its top level and flattens the same way.
 */
export function flattenSchema(schema: StrutSchema | typeof THING_SCHEMA): Record<string, unknown> {
  const { attributes, ...core } = schema;
  const flat: Record<string, unknown> = { ...core, ...attributes };
  // `exact_key` is strut's composition rule (strut-schemas.ts), not a
  // jarvis schema key: on the node it would read as an attribute. `embed`
  // IS a jarvis key, but only once jarvis knows it: on a Schema node an
  // older jarvis reads it as a required attribute, so strut's own types
  // keep their mark in code (plans/semantic-search.md ruling 2).
  delete flat["exact_key"];
  delete flat["embed"];
  return flat;
}

/** Seed the Strut domain. Safe to call on every boot. */
export async function seedStrutDomain(e: EngineLike): Promise<SeedReport> {
  const engine = asEngine(e);
  const src = engine.schemaSource;
  const bolt = engine.bolt;
  const report: SeedReport = {
    mode: "shared",
    createdSchemas: [],
    reconciled: {},
    createdEdgeSchemas: [],
    skippedEdgeSchemas: [],
    skippedSchemaObjects: [],
    foreign: {},
    replaced: {},
  };
  if (src.holdsStrutTypes) return { ...report, mode: "file" };
  // Neo4j DDL (constraints, search indexes): nothing to run on Ladybug,
  // whose tables and indexes the handle creates at open.
  const ddl = async (cypher: string) => {
    if (!bolt) return;
    const skipped = await schemaStatement(bolt, cypher);
    if (skipped) report.skippedSchemaObjects.push(skipped);
  };

  // 1. Thing root — a jarvis-seeded Thing is left untouched.
  const hadThing = (await src.schemaRow(THING_TYPE))?.type === THING_TYPE;
  report.mode = hadThing ? "shared" : "standalone";
  if (!hadThing) await src.createSchema({ ...flattenSchema(THING_SCHEMA), ref_id: randomUUID() });

  // 2. Each Strut schema: guard (case-insensitive, no is_deleted filter — a
  //    soft-deleted schema blocks re-create, same as jarvis's seeder), create
  //    on miss, add-only reconcile on hit.
  for (const schema of STRUT_SCHEMAS) {
    const flat = flattenSchema(schema);
    const hit = await src.schemaRow(schema.type);
    if (!hit) {
      await src.createSchema({ ...flat, ref_id: randomUUID() });
      report.createdSchemas.push(schema.type);
    } else {
      const live = new Set(Object.keys(hit.props));
      const missing: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(flat)) {
        if (k === "type" || k === "parent" || k === "ref_id") continue;
        if (!live.has(k)) missing[k] = v;
      }
      if (Object.keys(missing).length > 0) {
        await src.extendSchema(hit.type, missing);
        report.reconciled[schema.type] = Object.keys(missing).sort();
      }
    }

    // 3. CHILD_OF to Thing (type resolution, inheritance, and the edge-schema
    //    ancestor walk all depend on it).
    await src.ensureChildOf(schema.type, THING_TYPE, randomUUID());

    // 4. Per-type (node_key, namespace) uniqueness + node_key range index.
    await ddl(
      `CREATE CONSTRAINT ${`unique_${schema.type.toLowerCase()}_node_key`} IF NOT EXISTS
       FOR (n:\`${schema.type}\`) REQUIRE (n.node_key, n.namespace) IS UNIQUE`,
    );
    await ddl(`CREATE INDEX IF NOT EXISTS FOR (n:\`${schema.type}\`) ON (n.node_key)`);
    if (schema.type === "StrutAppVersion") {
      // listApps reads every version of a namespace in one query.
      await ddl(`CREATE INDEX IF NOT EXISTS FOR (n:\`StrutAppVersion\`) ON (n.namespace)`);
      await ddl(`CREATE INDEX IF NOT EXISTS FOR (n:\`StrutAppVersion\`) ON (n.namespace, n.name)`);
    }
  }

  // 4a. The search-text keyword index, on a graph strut alone holds (no
  //     jarvis `About` node): every type's searchable fields, whoever made
  //     the type and whenever, with no index per domain. Before 4b, so the
  //     seed types get no per-domain fulltext index (`createNodeSchema`).
  const resolver = new SchemaResolver(engine);
  const alone = !(await resolver.hiddenSets()).jarvis;
  if (alone) {
    await ddl(
      `CREATE FULLTEXT INDEX \`${SEARCH_TEXT_INDEX}\` IF NOT EXISTS FOR (n:Data_Bank) ON EACH [n.Data_Bank]
       OPTIONS { indexConfig: { \`fulltext.analyzer\`: 'english' } }`,
    );
  }

  // 4b. The types both engines seed (Claim, Check, Evidence, Concept): each
  //     created only when no Schema has its name — a soft-deleted one too, as
  //     above. On a graph strut holds alone the row is strut's, so an
  //     attribute added in code since (`Concept.step`) is added to it,
  //     add-only, as a Strut type's is. One jarvis seeded is left exactly as
  //     it is, and so is one keyed another way (jarvis's `Person`, keyed by
  //     its name, or one a box declared so), which gets no rule of ours
  //     either (`notOurs`, 6).
  const notOurs = new Set<string>();
  const seedOpts = { hasSearchTextIndex: alone, ensuredDomains: new Set<string>() };
  for (const t of SEED_TYPES) {
    const hit = await src.schemaRow(t.type);
    if (hit) {
      const held = await resolver.schema(hit.type);
      if (held && held.key_spec !== t.key_spec) {
        notOurs.add(t.type);
        report.foreign[t.type] = `${hit.type}: keyed by ${held.key_spec}, not ${t.key_spec}`;
        continue;
      }
      if (!alone) continue;
      const missing: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(t.attributes)) if (!(k in hit.props)) missing[k] = v;
      if (Object.keys(missing).length > 0) {
        await src.extendSchema(hit.type, missing);
        report.reconciled[t.type] = Object.keys(missing).sort();
      }
      continue;
    }
    if (t.parent && notOurs.has(t.parent)) {
      notOurs.add(t.type);
      report.foreign[t.type] = `${t.type}: parent ${t.parent} is foreign`;
      continue;
    }
    await createNodeSchema(engine, resolver, seedTypeInput(t), seedOpts);
    report.createdSchemas.push(t.type);
  }

  // 4c. Dictation's vocabulary (Lingo, Mishearing): created when missing.
  //     One the graph holds is extended add-only when it is dictation's —
  //     keyed by ref_id, requiring nothing dictation does not write — on any
  //     graph. One that is not (an app's own `Lingo`; jarvis's, on a swarm)
  //     is replaced by dictation's on a graph strut holds alone when nothing
  //     of it is there (no node, live or deleted, in any namespace, no
  //     subtype, no edge rule: its Schema node and its CHILD_OF link go,
  //     `replaced`), and otherwise left exactly as it is (`foreign`): neither
  //     extended nor written, so nothing is half one type and half the
  //     other. jarvis's rows are never touched.
  const vocabularyInput = (t: NodeSchema) => ({ ...seedTypeInput(t), ...(t.embed ? {} : { embed: false }) });
  for (const t of VOCABULARY_TYPES) {
    const hit = await src.schemaRow(t.type);
    if (!hit) {
      await createNodeSchema(engine, resolver, vocabularyInput(t), seedOpts);
      report.createdSchemas.push(t.type);
      continue;
    }
    resolver.invalidate();
    const held = await resolver.schema(hit.type);
    const why = held ? notDictations(held, t) : "its schema does not resolve";
    if (why && alone && (await holdsNothing(engine, hit.type))) {
      await src.deleteSchema(hit.type);
      resolver.invalidate();
      await createNodeSchema(engine, resolver, vocabularyInput(t), seedOpts);
      report.replaced[t.type] = `${hit.type}: ${why}`;
      continue;
    }
    if (why) {
      report.foreign[t.type] = `${hit.type}: ${why}`;
      continue;
    }
    const missing: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(t.attributes)) if (!(k in hit.props)) missing[k] = v;
    if (Object.keys(missing).length > 0) {
      await src.extendSchema(hit.type, missing);
      report.reconciled[t.type] = Object.keys(missing).sort();
    }
  }

  // 5. Global objects (jarvis-owned in shared mode; IF NOT EXISTS is a no-op).
  await ddl(
    `CREATE CONSTRAINT unique_node_key_global IF NOT EXISTS
     FOR (n:Node) REQUIRE (n.node_key, n.namespace) IS UNIQUE`,
  );
  await ddl(`CREATE CONSTRAINT IF NOT EXISTS FOR (n:Data_Bank) REQUIRE n.ref_id IS UNIQUE`);

  // 6. Edge schemas — one relationship per registry row between Schema nodes.
  for (const e of [...STRUT_EDGES.filter((e) => !e.ladybugOnly), ...JARVIS_SOURCED_EDGES]) {
    const r = await seedEdgeSchema(src, e);
    if (r === "created") report.createdEdgeSchemas.push(`${e.source}-[${e.edge}]->${e.target}`);
    else if (r === "skipped") report.skippedEdgeSchemas.push(`${e.source}-[${e.edge}]->${e.target}`);
  }
  //    The seed types' edge rules: only where the graph does not already
  //    allow the edge (jarvis's `Claim -[ABOUT]-> Thing`, its allowlist), so
  //    a graph jarvis seeded gets no rows of ours beside its own.
  resolver.invalidate();
  for (const e of SEED_EDGES) {
    if (notOurs.has(e.source) || notOurs.has(e.target)) continue;
    if (await resolver.edgeSchema(e.edge, e.source, e.target)) continue;
    if ((await src.ensureEdgeSchema(e.source, e.edge, e.target, { ref_id: randomUUID() }))?.created) {
      report.createdEdgeSchemas.push(`${e.source}-[${e.edge}]->${e.target}`);
    }
  }

  // 7. Vector indexes — the one thing jarvis does NOT auto-create for a new
  //    domain at startup. Domain, global (standalone), and per-stem.
  await ddl(
    `CREATE VECTOR INDEX \`${DOMAIN_VECTOR_INDEX}\` IF NOT EXISTS
     FOR (n:\`${STRUT_DOMAIN_LABEL}\`) ON n.text_embeddings ${VECTOR_OPTIONS}`,
  );
  await ddl(
    `CREATE VECTOR INDEX \`${GLOBAL_VECTOR_INDEX}\` IF NOT EXISTS
     FOR (n:Data_Bank) ON n.text_embeddings ${VECTOR_OPTIONS}`,
  );
  for (const { type, prop } of vectorIndexedPairs()) {
    await ddl(
      `CREATE VECTOR INDEX \`${vectorIndexName(type, prop)}\` IF NOT EXISTS
       FOR (n:\`${type}\`) ON n.${embeddingColumn(prop)} ${VECTOR_OPTIONS}`,
    );
  }

  // 8. Fulltext (english analyzer `_v2` form — the one jarvis's queries use).
  //    Property list = sorted searchable attrs + node_key, like jarvis's
  //    v2 builder (`attribute_index_helper.py:823,838`).
  const props = [...searchableAttributes(), "node_key"].map((p) => `n.\`${p}\``).join(", ");
  await ddl(
    `CREATE FULLTEXT INDEX \`${DOMAIN_FULLTEXT_INDEX_V2}\` IF NOT EXISTS
     FOR (n:\`${STRUT_DOMAIN_LABEL}\`) ON EACH [${props}]
     OPTIONS { indexConfig: { \`fulltext.analyzer\`: 'english' } }`,
  );

  // 8a. On a graph strut holds alone, each domain's search text as well
  //     (`domainSearchTextIndex`): made here for every domain the graph has,
  //     and by `createNodeSchema` for a domain a new type brings.
  if (alone) {
    const rows = await engine.query(`MATCH (s:Schema) WHERE s.domain IS NOT NULL RETURN DISTINCT toLower(s.domain) AS d`);
    for (const r of rows) {
      const d = String(r["d"]);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(d) && !seedOpts.ensuredDomains.has(d)) await ddl(domainSearchTextIndexDdl(d));
    }
  }

  // 9. Migration ledger stamp so jarvis's runner sees done work, not conflict.
  await ddl(
    `CREATE CONSTRAINT migration_id_unique IF NOT EXISTS
     FOR (m:Migration) REQUIRE m.migration_id IS UNIQUE`,
  );
  await src.stampMigration(STRUT_MIGRATION_ID);

  return report;
}

/** Whether nothing of `type` is in the graph: no node of it, live or
 *  soft-deleted, in any namespace, and nothing in the ontology tied to it
 *  but its own link to its parent — no subtype, no edge rule (jarvis's
 *  `Lingo` is the end of `DefinedTerm`'s rules). */
async function holdsNothing(engine: GraphEngine, type: string): Promise<boolean> {
  const [nodes] = await engine.query(`MATCH ${engine.dialect.node("n", type)} RETURN count(n) AS c`);
  const [ties] = await engine.query(
    `MATCH (s:Schema {type: $t})-[r]-() WHERE NOT (type(r) = 'CHILD_OF' AND startNode(r) = s) RETURN count(r) AS c`,
    { t: type },
  );
  return Number(nodes?.["c"] ?? 1) === 0 && Number(ties?.["c"] ?? 1) === 0;
}

/** A seed type as `createNodeSchema` takes it, with its Neo4j domain. */
function seedTypeInput(t: NodeSchema): NodeSchemaInput {
  return {
    type: t.type,
    parent: t.parent,
    attributes: { ...t.attributes },
    key_spec: t.key_spec,
    index: [...t.index],
    title_key: t.title_key,
    description_key: t.description_key,
    domain: SEED_DOMAINS[t.type],
    ...(t.type_description ? { type_description: t.type_description } : {}),
    ...(t.role ? { role: t.role } : {}),
    ...(t.identifiers?.length ? { identifiers: [...t.identifiers] } : {}),
  };
}

/**
 * `MERGE (source)-[r:EDGE]->(target)` between two `:Schema` nodes, stamping
 * `ref_id` on create only. A missing endpoint would make MERGE a silent
 * zero-row no-op, so the existence check is explicit: Strut endpoints must
 * exist (bug otherwise); a jarvis-owned endpoint (`Person`) may legitimately
 * be absent in standalone mode → skipped, and `PUBLISHED_BY` stays a
 * property until shared mode.
 */
async function seedEdgeSchema(src: SchemaSource, e: StrutEdgeDef): Promise<"created" | "existing" | "skipped"> {
  const r = await src.ensureEdgeSchema(e.source, e.edge, e.target, { ref_id: randomUUID() });
  if (!r) {
    if (e.note) return "skipped";
    throw new Error(`seedEdgeSchema: endpoint Schema missing for ${e.source}-[${e.edge}]->${e.target}`);
  }
  return r.created ? "created" : "existing";
}
