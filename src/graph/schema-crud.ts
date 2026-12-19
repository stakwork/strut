/**
 * Node-schema registration — the write side of the `:Schema` meta-graph for
 * types that are NOT Strut's own, mirroring jarvis's `POST /v2/schema`
 * (`schema_service.create_schema` + `schema_crud.create_schema`):
 *
 *   - the parent must already be a Schema (default `Thing`); the type must
 *     not (`ERROR_SCHEMA_EXISTS`), except that a soft-deleted one is
 *     replaced, as jarvis's service does;
 *   - attributes are `name → type string` over jarvis's grammar
 *     (`string | boolean | int | float | complex | datetime | list`, `?` =
 *     optional); names are bare identifiers and may not reuse a core schema
 *     key or a generic node property;
 *   - `key_spec` is `-`-joined attribute tokens, stored as
 *     `<type lower>-<tokens>` (a Neo4j Schema node's `node_key`, a name
 *     still accepted as input); every token must be a declared attribute
 *     (`name` is inherited from Thing and always available);
 *   - `index` defaults to the key tokens and must name attributes;
 *   - `title_key` (a field, or a `{first} {last}` template) and
 *     `description_key` default to `name` and `description`;
 *   - the schema is written flat (core keys + attributes as top-level
 *     properties, like `schema-seed.ts`), linked `CHILD_OF` its parent, and
 *     given the per-type `(node_key, namespace)` uniqueness constraint +
 *     node_key index on Neo4j. The domain's search indexes are created when absent
 *     (`ensure_indexes_for_schema`).
 *
 * The type's rules (plans/graph-memory-plan.md step 2), enforced by the
 * writers: `role` (`NODE_ROLES`: an entity or concept needs a title, a
 * source is keyword-only by default), `embed`, `identifiers` (attributes
 * whose value names one node in a namespace) and `key` (the plan's name for
 * the key spec; `ref_id` makes every write a new node). One rule is read by
 * search instead: `untyped_search: false` leaves the type's nodes out of a
 * search that names no type and no domain (search.ts `untypedOut`). One is
 * read by a delete: `erase_on_delete: true` removes a node of the type, its
 * edges and its vector, where any other type's is hidden
 * (`NodeWriter.deleteNode`). One is read by nobody but the database:
 * `find_by` lists the fields the type's nodes are looked up by, and on
 * Neo4j each gets an index (`ensureFindIndexes`), so a `graph/find` on one
 * reads the nodes that match, not every node of the type. An edge type's
 * `temporal` and `cardinality` are rules on its edge rules
 * (`SchemaResolver.createEdgeSchema`), never on a node type.
 *
 * `createNodeSchema` also EXTENDS an existing non-Strut schema — add-only,
 * the way `seedStrutDomain` reconciles: attributes the schema lacks are
 * added, nothing existing is changed, identity keys (`type`, `parent`,
 * `key_spec`, `index`) are never touched. That is what lets a workflow add
 * `verdict` to a jarvis-seeded `Claim` without editing the ontology by hand.
 * The rules are the exception: a `role`, `embed`, `identifiers`,
 * `untyped_search`, `erase_on_delete` or `find_by` given is set, and a `key` given re-keys every node of the type. Both check the
 * stored nodes first — two live nodes sharing an identifier value, or two
 * nodes the new key would give one key, refuse the change, and nothing is
 * written.
 *
 * On a Ladybug file names are one-to-one across the ontology
 * (plans/memory-in-workspace-graph.md decision 9): a type's name and its
 * `aliases` may not be another type's name or alias, case-blind, and a type
 * `managed_by` an owner (memory) is extended by that owner only. Neo4j
 * keeps jarvis's rules (`SchemaSource.typesNamed` is Ladybug's).
 *
 * Strut's own types are a closed in-code registry (`strut-schemas.ts`) and
 * are refused here. On Ladybug the same calls write `Schema` rows, and a
 * new attribute adds its column (`ladybug/ontology.ts`), refused when the
 * name is already a column of another type.
 */
import { randomUUID } from "node:crypto";
import { nowMs } from "./deletion.js";
import type { EngineLike, GraphEngine, GraphKind } from "./engine.js";
import type { Bolt } from "./bolt.js";
import { asEngine, storedName } from "./neo4j-engine.js";
import { GraphValidationError, composeNodeKey, keyedByRef, refNodeKey } from "./node-writer.js";
import { NODE_ROLES, isNodeRole, type NodeSchema, type SchemaResolver } from "./schema-resolver.js";
import { SEARCH_TEXT_INDEX, domainSearchTextIndexDdl, schemaStatement } from "./schema-seed.js";
import { RESERVED_ATTRIBUTE_NAMES, SCHEMA_CORE_PROPERTIES, STRUT_SCHEMAS, THING_TYPE, TYPE_OWNABLE_CORE, isGenericProperty, isStrutType } from "./strut-schemas.js";
import { titleFields } from "./title.js";

