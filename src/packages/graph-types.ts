/**
 * A package's GRAPH TYPES: `graph/<Type>.yaml`, one file per node type,
 * in `graph/create-schema`'s grammar, with the edges whose source it is.
 * The ontology a package's workflows and apps write, carried with them so a
 * fresh graph has it before the first run.
 *
 *   parent: Legal                  # default Thing
 *   domain: Legal
 *   type_description: A party to an agreement
 *   attributes: { name: string, role: "?string" }
 *   key_spec: name                 # default name
 *   index: [name, role]            # default the key
 *   untyped_search: false          # found only by a search that names it or its domain
 *   erase_on_delete: true          # a delete removes the node, never hides it
 *   find_by: [role]                # looked up by these: each kept in an index
 *   edges:
 *     - [PARTY_TO, Agreement]      # [EDGE, target type], `*` for any
 *
 * BUILD (`exportTypes`): a person or the builder NAMES types; each is read
 * off this graph's ontology as it is, with its parents up to a type every
 * strut has (Thing, the seed's) or a required package carries, and the
 * edges among them: the ontology's edge rules, and every edge the graph
 * HOLDS between two of them — so an edge written with no rule (under
 * jarvis's old allowlist, on an older Neo4j graph) travels as a rule. The same graph and the same
 * names give the same bytes. Edge rules carry no `temporal`, `cardinality`
 * or aliases yet. An edge between a named type and a type the package does
 * not carry is a warning: the package's runs may need it. A setting that
 * names an attribute the type neither declares nor inherits (jarvis's
 * ontology has a few) is left out of the file, its default in its place,
 * and is a warning: the install would refuse it.
 *
 * INSTALL (`checkPackageTypes`, then `registerPackageTypes`): every type is
 * checked before the install's first write — the grammar, a type strut
 * keeps, a parent and edge ends that exist, and the graph as it is (the
 * checks an app's `data.graph` gets: `checkAgainstGraph`). Registered first,
 * parents before children, add-only, and never removed: not by an
 * uninstall, not by a take-back. A type is the graph's, not the package's.
 * One loosening: an UPDATE that drops a required attribute from a type its
 * installed release declared too makes that attribute optional (`loosen`),
 * so a package that renames a field is not refused its own update; its old
 * nodes keep the value.
 *
 * A REPO's COMMIT (`widenTypeFiles`, src/packages/repos.ts): each type file
 * the package holds gains what this graph's type has that it lacks, so a
 * type widened on one strut reaches every strut that installs the commit.
 */
import { z } from "zod";
import { checkAgainstGraph, registerTypes, reservedAppType } from "../apps/graph-types.js";
import type { GraphBackend } from "../graph/backend.js";
import { mapLimit } from "../graph/claims.js";
import type { NodeSchemaInput } from "../graph/schema-crud.js";
import { SEED_TYPES } from "../graph/seed-types.js";
import { PACKAGE_STAMPS, THING_TYPE, isStrutType, typeValue } from "../graph/strut-schemas.js";
import { titleFields } from "../graph/title.js";
import { dumpYaml, loadYaml } from "../yaml.js";
import type { VersionSource } from "../workspace.js";
import { GRAPH_TYPE_NAME, type PackageItem } from "./format.js";

const EDGE_NAME = /^[A-Z][A-Z0-9_]*$/;
const ATTRIBUTE_TYPE = /^\??(string|boolean|int|float|complex|datetime|list)$/;
const NODE_ROLES = ["entity", "concept", "claim", "source", "record"];

const typeFileSchema = z
  .object({
    parent: z.string().regex(GRAPH_TYPE_NAME).optional(),
    domain: z.string().min(1).optional(),
    type_description: z.string().optional(),
    attributes: z.record(z.string(), z.string().regex(ATTRIBUTE_TYPE, "an attribute type is string | boolean | int | float | complex | datetime | list, ?-prefixed when optional")).default({}),
    key_spec: z.string().min(1).optional(),
    index: z.array(z.string().min(1)).optional(),
    title_key: z.string().min(1).optional(),
    description_key: z.string().min(1).optional(),
    role: z.enum(NODE_ROLES as [string, ...string[]]).optional(),
    identifiers: z.array(z.string().min(1)).optional(),
    embed: z.boolean().optional(),
    untyped_search: z.boolean().optional(),
    erase_on_delete: z.boolean().optional(),
    find_by: z.array(z.string().min(1)).optional(),
    edges: z
      .array(z.tuple([z.string().regex(EDGE_NAME, "an edge type is UPPER_SNAKE"), z.string().regex(/^(\*|[A-Za-z][A-Za-z0-9_]*)$/, "an edge's target is a type, or * for any")]))
      .default([]),
  })
  .strict();