/**
 * `get_searchable_attributes_from_schema`: with an explicit index → index
 * fields + title_key + description_key; otherwise every string-typed
 * non-core attribute (plus index/title/description keys).
 */
export function searchableAttributesOf(schema: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const rawIndex = schema["index"];
  const indexFields = Array.isArray(rawIndex) ? rawIndex.map(String).filter(Boolean) : typeof rawIndex === "string" && rawIndex ? [rawIndex] : [];
  const add = (k: unknown) => {
    if (typeof k === "string" && k.trim()) out.add(k.trim());
  };
  if (indexFields.length) {
    for (const f of indexFields) add(f);
    add(schema["title_key"]);
    add(schema["description_key"]);
    return out;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (SCHEMA_CORE_PROPERTIES.has(k)) continue;
    if (v === "string" || v === "?string") out.add(k);
  }
  out.add("node_key");
  add(schema["title_key"]);
  add(schema["description_key"]);
  return out;
}

export interface NodeSchemaInput {
  /** New type label, e.g. `Evidence`. */
  type: string;
  /** Parent type (must exist as a Schema). Default `Thing`. */
  parent?: string;
  /** Attribute name → jarvis type string (`?` prefix = optional). */
  attributes: Record<string, string>;
  /** `-`-joined attribute tokens that identify a node, e.g. `name` or
   *  `claim_text-speaker_name`. Default `name`. A `<type>-` prefix is
   *  accepted and not doubled. */
  key_spec?: string;
  /** jarvis's name for `key_spec`, accepted so saved workflows keep working. */
  node_key?: string;
  /** Searchable attributes; default = the key tokens. */
  index?: string[];
  /** The field a node's title comes from, or a `{first} {last}` template.
   *  Default `name`. */
  title_key?: string;
  /** Default `description`. */
  description_key?: string;
  /** Domain the type belongs to (→ `Domain_<domain>` label). Default `entity`. */
  domain?: string;
  type_description?: string;
  /** Other names the type answers to; each unique across the ontology. */
  aliases?: string[];
  /** The owner whose writes the type is reserved for (`memory`). */
  managed_by?: string;
  /** What its nodes are: entity | concept | claim | source | record
   *  (`NODE_ROLES`), inherited by its subtypes. */
  role?: string;
  /** Attributes whose value names one node of the type in a namespace: a
   *  second live node with the same value is refused. */
  identifiers?: string[];
  /** `false`: keyword search only, never an embedding. Default false for a
   *  `source`, else inherited (true). */
  embed?: boolean;
  /** `false`: a search that names no type and no domain leaves its nodes
   *  out; one that names it or its domain finds them. Inherited (true). */
  untyped_search?: boolean;
  /** `true`: a delete removes a node of the type, its edges and its vector
   *  for good, instead of hiding it; nothing is left to restore. For nodes
   *  copied from somewhere else, which can be made again. Inherited (false). */
  erase_on_delete?: boolean;
  /** The fields its nodes are looked up by (`graph/find`'s `where`): on
   *  Neo4j each gets an index. Scalar attributes of the type. Not inherited:
   *  a subtype names its own. */
  find_by?: string[];
  /** The type's key: `-`-joined attribute tokens like `key_spec`, or
   *  `ref_id` (every write a new node). Unlike `key_spec`, on an existing
   *  type a different key re-keys its nodes. */
  key?: string;
}

/** A validated, normalized schema ready to write. */
export interface NodeSchemaPlan {
  type: string;
  parent: string;
  key_spec: string;
  tokens: string[];
  index: string[];
  domain: string;
  attributes: Record<string, string>;
  aliases: string[];
  /** The flat `:Schema` node properties (core keys + attributes). */
  flat: Record<string, unknown>;
}

export interface NodeSchemaResult {
  /** True when a new Schema node was written; false when an existing one
   *  was extended (or already had everything). */
  created: boolean;
  ref_id: string;
  type: string;
  parent: string;
  key_spec: string;
  /** Attributes added to an existing schema (always empty on create). */
  added: string[];
  /** Full effective attribute map after the write (inherited included). */
  attributes: Record<string, string>;
  /** The rules an existing schema had changed (`role`, `embed`,
   *  `untyped_search`, `erase_on_delete`, `identifiers`, `find_by`,
   *  `key_spec`); empty on create. */
  changed: string[];
  /** Nodes given a new key by a change of `key`. */
  rekeyed: number;
}

const TYPE_LABEL = /^[A-Za-z][A-Za-z0-9_]*$/;
const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TYPE_GRAMMAR = /^\??(string|boolean|int|float|complex|datetime|list)$/;
const VECTOR_OPTIONS = "OPTIONS { indexConfig: { `vector.dimensions`: 384, `vector.similarity_function`: 'cosine' } }";

/** Why a type that declares `title` must take its title from it. */
const titleOwnRule = (titleKey: string) =>
  `a type that declares its own title attribute takes its title from it: title_key must be "title", not ${JSON.stringify(titleKey)} (name the attribute something else, e.g. job_title)`;