/** One `graph/<Type>.yaml`, read. */
export interface PackageType {
  type: string;
  file: string;
  input: NodeSchemaInput;
  /** `[EDGE, target]`, the type the source. */
  edges: Array<[string, string]>;
}

/** Read one type file. Throws naming the file and what is wrong. */
export function parseTypeFile(type: string, file: string, text: string): PackageType {
  let raw: unknown;
  try {
    raw = loadYaml(text);
  } catch (err) {
    throw new Error(`${file}: not valid YAML — ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = typeFileSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${file}${i.path.length ? `: ${i.path.join(".")}` : ""}: ${i.message}`).join("; "));
  }
  const { edges, ...rest } = parsed.data;
  const input: NodeSchemaInput = { type, ...rest, attributes: rest.attributes };
  return { type, file, input, edges: edges.map(([e, t]) => [e, t]) };
}

/** The file for a type: its fields in a fixed order, attributes and edges sorted. */
export function typeFileText(t: Omit<PackageType, "file">): string {
  const i = t.input;
  const doc: Record<string, unknown> = {};
  if (i.parent && i.parent !== THING_TYPE) doc["parent"] = i.parent;
  if (i.domain) doc["domain"] = i.domain;
  if (i.type_description) doc["type_description"] = i.type_description;
  doc["attributes"] = Object.fromEntries(Object.entries(i.attributes).sort(([a], [b]) => a.localeCompare(b)));
  if (i.key_spec) doc["key_spec"] = i.key_spec;
  if (i.index?.length) doc["index"] = i.index;
  if (i.title_key) doc["title_key"] = i.title_key;
  if (i.description_key) doc["description_key"] = i.description_key;
  if (i.role) doc["role"] = i.role;
  if (i.identifiers?.length) doc["identifiers"] = i.identifiers;
  if (i.embed !== undefined) doc["embed"] = i.embed;
  if (i.untyped_search !== undefined) doc["untyped_search"] = i.untyped_search;
  if (i.erase_on_delete !== undefined) doc["erase_on_delete"] = i.erase_on_delete;
  if (i.find_by?.length) doc["find_by"] = i.find_by;
  if (t.edges.length) doc["edges"] = [...t.edges].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return dumpYaml(doc);
}

/** A Schema's own settings: never an attribute, whatever their value. */
const SETTINGS = new Set(["type", "parent", "domain", "type_description", "title_key", "description_key", "key_spec", "node_key", "key", "index", "vector_index", "attributes", "inherited_attributes", "ref_id"]);

/** Every strut has these: the root, strut's own, and the seed's. */
const SEED_NAMES = new Set(SEED_TYPES.map((s) => s.type));
const everywhere = (type: string) => type === THING_TYPE || isStrutType(type) || SEED_NAMES.has(type);

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const strList = (v: unknown): string[] | undefined => {
  const list = Array.isArray(v) ? v : typeof v === "string" && v ? [v] : [];
  const out = list.filter((x): x is string => typeof x === "string" && !!x);
  return out.length ? out : undefined;
};

/**
 * BUILD: the named types as `graph/<Type>.yaml` files (file → text), with
 * their parents and the edges among them. `required` holds the types the
 * required packages carry: a parent or an edge end there stops the walk.
 * Refusals go to `problems`, the rest to `warnings`.
 */
export async function exportTypes(
  graph: GraphBackend | undefined,
  names: string[],
  required: ReadonlySet<string>,
  problems: string[],
  warnings: Set<string>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!graph) {
    problems.push("there are no graph types to package: this server has no graph");
    return out;
  }
  const { schemas, edges: ruled } = await graph.reader.listSchemas();
  const byLower = new Map(schemas.map((s) => [s.type.toLowerCase(), s]));
  const stops = (type: string) => everywhere(type) || required.has(type);

  // The named types, then each one's parents up to a type every strut has.
  const carried = new Map<string, (typeof schemas)[number]>();
  for (const name of names) {
    const env = byLower.get(name.toLowerCase());
    if (!env) {
      problems.push(`no graph type ${name} in this graph's ontology`);
      continue;
    }
    if (required.has(env.type)) {
      problems.push(`the graph type ${env.type} is carried by a package this one requires`);
      continue;
    }
    const reserved = reservedAppType(env.type);
    if (reserved) {
      problems.push(`the graph type ${env.type} ${reserved}: every strut has it, so no package carries it`);
      continue;
    }
    let at: (typeof schemas)[number] | undefined = env;
    while (at && !carried.has(at.type)) {
      carried.set(at.type, at);
      const parent = str(at["parent"]);
      if (!parent || stops(parent)) break;
      const next = byLower.get(parent.toLowerCase());
      if (!next) problems.push(`the graph type ${at.type} hangs under ${parent}, which this graph's ontology does not hold`);
      else if (reservedAppType(next.type)) problems.push(`the graph type ${at.type} hangs under ${next.type}, which no package carries`);
      at = next;
    }
  }
  if (!carried.size) return out;

  // The edges: the ontology's rules among them, and what the graph holds.
  const ends = new Set([...carried.keys(), ...required, ...SEED_NAMES]);
  const edges = new Map<string, Set<string>>(); // source → "EDGE target"
  const add = (s: string, e: string, t: string) => {
    if (!carried.has(s) || (t !== "*" && !ends.has(t))) return;
    edges.set(s, (edges.get(s) ?? new Set()).add(`${e} ${t}`));
  };
  for (const r of ruled) if (r.edge_type !== "CHILD_OF") add(r.source_type, r.edge_type, r.target_type);
  const d = graph.dialect;
  const types = [...carried.keys()];
  const held = await graph.query(
    `MATCH (a)-[r]->(b) WHERE ${d.isType("a", types)} AND ${d.isType("b", [...ends])} AND ${d.live("a")} AND ${d.live("b")} AND ${d.edgeLive("r")}
     RETURN DISTINCT ${d.typeOf("a")} AS s, ${d.edgeType("r")} AS e, ${d.typeOf("b")} AS t`,
  );
  for (const row of held) {
    const s = typeValue(row["s"]);
    const t = typeValue(row["t"]);
    if (s && t && typeof row["e"] === "string") add(s, row["e"], t);
  }

  // What the package leaves out: an edge between a carried type and one it does not carry.
  for (const [dir, cypher] of [
    ["out", `MATCH (a)-[r]->(b) WHERE ${d.isType("a", types)} AND NOT ${d.isType("b", [...ends])}`],
    ["in", `MATCH (b)-[r]->(a) WHERE ${d.isType("a", types)} AND NOT ${d.isType("b", [...ends])}`],
  ] as const) {
    const rows = await graph.query(`${cypher} AND ${d.live("a")} AND ${d.live("b")} AND ${d.edgeLive("r")} RETURN DISTINCT ${d.typeOf("a")} AS a, ${d.edgeType("r")} AS e, ${d.typeOf("b")} AS b`);
    for (const row of rows) {
      const a = typeValue(row["a"]);
      const b = typeValue(row["b"]);
      if (!a || !b || isStrutType(b)) continue;
      const edge = dir === "out" ? `${a} -[${String(row["e"])}]-> ${b}` : `${b} -[${String(row["e"])}]-> ${a}`;
      warnings.add(`the graph holds ${edge}, and ${b} is not in the package: name it among the types, or the package's runs cannot write that edge on a graph without it`);
    }
  }

  // Each type as its file.
  for (const [type, env] of [...carried].sort(([a], [b]) => a.localeCompare(b))) {
    const one = await typeFile(graph, type, env, edges.get(type), warnings);
    if ("problem" in one) problems.push(one.problem);
    else out.set(one.file, one.text);
  }
  return out;
}

/**
 * A SNAPSHOT's types (plans/concept-history.md §2): every type in the
 * ontology but Thing and strut's own, each with its rules — the ontology's
 * edge rules whose source it is, to any target. Never the edges the graph
 * holds (those are facts, and reading them is a scan of every edge): what
 * a build's `exportTypes` adds from them, and what it warns about, is a
 * build's. A type that will not write is a warning, left out.
 */
export async function allTypeFiles(graph: GraphBackend, warnings: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const { schemas, edges: ruled } = await graph.reader.listSchemas();
  const carried = schemas.filter((s) => s.type !== THING_TYPE && s.type !== "*" && !isStrutType(s.type)).sort((a, b) => a.type.localeCompare(b.type));
  const names = new Set(carried.map((s) => s.type));
  const edges = new Map<string, Set<string>>();
  for (const r of ruled) {
    if (r.edge_type === "CHILD_OF" || !names.has(r.source_type)) continue;
    edges.set(r.source_type, (edges.get(r.source_type) ?? new Set()).add(`${r.edge_type} ${r.target_type}`));
  }
  const left = new Set<string>();
  // Each type's schema is three reads the resolver then keeps: several at a time, not one by one.
  await mapLimit(carried, 8, (s) => graph.schemas.schema(s.type));
  for (const env of carried) {
    const one = await typeFile(graph, env.type, env, edges.get(env.type), left);
    if ("problem" in one) left.add(one.problem);
    else out.set(one.file, one.text);
  }
  warnings.push(...left);
  return out;
}

/**
 * A REPO's commit: the type files a package holds (`files`, as the working
 * copy has them), each with what this graph's type has that the file lacks
 * — an attribute of its own, and an edge rule from it to a type the package
 * carries (`carried`: its own and its required packages'), one every strut
 * has, or any (`*`). Add-only, as the install that reads the file is
 * (`registerPackageTypes`): a setting changed here, or an attribute this
 * graph lacks, stays as the file has it. Returns the files that change,
 * path → text.
 */