/** Validate one attribute declaration. Reserved = jarvis's protected schema
 *  keys + the generic node properties the writer stamps. Dual-use names
 *  (`description`, `source_link`, `name`) are allowed, as in jarvis — note
 *  the resolver treats a core-key attribute as optional regardless of its
 *  declared type (`schema-resolver.ts` `fromDb`), so a `description:
 *  "string"` is required only when it is a node_key token. */
export function checkAttribute(type: string, name: string, value: unknown, kind?: GraphKind): void {
  if (!IDENT.test(name)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, "attribute name is not a bare identifier", name);
  if (RESERVED_ATTRIBUTE_NAMES.has(name) || isGenericProperty(name)) {
    throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, "attribute name is a reserved schema/system property", name);
  }
  // Neo4j keeps a type's own `created_at` / `created_by` beside the core
  // stamps; a Ladybug file has one of each, the core.
  if (kind === "ladybug" && TYPE_OWNABLE_CORE.has(name)) {
    const hint = name === "created_at" ? "name the type's date something else (e.g. published_at, started_at)" : "name the type's field something else (e.g. author)";
    throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `${name} is a core attribute on this graph, set by the writer — ${hint}`, name);
  }
  if (typeof value !== "string" || !TYPE_GRAMMAR.test(value)) {
    throw new GraphValidationError("WRONG_TYPE", type, `attribute type must be one of string|boolean|int|float|complex|datetime|list (optionally ?-prefixed), got ${JSON.stringify(value)}`, name);
  }
}

/**
 * Pure validation + normalization of a schema input (no DB). Throws a
 * `GraphValidationError` on the first problem. Existence checks (parent,
 * duplicate type) happen in `createNodeSchema`. `known` is the attributes
 * the type already has or inherits (name → type string), which its key,
 * index, identifiers and title may name besides its own.
 */
export function planNodeSchema(input: NodeSchemaInput, kind?: GraphKind, known: Readonly<Record<string, string>> = {}): NodeSchemaPlan {
  const type = String(input.type ?? "").trim();
  if (!TYPE_LABEL.test(type)) throw new GraphValidationError("UNKNOWN_TYPE", type || "?", "type must match ^[A-Za-z][A-Za-z0-9_]*$");
  if (type === "*" || type === THING_TYPE) throw new GraphValidationError("UNKNOWN_TYPE", type, "cannot create the root or wildcard schema");
  if (isStrutType(type)) throw new GraphValidationError("UNKNOWN_TYPE", type, "Strut's own types are a closed in-code registry");
  const parent = String(input.parent ?? THING_TYPE).trim() || THING_TYPE;
  if (!TYPE_LABEL.test(parent)) throw new GraphValidationError("UNKNOWN_TYPE", type, `parent must match ^[A-Za-z][A-Za-z0-9_]*$, got ${JSON.stringify(input.parent)}`, "parent");

  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.attributes ?? {})) {
    checkAttribute(type, k, v, kind);
    attributes[k] = v as string;
  }
  const declared = new Set(["name", ...Object.keys(known), ...Object.keys(attributes)]);

  const prefix = `${type.toLowerCase()}-`;
  let rawKey = String(input.key ?? input.key_spec ?? input.node_key ?? "name").trim();
  if (rawKey.toLowerCase().startsWith(prefix)) rawKey = rawKey.slice(prefix.length);
  // `ref_id`: no key of its own — every create is a new node (`keyedByRef`).
  const byRef = rawKey === REF_KEY;
  const tokens = byRef ? [] : rawKey.split("-").map((t) => t.trim()).filter(Boolean);
  if (!byRef && tokens.length === 0) throw new GraphValidationError("MISSING_REQUIRED", type, "key_spec needs at least one attribute token", "key_spec");
  for (const t of tokens) {
    if (!declared.has(t)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `key_spec token ${t} is not a declared attribute`, "key_spec");
  }
  const key_spec = byRef ? REF_KEY : `${prefix}${tokens.join("-")}`;

  const index = (input.index ?? (byRef ? ["name"] : tokens)).map((f) => String(f).trim()).filter(Boolean);
  for (const f of index) {
    if (!declared.has(f)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `index field ${f} is not a declared attribute`, "index");
  }
  // A type with its own `title` field keeps the node's title in it (the
  // core `title` is that one property or column), so it is its title_key.
  const titleKey = input.title_key || ("title" in attributes ? "title" : "name");
  if ("title" in attributes && titleKey !== "title") throw new GraphValidationError("WRONG_TYPE", type, titleOwnRule(titleKey), "title_key");
  for (const [key, val] of [["title_key", input.title_key], ["description_key", input.description_key]] as const) {
    if (val === undefined) continue;
    for (const f of key === "title_key" ? titleFields(val) : [val]) {
      if (!declared.has(f)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `${key} ${val}: ${f} is not a declared attribute`, key);
    }
  }
  const domain = String(input.domain ?? "entity").trim() || "entity";
  if (!IDENT.test(domain)) throw new GraphValidationError("WRONG_TYPE", type, "domain must be a bare identifier", "domain");
  // Case-blind, as a type name is: the first spelling of each is kept.
  const aliases: string[] = [];
  for (const a of (input.aliases ?? []).map((x) => String(x).trim())) {
    const lower = a.toLowerCase();
    if (a && lower !== type.toLowerCase() && !aliases.some((x) => x.toLowerCase() === lower)) aliases.push(a);
  }
  for (const a of aliases) if (!TYPE_LABEL.test(a)) throw new GraphValidationError("UNKNOWN_TYPE", type, `alias must match ^[A-Za-z][A-Za-z0-9_]*$, got ${JSON.stringify(a)}`, "aliases");
  const managed_by = input.managed_by?.trim() || undefined;
  const rules = planRules(type, input, (k) => attributes[k] ?? known[k] ?? (k === "name" ? "string" : undefined));

  const flat: Record<string, unknown> = {
    type,
    parent,
    key_spec,
    index,
    domain,
    title_key: titleKey,
    description_key: input.description_key || "description",
    ...(input.type_description ? { type_description: input.type_description } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(managed_by ? { managed_by } : {}),
    ...rules,
    ...attributes,
  };
  return { type, parent, key_spec, tokens, index, domain, attributes, aliases, flat };
}