export async function widenTypeFiles(
  graph: GraphBackend,
  files: Array<{ type: string; path: string; text: string }>,
  carried: ReadonlySet<string>,
  warnings: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!files.length) return out;
  const { checkAttribute } = await import("../graph/schema-crud.js");
  const { schemas, edges: ruled } = await graph.reader.listSchemas();
  const byLower = new Map(schemas.map((s) => [s.type.toLowerCase(), s]));
  const ends = new Set([...carried].map((t) => t.toLowerCase()));
  for (const f of files) {
    const env = byLower.get(f.type.toLowerCase());
    if (!env) continue;
    const t = parseTypeFile(f.type, f.path, f.text);
    const attributes: Record<string, string> = {};
    for (const [k, v] of Object.entries(env.attributes)) {
      if (k in t.input.attributes || typeof v !== "string" || !ATTRIBUTE_TYPE.test(v)) continue;
      try {
        checkAttribute(f.type, k, v);
        attributes[k] = v;
      } catch {
        warnings.push(`${f.path}: ${f.type}.${k} is left out — the writer keeps that name for itself`);
      }
    }
    const has = new Set(t.edges.map(([e, to]) => `${e} ${to.toLowerCase()}`));
    const edges: Array<[string, string]> = [];
    for (const r of ruled) {
      if (r.source_type !== env.type || r.edge_type === "CHILD_OF" || has.has(`${r.edge_type} ${r.target_type.toLowerCase()}`)) continue;
      has.add(`${r.edge_type} ${r.target_type.toLowerCase()}`);
      if (r.target_type === "*" || ends.has(r.target_type.toLowerCase()) || everywhere(r.target_type)) edges.push([r.edge_type, r.target_type]);
      else warnings.push(`${f.path}: the edge ${env.type} -[${r.edge_type}]-> ${r.target_type} is left out — ${r.target_type} is not in the package`);
    }
    if (Object.keys(attributes).length || edges.length) out.set(f.path, widenedText(f.text, t, attributes, edges));
  }
  return out;
}

/** A type file with attributes and edges added: a line each at the end of
 *  its block where the file writes the block a line an entry, so a commit
 *  shows just them; else the whole file as a build writes it. */
function widenedText(text: string, t: PackageType, attributes: Record<string, string>, edges: Array<[string, string]>): string {
  const built = typeFileText({ type: t.type, input: { ...t.input, attributes: { ...t.input.attributes, ...attributes } }, edges: [...t.edges, ...edges] });
  const lines = text.replace(/\n+$/, "").split("\n");
  const add = (key: string, more: string[]): boolean => {
    if (!more.length) return true;
    const at = lines.indexOf(`${key}:`);
    if (at < 0) {
      if (lines.some((l) => l.startsWith(`${key}:`))) return false; // a flow block: `attributes: { … }`
      lines.push(`${key}:`, ...more.map((m) => `  ${m}`));
      return true;
    }
    let end = at + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]!)) end++;
    const indent = end > at + 1 ? lines[at + 1]!.match(/^\s+/)![0] : "  ";
    lines.splice(end, 0, ...more.map((m) => `${indent}${m}`));
    return true;
  };
  // `'?string'` where the file quotes them (as a build writes it), else bare.
  const quoted = /:\s*'\?/.test(text);
  if (!add("attributes", Object.entries(attributes).map(([k, v]) => `${k}: ${quoted && v.startsWith("?") ? `'${v}'` : v}`)) || !add("edges", edges.map(([e, to]) => `- [${e}, ${to === "*" ? '"*"' : to}]`))) return built;
  const kept = `${lines.join("\n")}\n`;
  // The file's own form only when it reads back as the widened type.
  try {
    return typeFileText(parseTypeFile(t.type, t.file, kept)) === built ? kept : built;
  } catch {
    return built;
  }
}

/** One type as its `graph/<Type>.yaml`: the Schema as the ontology holds it
 *  (`env`) and the resolver merges it, with `edges` ("EDGE target") as its
 *  rules — or why it cannot be written. */
async function typeFile(
  graph: GraphBackend,
  type: string,
  env: Awaited<ReturnType<GraphBackend["reader"]["listSchemas"]>>["schemas"][number],
  edges: Set<string> | undefined,
  warnings: Set<string>,
): Promise<{ file: string; text: string } | { problem: string }> {
  const { checkAttribute, planNodeSchema } = await import("../graph/schema-crud.js");
  const file = `graph/${type}.yaml`;
  const live = await graph.schemas.schema(type);
  const attributes: Record<string, string> = {};
  // An attribute named as a Schema setting (`description`, a jarvis type's
  // `role`) is read as that setting; its value, an attribute type, says it
  // is the type's attribute. One its parent holds the same is inherited.
  const fromParent = (await graph.schemas.schema(str(env["parent"]) ?? THING_TYPE))?.attributes ?? {};
  const settings = Object.entries(env).filter(([k, v]) => !SETTINGS.has(k) && typeof v === "string" && ATTRIBUTE_TYPE.test(v) && !(k in fromParent));
  for (const [k, v] of [...Object.entries(env.attributes), ...settings]) {
    if (typeof v !== "string" || !ATTRIBUTE_TYPE.test(v)) continue; // a stamp jarvis keeps on the Schema, not an attribute
    try {
      checkAttribute(type, k, v);
      attributes[k] = v;
    } catch {
      warnings.add(`${file}: ${type}.${k} is left out — the writer keeps that name for itself`);
    }
  }
  // What a setting may name: the attributes this file carries and what the
  // type inherits, as the install will check it (`name` always). A jarvis
  // graph's ontology names fields it never declares — ComputedFigure's
  // index lists `matter_slug`, Hint's index and title read `ref_id` — so a
  // setting that names one is left out, its default in its place, and said.
  const declared = new Set(["name", ...Object.keys(fromParent), ...Object.keys(attributes)]);
  const left: string[] = [];
  // A key spec's first token is the type prefix, which the writer replaces
  // with the node's own type (`composeNodeKey`) whoever declared it: a type
  // with no key of its own inherits its parent's (jarvis's `Content` and
  // `Legal` hold Thing's `thing-name`), so only the tokens after it are
  // attributes. `ref_id` is no key at all.
  let key = !live ? undefined : live.key_spec === "ref_id" ? "ref_id" : live.key_spec.split("-").slice(1).join("-") || undefined;
  const keyMissing = key && key !== "ref_id" ? key.split("-").filter((t) => !declared.has(t)) : [];
  if (keyMissing.length) {
    left.push(`key_spec names ${keyMissing.join(", ")} (keyed by name instead)`);
    key = undefined;
  }
  const liveIndex = live?.index.filter((f) => f !== "node_key") ?? [];
  const index = liveIndex.filter((f) => declared.has(f));
  const indexMissing = liveIndex.filter((f) => !declared.has(f));
  if (indexMissing.length) left.push(`index names ${indexMissing.join(", ")}${index.length ? "" : " (no index left: the key's fields instead)"}`);
  // A type that declares its own `title` is titled by it on every strut
  // (planNodeSchema): another title_key does not travel, and jarvis's
  // Person — `title` its job title, titled by name — is titled by its job
  // title on the installing strut.
  const ownTitle = "title" in attributes;
  let titleKey = live?.title_key && live.title_key !== "name" ? live.title_key : undefined;
  const titleMissing = titleKey ? titleFields(titleKey).filter((f) => !declared.has(f)) : [];
  if (titleMissing.length) {
    left.push(`title_key names ${titleMissing.join(", ")} (${ownTitle ? "title" : "name"} instead)`);
    titleKey = undefined;
  } else if (ownTitle && (live?.title_key ?? "name") !== "title") {
    warnings.add(`${file}: ${type} declares its own title attribute and this graph titles it by ${live?.title_key ?? "name"}; a strut titles a type by the title it declares, so a ${type} installed there is titled by its title attribute`);
    titleKey = undefined;
  }
  let descriptionKey = live?.description_key && live.description_key !== "description" ? live.description_key : undefined;
  if (descriptionKey && !declared.has(descriptionKey)) {
    left.push(`description_key names ${descriptionKey} (description instead)`);
    descriptionKey = undefined;
  }
  const typeOf = (a: string) => attributes[a] ?? fromParent[a] ?? (a === "name" ? "string" : undefined);
  const ids = strList(env["identifiers"]) ?? [];
  const identifiers = ids.filter((id) => typeOf(id) && !/^\??(list|complex)$/.test(typeOf(id)!));
  if (identifiers.length < ids.length) left.push(`identifiers name ${ids.filter((id) => !identifiers.includes(id)).join(", ")} (not one-value attributes of the type's)`);
  const lookups = strList(env["find_by"]) ?? [];
  const findBy = lookups.filter((f) => typeOf(f) && !/^\??(list|complex)$/.test(typeOf(f)!));
  if (findBy.length < lookups.length) left.push(`find_by names ${lookups.filter((f) => !findBy.includes(f)).join(", ")} (not one-value attributes of the type's)`);
  if (left.length) warnings.add(`${file}: left out of the file, as this graph's ontology names attributes ${type} neither declares nor inherits — ${left.join("; ")}`);
  const role = str(env["role"]) && NODE_ROLES.includes(str(env["role"])!) ? str(env["role"]) : undefined;
  const embed = env["embed"];
  const untypedSearch = env["untyped_search"];
  const eraseOnDelete = env["erase_on_delete"];
  const input: NodeSchemaInput = {
    type,
    ...(str(env["parent"]) ? { parent: str(env["parent"])! } : {}),
    ...(str(env["domain"]) ? { domain: str(env["domain"])! } : {}),
    ...(str(env["type_description"]) ? { type_description: str(env["type_description"])! } : {}),
    attributes,
    ...(key && key !== "name" ? { key_spec: key } : {}),
    ...(index.length && index.join("-") !== (key ?? "name") ? { index } : {}),
    ...(titleKey ? { title_key: titleKey } : {}),
    ...(descriptionKey ? { description_key: descriptionKey } : {}),
    ...(role && NODE_ROLES.includes(role) ? { role } : {}),
    ...(identifiers.length ? { identifiers } : {}),
    ...(typeof embed === "boolean" ? { embed } : {}),
    ...(typeof untypedSearch === "boolean" ? { untyped_search: untypedSearch } : {}),
    ...(typeof eraseOnDelete === "boolean" ? { erase_on_delete: eraseOnDelete } : {}),
    ...(findBy.length ? { find_by: findBy } : {}),
  };
  try {
    planNodeSchema(input, undefined, fromParent);
  } catch (e) {
    if (!(e instanceof Error) || e.name !== "GraphValidationError") throw e;
    return { problem: `${file}: ${e.message}` };
  }
  const typeEdges = [...(edges ?? [])].map((x) => x.split(" ") as [string, string]);
  return { file, text: typeFileText({ type, input, edges: typeEdges }) };
}