/** A type keyed by its nodes' ref_ids (`keyedByRef`, node-writer.ts). */
const REF_KEY = "ref_id";

/** The node rules an input sets, checked: a known role, a boolean embed,
 *  untyped_search and erase_on_delete, identifiers and find_by that are
 *  scalar attributes of the type. */
function planRules(type: string, input: NodeSchemaInput, typeOf: (attr: string) => string | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input.role !== undefined) {
    if (!isNodeRole(input.role)) throw new GraphValidationError("WRONG_TYPE", type, `role is one of ${NODE_ROLES.join(", ")}, got ${JSON.stringify(input.role)}`, "role");
    out["role"] = input.role;
  }
  if (input.embed !== undefined) {
    if (typeof input.embed !== "boolean") throw new GraphValidationError("WRONG_TYPE", type, "embed is true or false", "embed");
    out["embed"] = input.embed;
  }
  if (input.untyped_search !== undefined) {
    if (typeof input.untyped_search !== "boolean") throw new GraphValidationError("WRONG_TYPE", type, "untyped_search is true or false", "untyped_search");
    out["untyped_search"] = input.untyped_search;
  }
  if (input.erase_on_delete !== undefined) {
    if (typeof input.erase_on_delete !== "boolean") throw new GraphValidationError("WRONG_TYPE", type, "erase_on_delete is true or false", "erase_on_delete");
    out["erase_on_delete"] = input.erase_on_delete;
  }
  if (input.identifiers !== undefined) {
    if (!Array.isArray(input.identifiers)) throw new GraphValidationError("WRONG_TYPE", type, "identifiers is a list of attribute names", "identifiers");
    const ids = [...new Set(input.identifiers.map((x) => String(x).trim()).filter(Boolean))];
    for (const id of ids) {
      const t = typeOf(id);
      if (!t) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `identifier ${id} is not a declared attribute`, "identifiers");
      if (/^\??(list|complex)$/.test(t)) throw new GraphValidationError("WRONG_TYPE", type, `identifier ${id} is a ${t}: an identifier is one value`, "identifiers");
    }
    out["identifiers"] = ids;
  }
  if (input.find_by !== undefined) {
    if (!Array.isArray(input.find_by)) throw new GraphValidationError("WRONG_TYPE", type, "find_by is a list of attribute names", "find_by");
    const fields = [...new Set(input.find_by.map((x) => String(x).trim()).filter(Boolean))].sort();
    for (const f of fields) {
      const t = typeOf(f);
      if (!t) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", type, `find_by field ${f} is not a declared attribute`, "find_by");
      if (/^\??(list|complex)$/.test(t)) throw new GraphValidationError("WRONG_TYPE", type, `find_by field ${f} is a ${t}: a lookup compares one value`, "find_by");
    }
    out["find_by"] = fields;
  }
  return out;
}

/**
 * On Neo4j, an index for each field a type is looked up by (`find_by`), on
 * the type's own label: what `graph/find` and a package's own query match
 * on. Each is `IF NOT EXISTS`, so a type registered again (a package's
 * update) makes only what is missing, and one a box lost comes back. An
 * index is never dropped: a field taken off the list keeps its index, as a
 * type keeps an attribute. A LadybugDB file keeps no index but its key's,
 * so there the list is only recorded.
 */
export async function ensureFindIndexes(bolt: Bolt, schema: Pick<NodeSchema, "type" | "attributes">, fields: readonly string[]): Promise<void> {
  if (!TYPE_LABEL.test(schema.type)) return;
  for (const f of fields) {
    if (!IDENT.test(f)) continue;
    await schemaStatement(bolt, `CREATE INDEX IF NOT EXISTS FOR (n:\`${schema.type}\`) ON (n.\`${storedName(schema, f)}\`)`);
  }
}