/** A set's types, read and ordered for the install: parents before children. */
export interface CheckedTypes {
  types: PackageType[];
  /** By package: the types it ships, for the report. */
  byPackage: Map<string, string[]>;
  /** The required attributes a package's update drops from a type its
   *  installed release declared too (type → attribute → `?<type>`): made
   *  optional when the types are registered, so a field a package renames
   *  does not refuse its own update. */
  loosen?: Map<string, Record<string, string>>;
}

/**
 * INSTALL, before the first write: every type file of every package in the
 * set, read and checked against each other and against the graph. Refusals
 * go to `problems`; nothing is written.
 */
export async function checkPackageTypes(
  graph: GraphBackend | undefined,
  members: Array<{ pkg: string; dir: string; items: PackageItem[]; read(path: string): Promise<string>; own?: readonly string[] }>,
  problems: string[],
  warnings: string[],
): Promise<CheckedTypes> {
  const out: CheckedTypes = { types: [], byPackage: new Map() };
  // The types each package's installed release declared: its own to change.
  const own = new Map<string, Set<string>>(members.map((m) => [m.pkg, new Set(m.own ?? [])]));
  const all = new Map<string, { t: PackageType; text: string; pkg: string }>();
  for (const m of members) {
    const items = m.items.filter((i) => i.kind === "type");
    if (!items.length) continue;
    out.byPackage.set(m.pkg, items.map((i) => i.name));
    for (const item of items) {
      const text = await m.read(item.path);
      let t: PackageType;
      try {
        t = parseTypeFile(item.name, `${m.pkg}: ${item.path}`, text);
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e));
        continue;
      }
      const other = all.get(item.name);
      if (other && other.text !== text) problems.push(`the graph type ${item.name} is in both ${other.pkg} and ${m.pkg}, declared differently`);
      if (!other) all.set(item.name, { t, text, pkg: m.pkg });
      const reserved = reservedAppType(item.name);
      if (reserved) problems.push(`${t.file}: ${item.name} ${reserved}: a package declares types of its own`);
    }
  }
  if (!all.size) return out;
  if (!graph) {
    problems.push(`the graph types (${[...all.keys()].join(", ")}) need a graph, and this strut server keeps its workflows on the filesystem`);
    return out;
  }

  // Parents before children; a parent outside the set must be in the graph.
  const ordered: PackageType[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = async (type: string, from: string): Promise<void> => {
    const at = all.get(type)!;
    if (state.get(type) === "done") return;
    if (state.get(type) === "visiting") {
      problems.push(`${at.t.file}: its parents make a cycle through ${from}`);
      return;
    }
    state.set(type, "visiting");
    const parent = at.t.input.parent ?? THING_TYPE;
    if (all.has(parent)) await visit(parent, type);
    else if (!(await graph.schemas.resolveType(parent))) problems.push(`${at.t.file}: its parent ${parent} is neither in the packages nor in this graph`);
    state.set(type, "done");
    ordered.push(at.t);
  };
  for (const type of [...all.keys()].sort()) await visit(type, type);

  // Each type's grammar, with what it inherits; then the edges' ends.
  const { planNodeSchema } = await import("../graph/schema-crud.js");
  const inheritedOf = new Map<string, Record<string, string>>();
  const inherited = async (t: PackageType): Promise<Record<string, string>> => {
    const parent = t.input.parent ?? THING_TYPE;
    const up = all.get(parent);
    const attrs = up ? { ...(await inherited(up.t)), ...up.t.input.attributes } : { ...((await graph.schemas.schema(parent).catch(() => null))?.attributes ?? {}) };
    inheritedOf.set(t.type, attrs);
    return attrs;
  };
  for (const t of ordered) {
    try {
      planNodeSchema(t.input, graph.kind, await inherited(t));
    } catch (e) {
      if (!(e instanceof Error) || e.name !== "GraphValidationError") throw e;
      problems.push(`${t.file}: ${e.message}`);
    }
    for (const [edge, target] of t.edges) {
      if (target !== "*" && !all.has(target) && !(await graph.schemas.resolveType(target))) {
        problems.push(`${t.file}: the edge ${edge} goes to ${target}, which is neither in the packages nor in this graph`);
      }
    }
  }
  if (problems.length) return out;

  // The graph as it is: a type it holds keeps its key and attribute types.
  const errors: string[] = [];
  const file = new Map(ordered.map((t) => [t.type, t.file]));
  const at = (type: string, attr?: string) => `${file.get(type) ?? type}${attr ? `: ${attr === "key" ? "key_spec" : attr === "search" ? "index" : attr}` : ""}`;
  const loosen = new Map<string, Record<string, string>>();
  await checkAgainstGraph(
    ordered.map((t) => t.input),
    graph,
    { at, noun: "package", inherited: (type) => inheritedOf.get(type) ?? {}, own: (type) => !!own.get(all.get(type)!.pkg)?.has(type), loosen },
    errors,
    warnings,
  );
  problems.push(...errors);
  out.types = ordered;
  if (loosen.size) out.loosen = loosen;
  return out;
}