export interface CreateNodeSchemaOptions {
  /** Pre-computed `SEARCH_TEXT_INDEX` presence (avoids a `SHOW INDEXES` round-trip per type during bulk seeding). */
  hasSearchTextIndex?: boolean;
  /** Lowercased domain names whose domain-level fulltext and vector indexes were already ensured in this pass. */
  ensuredDomains?: Set<string>;
}

/**
 * Create the schema (or add-only extend an existing non-Strut one). The
 * resolver's caches are invalidated so the next write sees the new type.
 */
export async function createNodeSchema(e: EngineLike, resolver: SchemaResolver, input: NodeSchemaInput, opts?: CreateNodeSchemaOptions): Promise<NodeSchemaResult> {
  const engine = asEngine(e);
  const src = engine.schemaSource;
  // Adopt the live casing of an existing type / parent (jarvis
  // `resolve_graph_label` / `resolve_canonical_node_type`).
  const existingType = typeof input.type === "string" && input.type.trim() ? await resolver.resolveType(input.type) : null;
  const parent = (await resolver.resolveType(String(input.parent ?? THING_TYPE).trim() || THING_TYPE)) ?? null;
  // What the type has or inherits already, which its key and rules may name.
  const held = existingType && !isStrutType(existingType) ? await resolver.schema(existingType) : parent && !isStrutType(parent) ? await resolver.schema(parent) : null;
  const plan = planNodeSchema(input, engine.kind, held?.attributes ?? {});
  const managedBy = typeof plan.flat["managed_by"] === "string" ? (plan.flat["managed_by"] as string) : undefined;

  if (!parent) throw new GraphValidationError("UNKNOWN_TYPE", plan.type, `parent schema ${plan.parent} does not exist`, "parent");
  if (isStrutType(parent)) throw new GraphValidationError("UNKNOWN_TYPE", plan.type, "Strut's own types cannot be extended (closed registry)", "parent");

  const result = await engine.tx(async (tx) => {
    // One name, one type, one owner (decision 9), where the store keeps it.
    for (const held of (await src.typesNamed?.([plan.type, ...plan.aliases], tx)) ?? []) {
      const same = held.type.toLowerCase() === plan.type.toLowerCase();
      if (same && held.managed_by !== managedBy) {
        throw new GraphValidationError("DUPLICATE_KEY", plan.type, `${held.type} is owned by ${held.managed_by ?? "this server"}; it cannot be declared or extended here`);
      }
      if (same) continue;
      const clash = [plan.type, ...plan.aliases].find((n) => n.toLowerCase() === held.type.toLowerCase() || held.aliases.some((a) => a.toLowerCase() === n.toLowerCase()))!;
      const what = clash.toLowerCase() === held.type.toLowerCase() ? "the type" : "an alias of";
      throw new GraphValidationError("DUPLICATE_KEY", plan.type, `${clash} is already ${what} ${held.type}${held.managed_by ? ` (owned by ${held.managed_by})` : ""}: a name or alias names one type`, clash === plan.type ? undefined : "aliases");
    }
    if (existingType) {
      if (isStrutType(existingType)) throw new GraphValidationError("UNKNOWN_TYPE", existingType, "Strut's own types are a closed in-code registry");
      const live = await src.schemaRow(existingType, { live: true }, tx);
      if (live && live.type === existingType) {
        // Extend: add only attributes the schema lacks.
        const have = new Set(Object.keys(live.props));
        const missing: Record<string, string> = {};
        for (const [k, v] of Object.entries(plan.attributes)) if (!have.has(k)) missing[k] = v;
        const liveTitleKey = typeof live.props["title_key"] === "string" && live.props["title_key"] ? String(live.props["title_key"]) : "name";
        if ("title" in missing && liveTitleKey !== "title") throw new GraphValidationError("WRONG_TYPE", existingType, titleOwnRule(liveTitleKey), "title");
        // The rules given that differ from the stored ones, and a new key.
        const rules: Record<string, unknown> = {};
        for (const k of RULE_KEYS) if (k in plan.flat && JSON.stringify(plan.flat[k]) !== JSON.stringify(live.props[k] ?? null)) rules[k] = plan.flat[k];
        const newKey = input.key !== undefined && plan.key_spec !== live.props["key_spec"] ? plan.key_spec : undefined;
        // Every check before the first write (on Ladybug a new attribute is
        // DDL, and a transaction that ran DDL must not roll back).
        const schema = held!;
        const ids = Array.isArray(rules["identifiers"]) ? (rules["identifiers"] as string[]) : [];
        const nodes = ids.length || newKey ? await engine.nodeEngine.ofType(tx, existingType) : [];
        if (ids.length) refuseSharedIdentifiers(engine, schema, ids, nodes);
        const rekeys = newKey ? planRekey(engine, { ...schema, key_spec: newKey }, nodes) : [];
        if (Object.keys(missing).length) await src.extendSchema(existingType, missing, tx);
        if (newKey) rules["key_spec"] = newKey;
        if (Object.keys(rules).length) await src.extendSchema(existingType, rules, tx);
        for (const r of rekeys) await engine.nodeEngine.update(tx, schema, r.ref_id, { key: r.key }, []);
        return { created: false, ref_id: String(live.ref_id), type: existingType, added: Object.keys(missing).sort(), changed: Object.keys(rules).sort(), rekeyed: rekeys.length };
      }
      // A soft-deleted schema is replaced (jarvis: delete_schema_permanently, then create).
      await src.deleteSchema(existingType, tx);
    }
    const ref_id = randomUUID();
    await src.createSchema({ ...plan.flat, parent, ref_id }, tx);
    await src.ensureChildOf(plan.type, parent, randomUUID(), tx);
    return { created: true, ref_id, type: plan.type, added: [] as string[], changed: [] as string[], rekeyed: 0 };
  });

  const bolt = engine.bolt;
  if (result.created && bolt) {
    // Neo4j DDL cannot run inside the write transaction. Same objects as
    // the seeders; a Ladybug file has its indexes from the handle's open.
    const t = result.type;
    await schemaStatement(bolt, `CREATE CONSTRAINT ${`unique_${t.toLowerCase()}_node_key`} IF NOT EXISTS FOR (n:\`${t}\`) REQUIRE (n.node_key, n.namespace) IS UNIQUE`);
    await schemaStatement(bolt, `CREATE INDEX IF NOT EXISTS FOR (n:\`${t}\`) ON (n.node_key)`);
    const d = plan.domain.toLowerCase();
    // A graph with the search-text index keyword-searches every type through
    // it, and keeps the same text per domain for an untyped search to read
    // around a type that says `untyped_search: false`; a graph jarvis shares
    // keeps an attribute index per domain, as jarvis does.
    const searchText = await bolt.run(`SHOW INDEXES YIELD name WHERE name = $name RETURN count(*) AS c`, { name: SEARCH_TEXT_INDEX });
    if (Number(searchText[0]?.["c"] ?? 0) > 0) await schemaStatement(bolt, domainSearchTextIndexDdl(d));
    else {
      const props = [...new Set([...searchableAttributesOf(plan.flat), "node_key"])].sort().map((p) => `n.\`${p}\``).join(", ");
      await schemaStatement(
        bolt,
        `CREATE FULLTEXT INDEX \`domain_${d}_attribute_index_v2\` IF NOT EXISTS FOR (n:\`Domain_${d}\`) ON EACH [${props}]
         OPTIONS { indexConfig: { \`fulltext.analyzer\`: 'english' } }`,
      );
    }
    await schemaStatement(bolt, `CREATE VECTOR INDEX \`domain_${d}_vector_index\` IF NOT EXISTS FOR (n:\`Domain_${d}\`) ON n.text_embeddings ${VECTOR_OPTIONS}`);
  }

  resolver.invalidate();
  const schema = await resolver.schema(result.type);
  // The lookups' indexes whenever the list is given, new or not: a type
  // registered again makes what is missing.
  const findBy = plan.flat["find_by"];
  if (bolt && schema && Array.isArray(findBy) && findBy.length) await ensureFindIndexes(bolt, schema, findBy as string[]);
  return {
    created: result.created,
    ref_id: result.ref_id,
    type: result.type,
    parent: schema?.parent ?? parent,
    key_spec: schema?.key_spec ?? plan.key_spec,
    added: result.added,
    attributes: schema?.attributes ?? plan.attributes,
    changed: result.changed,
    rekeyed: result.rekeyed,
  };
}