/**
 * INSTALL, after the types are checked: the domains each package keeps to
 * itself (`private.domains`, ./format.ts; src/graph/scope.ts
 * `PrivateDomains`). A private domain is one package's, holds a type of that
 * package, and holds no type that is not its own: neither another package's
 * in the set nor one this graph has already — unless the package's installed
 * release kept it private already (`kept`), when a type there is one the
 * package dropped or renamed. `here`: the packages on the box the set does
 * not replace. Refusals go to `problems`.
 */
export async function checkPrivateDomains(
  graph: GraphBackend | undefined,
  members: ReadonlyArray<{ pkg: string; domains: readonly string[]; kept?: readonly string[] }>,
  checked: CheckedTypes,
  here: ReadonlyArray<{ package: string; privateDomains?: readonly string[] }>,
  problems: string[],
): Promise<void> {
  const at = "strut.yaml: private.domains";
  const keeper = new Map<string, string>();
  for (const p of here) for (const d of p.privateDomains ?? []) keeper.set(d, p.package);
  for (const m of members) {
    for (const d of m.domains) {
      const other = keeper.get(d);
      if (other && other !== m.pkg) problems.push(`${m.pkg}: ${at}: the domain ${d} is ${other}'s already: a private domain is one package's`);
      else keeper.set(d, m.pkg);
    }
  }
  if (!keeper.size) return;
  const ownerOf = new Map<string, string>();
  for (const [pkg, names] of checked.byPackage) for (const n of names) ownerOf.set(n, pkg);
  const domainOf = (t: PackageType) => String(t.input.domain ?? "entity").trim().toLowerCase();
  // A type coming in a domain that is another package's own.
  for (const t of checked.types) {
    const k = keeper.get(domainOf(t));
    if (k && k !== ownerOf.get(t.type)) problems.push(`${t.file}: the domain ${domainOf(t)} is ${k}'s own (its private.domains): only its types are in it`);
  }
  for (const m of members) {
    const mine = new Set(checked.byPackage.get(m.pkg) ?? []);
    for (const d of m.domains) {
      if (keeper.get(d) !== m.pkg) continue;
      if (!checked.types.some((t) => mine.has(t.type) && domainOf(t) === d)) {
        problems.push(`${m.pkg}: ${at}: no graph type of the package is in the domain ${d} — a private domain is the \`domain:\` of its own types (graph/<Type>.yaml)`);
      }
      // The graph as it is: nothing there already that is not the package's.
      // A domain its installed release kept private already is the
      // package's: a type in it is one the package made, still or before.
      if (m.kept?.includes(d)) continue;
      for (const s of graph ? (await graph.reader.listSchemas({ domains: [d] })).schemas : []) {
        if (!mine.has(s.type)) problems.push(`${m.pkg}: ${at}: this graph's ${s.type} is in the domain ${d} already and is not a type of the package: a private domain holds only its package's types`);
      }
    }
  }
}