/** The rules an extend may change (`key_spec` through `key`, `planRekey`). */
const RULE_KEYS = ["role", "embed", "untyped_search", "erase_on_delete", "identifiers", "find_by"] as const;

/** Refuse identifiers two live nodes of the type share in one namespace. */
function refuseSharedIdentifiers(engine: GraphEngine, schema: NodeSchema, ids: string[], nodes: Array<{ ref_id: string; props: Record<string, unknown> }>): void {
  for (const id of ids) {
    const seen = new Map<string, string>();
    for (const n of nodes) {
      const v = n.props[id];
      if (n.props["deleted_at"] != null || v === null || v === undefined || v === "") continue;
      const slot = `${String(n.props["namespace"] ?? engine.namespace)}\u0000${String(v)}`;
      const other = seen.get(slot);
      if (other) throw new GraphValidationError("DUPLICATE_KEY", schema.type, `${other} and ${n.ref_id} share ${id} ${JSON.stringify(v)}: an identifier names one node`, "identifiers");
      seen.set(slot, n.ref_id);
    }
  }
}

/** Every node's key under the type's new key spec, and the ones that
 *  change; refused when a node lacks a key attribute or two nodes in one
 *  namespace would share a key. Pure. */
function planRekey(engine: GraphEngine, schema: NodeSchema, nodes: Array<{ ref_id: string; props: Record<string, unknown> }>): Array<{ ref_id: string; key: string }> {
  const seen = new Map<string, string>();
  const out: Array<{ ref_id: string; key: string }> = [];
  for (const n of nodes) {
    let key: string;
    try {
      key = keyedByRef(schema) ? refNodeKey(schema.type, n.ref_id) : composeNodeKey(schema, n.props);
    } catch (err) {
      if (!(err instanceof GraphValidationError)) throw err;
      throw new GraphValidationError("MISSING_REQUIRED", schema.type, `node ${n.ref_id} has no ${err.attribute ?? "key attribute"}, so it has no key under ${schema.key_spec}`, "key");
    }
    const slot = `${String(n.props["namespace"] ?? engine.namespace)}\u0000${key}`;
    const other = seen.get(slot);
    if (other) throw new GraphValidationError("DUPLICATE_KEY", schema.type, `${other} and ${n.ref_id} would share the key ${key}: the type cannot take ${schema.key_spec}`, "key");
    seen.set(slot, n.ref_id);
    if (key !== n.props["key"]) out.push({ ref_id: n.ref_id, key });
  }
  return out;
}

// ── Schema impact, soft-delete, and permanent purge ─────────────────────────

/** Internal graph-plumbing node types that must never be deleted via schema CRUD. */
const INTERNAL_PLUMBING_TYPES = new Set(["schema", "edgetext", "merge"]);
const STRUT_TYPES_LOWER = new Set(STRUT_SCHEMAS.map((s) => s.type.toLowerCase()));

export interface SchemaProtection {
  protected: boolean;
  system: boolean;
  reason: string | null;
}

/** Whether `type` is a protected / system schema that cannot be deleted. Pure. */
export function schemaProtection(type: string): SchemaProtection {
  const t = type.trim();
  const lower = t.toLowerCase();
  if (t === "*") return { protected: true, system: true, reason: "Wildcard schema cannot be deleted" };
  if (lower === THING_TYPE.toLowerCase()) {
    return { protected: true, system: true, reason: "Thing is the root ontology schema and cannot be deleted" };
  }
  if (isStrutType(t) || STRUT_TYPES_LOWER.has(lower)) {
    return { protected: true, system: true, reason: "Strut system types are a closed in-code registry and cannot be deleted" };
  }
  if (INTERNAL_PLUMBING_TYPES.has(lower)) {
    return { protected: true, system: true, reason: `${t} is an internal graph type and cannot be deleted` };
  }
  return { protected: false, system: false, reason: null };
}

export interface SchemaImpact {
  type: string;
  ref_id: string | null;
  domain: string | null;
  is_deleted: boolean;
  deleted_at: number | null;
  /** Live (non-deleted) instances of this type. */
  node_count: number;
  /** Soft-deleted instances of this type. */
  deleted_node_count: number;
  /** Total instances (live + soft-deleted) of this type. */
  total_node_count: number;
  /** Distinct incident edges touching instances of this type. */
  edge_count: number;
  /** Active (non-deleted) direct child schemas connected via CHILD_OF. */
  child_schemas: string[];
  protected: boolean;
  system: boolean;
  protected_reason: string | null;
  can_soft_delete: boolean;
  can_permanent_delete: boolean;
}

export interface SoftDeleteSchemaResult {
  type: string;
  ref_id: string | null;
  mode: "soft";
  deleted_at: number;
  deleted_nodes: number;
  deleted_edges: number;
  already_deleted: boolean;
}

export interface PurgeSchemaOptions {
  /** Explicit confirmation flag required for permanent purge. */
  confirm_permanent: boolean;
}

export interface PurgeSchemaResult {
  type: string;
  ref_id: string | null;
  mode: "permanent";
  deleted_nodes: number;
  deleted_edges: number;
  purged_schema: true;
}

/**
 * Inspect the deletion impact of a node type (live or already soft-deleted):
 * instance counts, incident edge count, active CHILD_OF child schemas, and
 * protected/system status.
 */
export async function schemaImpact(e: EngineLike, resolver: SchemaResolver, rawType: string): Promise<SchemaImpact> {
  const type = String(rawType ?? "").trim();
  if (!type) throw new GraphValidationError("UNKNOWN_TYPE", "?", "type is required");
  const engine = asEngine(e);
  const src = engine.schemaSource;
  const row = await src.schemaRow(type, { live: false });
  const initialProt = schemaProtection(row?.type ?? type);
  if (!row && !initialProt.protected) {
    throw new GraphValidationError("NOT_FOUND", type, `schema "${type}" does not exist`);
  }
  const canonicalType = row?.type ?? (isStrutType(type) ? (await resolver.resolveType(type)) ?? type : type);
  const prot = schemaProtection(canonicalType);
  const child_schemas = row ? await src.childSchemas(canonicalType) : [];
  const stats = TYPE_LABEL.test(canonicalType) ? await src.schemaStats(canonicalType) : { live_nodes: 0, deleted_nodes: 0, edges: 0 };
  const is_deleted = Boolean(row && (row.props["is_deleted"] === true || row.props["deleted_at"] != null));
  const deleted_at = row && row.props["deleted_at"] != null ? Number(row.props["deleted_at"]) : null;
  return {
    type: canonicalType,
    ref_id: row?.ref_id ?? null,
    domain: typeof row?.props["domain"] === "string" ? String(row.props["domain"]) : null,
    is_deleted,
    deleted_at,
    node_count: stats.live_nodes,
    deleted_node_count: stats.deleted_nodes,
    total_node_count: stats.live_nodes + stats.deleted_nodes,
    edge_count: stats.edges,
    child_schemas,
    protected: prot.protected,
    system: prot.system,
    protected_reason: prot.reason,
    can_soft_delete: !prot.protected && !is_deleted && child_schemas.length === 0,
    can_permanent_delete: !prot.protected && child_schemas.length === 0,
  };
}