/** INSTALL: register the checked types, parents first, then their edges.
 *  Each type's status for the report: `installed` new here, `updated`
 *  extended with attributes, `present` as it was. */
export async function registerPackageTypes(graph: GraphBackend, checked: CheckedTypes): Promise<Map<string, "installed" | "updated" | "present">> {
  const status = new Map<string, "installed" | "updated" | "present">();
  if (!checked.types.length) return status;
  const edges = checked.types.flatMap((t) => t.edges.map(([e, target]) => [t.type, e, target] as const));
  const r = await registerTypes(graph, checked.types.map((t) => t.input), edges);
  // What an update dropped from its own types stops being required.
  for (const [type, attributes] of checked.loosen ?? []) await graph.tx((tx) => graph.schemaSource.extendSchema(type, attributes, tx));
  if (checked.loosen?.size) graph.schemas.invalidate();
  checked.types.forEach((t, i) => {
    const one = r.types[i]!;
    status.set(t.type, one.created ? "installed" : one.added.length || checked.loosen?.has(t.type) ? "updated" : "present");
  });
  return status;
}

/* Where an install records the packages that declare a type: a list on the
 * type's Schema (`PACKAGE_STAMPS`), one stamp per package, each the JSON of
 * a `TypeStamp`. The installed list reads them, so a package of graph types
 * alone is listed as installed (installed.ts), as its items' version
 * records list any other. The ontology a reader lists leaves them out. */

/** What a stamp says of the release that declares the type: what an item's
 *  version record says of it (`upstream` and its door). */
export interface TypeStamp {
  package: string;
  version: string;
  digest: string;
  source: { ref: string; url?: string };
  commit?: string;
  door: Extract<VersionSource, "install" | "distro" | "repo">;
  /** When the release went in. */
  at: string;
}

const readStamp = (raw: unknown): TypeStamp | undefined => {
  try {
    const v = JSON.parse(String(raw)) as Partial<TypeStamp>;
    return typeof v.package === "string" && typeof v.version === "string" && typeof v.digest === "string" && typeof v.at === "string" && typeof v.source?.ref === "string" && typeof v.door === "string"
      ? (v as TypeStamp)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Every live type that carries a stamp, with its stamps. */
export async function packageTypeStamps(graph: GraphBackend | undefined): Promise<Array<{ type: string; stamps: TypeStamp[] }>> {
  if (!graph) return [];
  const rows = await graph.query(
    `MATCH ${graph.dialect.node("s", "Schema")} WHERE s.${PACKAGE_STAMPS} IS NOT NULL AND s.deleted_at IS NULL RETURN s.type AS type, s.${PACKAGE_STAMPS} AS stamps`,
  );
  const out: Array<{ type: string; stamps: TypeStamp[] }> = [];
  for (const r of rows) {
    const stamps = (Array.isArray(r["stamps"]) ? r["stamps"] : []).map(readStamp).filter((x): x is TypeStamp => !!x);
    if (stamps.length) out.push({ type: String(r["type"]), stamps });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type));
}

/** INSTALL: stamp each release's types with it, after `registerPackageTypes`.
 *  A type its package's earlier release declared and this one does not
 *  loses that package's stamp (the type stays: types are never removed).
 *  No `stamp` takes every stamp of the package away (an uninstall), as does
 *  a release that declares no types. */
export async function stampPackageTypes(graph: GraphBackend, releases: ReadonlyArray<{ package: string; stamp?: TypeStamp; types: readonly string[] }>): Promise<void> {
  if (!releases.length) return;
  const text = (s: TypeStamp) => JSON.stringify(s);
  const held = new Map((await packageTypeStamps(graph)).map((t) => [t.type, t.stamps]));
  const next = new Map<string, TypeStamp[]>();
  const current = (type: string) => next.get(type) ?? held.get(type) ?? [];
  for (const r of releases) {
    const wanted = new Set(r.stamp ? r.types : []);
    for (const [type] of held) if (!wanted.has(type) && current(type).some((s) => s.package === r.package)) next.set(type, current(type).filter((s) => s.package !== r.package));
    for (const type of wanted) next.set(type, [...current(type).filter((s) => s.package !== r.package), r.stamp!].sort((a, b) => a.package.localeCompare(b.package)));
  }
  const changed = [...next].filter(([type, stamps]) => JSON.stringify(stamps.map(text)) !== JSON.stringify((held.get(type) ?? []).map(text)));
  if (!changed.length) return;
  await graph.tx(async (tx) => {
    for (const [type, stamps] of changed) await graph.schemaSource.extendSchema(type, { [PACKAGE_STAMPS]: stamps.map(text) }, tx);
  });
}