/**
 * Soft-delete a node type: tombstones the `:Schema` node (`deleted_at` and
 * `is_deleted = true` on Neo4j; `deleted_at` on LadybugDB) and soft-deletes
 * all live instances. Refuses protected/system types and types with active
 * child schemas.
 */
export async function softDeleteNodeSchema(e: EngineLike, resolver: SchemaResolver, rawType: string): Promise<SoftDeleteSchemaResult> {
  const type = String(rawType ?? "").trim();
  if (!type) throw new GraphValidationError("UNKNOWN_TYPE", "?", "type is required");
  const earlyProt = schemaProtection(type);
  if (earlyProt.protected) throw new GraphValidationError("UNKNOWN_TYPE", type, earlyProt.reason!);

  const engine = asEngine(e);
  const src = engine.schemaSource;
  const now = nowMs();

  const result = await engine.tx(async (tx) => {
    const row = await src.schemaRow(type, { live: false }, tx);
    if (!row) throw new GraphValidationError("NOT_FOUND", type, `schema "${type}" does not exist`);
    const canonicalType = row.type;
    const prot = schemaProtection(canonicalType);
    if (prot.protected) throw new GraphValidationError("UNKNOWN_TYPE", canonicalType, prot.reason!);
    const children = await src.childSchemas(canonicalType, tx);
    if (children.length > 0) {
      throw new GraphValidationError(
        "WRONG_TYPE",
        canonicalType,
        `cannot soft-delete schema "${canonicalType}": active child schemas depend on it (${children.join(", ")})`,
      );
    }
    const already_deleted = row.props["is_deleted"] === true || row.props["deleted_at"] != null;
    const res = await src.softDeleteSchema(canonicalType, now, tx);
    return {
      type: canonicalType,
      ref_id: res.ref_id ?? row.ref_id ?? null,
      mode: "soft" as const,
      deleted_at: res.deleted_at,
      deleted_nodes: res.deleted_nodes,
      deleted_edges: res.deleted_edges,
      already_deleted,
    };
  });

  resolver.invalidate();
  return result;
}

/**
 * Permanently purge a node type: detach-deletes all instances (live and
 * soft-deleted), their vectors / search rows, and the `:Schema` node itself.
 * Requires `confirm_permanent: true` and refuses protected/system types and
 * types with active child schemas.
 */
export async function purgeNodeSchema(
  e: EngineLike,
  resolver: SchemaResolver,
  rawType: string,
  opts: PurgeSchemaOptions,
): Promise<PurgeSchemaResult> {
  const type = String(rawType ?? "").trim();
  if (!type) throw new GraphValidationError("UNKNOWN_TYPE", "?", "type is required");
  if (opts?.confirm_permanent !== true) {
    throw new GraphValidationError("MISSING_REQUIRED", type, "permanent purge requires confirm_permanent: true", "confirm_permanent");
  }
  const earlyProt = schemaProtection(type);
  if (earlyProt.protected) throw new GraphValidationError("UNKNOWN_TYPE", type, earlyProt.reason!);

  const engine = asEngine(e);
  const src = engine.schemaSource;

  const result = await engine.tx(async (tx) => {
    const row = await src.schemaRow(type, { live: false }, tx);
    if (!row) throw new GraphValidationError("NOT_FOUND", type, `schema "${type}" does not exist`);
    const canonicalType = row.type;
    const prot = schemaProtection(canonicalType);
    if (prot.protected) throw new GraphValidationError("UNKNOWN_TYPE", canonicalType, prot.reason!);
    const children = await src.childSchemas(canonicalType, tx);
    if (children.length > 0) {
      throw new GraphValidationError(
        "WRONG_TYPE",
        canonicalType,
        `cannot permanently delete schema "${canonicalType}": active child schemas depend on it (${children.join(", ")})`,
      );
    }
    const res = await src.purgeSchema(canonicalType, tx);
    return {
      type: canonicalType,
      ref_id: res.ref_id ?? row.ref_id ?? null,
      mode: "permanent" as const,
      deleted_nodes: res.deleted_nodes,
      deleted_edges: res.deleted_edges,
      purged_schema: true as const,
    };
  });

  resolver.invalidate();
  return result;
}
