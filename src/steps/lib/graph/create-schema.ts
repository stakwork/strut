import { z } from "zod";
import { defineStep, type CardField, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphFor, privateTo, ScopeRefused } from "../../../graph/scope.js";
import { graphCtx, errText } from "./_shared.js";

const EXAMPLE = `- id: evidence_type
  type: graph/create-schema
  config:
    type: Evidence
    attributes:
      description: string
      content: "?string"
      evidence_status: "?string"
    key_spec: description
    title_key: description
    description_key: content`;

export default defineStep({
  type: "graph/create-schema",
  description:
    "Register a NODE TYPE in the knowledge graph's ontology (a Schema node — on Neo4j and on a LadybugDB file alike), or add attributes to an existing one. " +
    "graph/create-node and graph/create-triplet refuse a node whose type has no schema, or whose properties the schema " +
    "does not declare — call this first when the type (or attribute) you need is missing from graph_get_ontology. " +
    "`attributes` maps attribute name → type: string | boolean | int | float | complex | datetime | list, with a `?` prefix " +
    "for OPTIONAL (e.g. '?float'); no prefix = REQUIRED on every node. `name` (string) every type has, always " +
    "available. `key_spec` is the identity: `-`-joined attribute names (default 'name') — two nodes with the same key_spec " +
    "values in a namespace are the same node (`node_key` is accepted as its old name). `index` (default: the key_spec attributes) lists the searchable attributes. " +
    "`title_key` names the attribute a node's title comes from, or a template like '{first} {last}' (default 'name'). " +
    "If the type ALREADY EXISTS this is add-only: attributes it lacks are added, nothing existing changes, and " +
    "parent/key_spec/index are left alone (status 'Warning' with `added_attributes`) — except the rules role, identifiers, embed, untyped_search, erase_on_delete, find_by and key, which are set when given. Strut's own types (StrutRun, " +
    "StrutWorkflow, …) are a closed registry and cannot be created or extended. A type name or alias names ONE type: a name " +
    "that is already another type's name or alias is refused. On a LadybugDB file every attribute is a real column, so an " +
    "attribute name another type already holds with a different type (say `score` as int vs float) is refused. Edge types between node types are NOT " +
    "schemas — create them with graph/create-triplet's create_schema_if_missing.\n\n" +
    EXAMPLE,
  input: z.object({
    type: z.string().describe("The node type label to register, e.g. 'Evidence'. Letters/digits/underscore, starts with a letter."),
    parent: z.string().optional().describe("Parent type in the ontology (must exist), whose attributes it inherits. Leave out for a top-level type."),
    attributes: z
      .record(z.string(), z.string())
      .describe("Attribute name → type string ('string', '?float', 'list', …). '?' prefix = optional. May be {} to only rely on inherited attributes."),
    key_spec: z
      .string()
      .optional()
      .describe("Identity key: '-'-joined attribute names, e.g. 'name' or 'claim_text-speaker_name'. Every token must be a declared (or inherited) attribute. Default 'name'."),
    node_key: z.string().optional().describe("The old name of key_spec, still accepted."),
    index: z.array(z.string()).optional().describe("Searchable attributes (fulltext). Default: the key_spec attributes."),
    title_key: z.string().optional().describe("Attribute a node's title comes from, or a template like '{first} {last}' (default: name)."),
    description_key: z.string().optional().describe("Attribute that describes a node (default: description)."),
    domain: z.string().optional().describe("Domain the type belongs to (a `Domain_<domain>` label on its nodes). Default 'entity'."),
    type_description: z.string().optional().describe("Human/LLM-facing description of what the type represents."),
    aliases: z.array(z.string()).optional().describe("Other names the type answers to (e.g. 'Company' for Organization). Each must not already name another type."),
    role: z
      .enum(["entity", "concept", "claim", "source", "record"])
      .optional()
      .describe("What its nodes are, inherited by subtypes: an entity or concept must have a title; a source (dictation, a transcript, a message) is keyword-searched only, with no embedding."),
    identifiers: z.array(z.string()).optional().describe("Attributes whose value names one node in a namespace (e.g. ['email']): a second node with the same value is refused."),
    embed: z.boolean().optional().describe("false: keyword search only, no embedding. Default false for a source, else true."),
    untyped_search: z
      .boolean()
      .optional()
      .describe("false: a search that names no type and no domain leaves its nodes out; a search that names the type or its domain finds them. For types with many nodes (an index of code) that would crowd every other search. Inherited by subtypes. Default true."),
    erase_on_delete: z
      .boolean()
      .optional()
      .describe("true: deleting a node of the type removes it, its edges and its vector for good, instead of hiding it; nothing is left to restore. For nodes copied from somewhere else that can be made again (an index of code). Inherited by subtypes. Default false."),
    find_by: z
      .array(z.string())
      .optional()
      .describe("The fields its nodes are looked up by with graph/find (e.g. ['status', 'owner']): each gets an index, so a lookup reads the nodes that match instead of every node of the type. One-value attributes of the type. Not inherited."),
    key: z
      .string()
      .optional()
      .describe("The type's key, like key_spec, or 'ref_id' for a type whose every write is a new node (two people may share a name). On an EXISTING type a different key re-keys its nodes, refused when two would share one."),
  }),
  output: z.any(),
  /** The person's card where a job proposes a type: what it is called, what
   *  it goes under and its fields, `?` read as optional. A type that exists
   *  is only given the fields it lacks, so its card says so, and names the
   *  package that keeps it: the fields go into that package with it. */
  async describe(cfg, ctx) {
    const services = (ctx as StepContext<StrutCapabilities> | undefined)?.services;
    const wired = services?.graph;
    const exists = wired ? !!(await graphFor(wired, ctx as StepContext<StrutCapabilities>).schemas.schema(cfg.type)) : false;
    const packages = exists ? await services?.packages?.typePackages?.(cfg.type).catch(() => []) : undefined;
    const fields: CardField[] = [];
    if (packages?.length) fields.push({ label: "Package", value: packages.join(", ") });
    if (cfg.parent) fields.push({ label: "Under", value: cfg.parent });

    const attrs = Object.entries(cfg.attributes ?? {}).map(([k, t]) => (t.startsWith("?") ? `${k}: ${t.slice(1)} (optional)` : `${k}: ${t}`));
    if (attrs.length) fields.push({ label: "Fields", value: attrs.join(", ") });
    return { title: exists ? `Add fields to node type: ${cfg.type}` : `Add node type: ${cfg.type}`, ...(cfg.type_description ? { summary: cfg.type_description } : {}), fields };
  },
  async run(cfg, ctx) {
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
      // A domain a package keeps to itself takes no type from anyone else,
      // and a type in one is extended by that package alone (src/graph/scope.ts).
      const held = (await b.schemas.schema(cfg.type))?.domainLabels.map((l) => l.replace(/^domain_/i, "")) ?? [];
      for (const domain of [cfg.domain, ...held]) {
        const pkg = privateTo(b, ctx as StepContext<StrutCapabilities>, domain);
        if (pkg) throw new ScopeRefused(`the domain "${String(domain).toLowerCase()}" is ${pkg}'s own (its private domain): only that package declares or extends a type in it`);
      }
      const { createNodeSchema } = await import("../../../graph/schema-crud.js");
      const r = await createNodeSchema(b, b.schemas, {
        type: cfg.type,
        parent: cfg.parent,
        attributes: cfg.attributes ?? {},
        key_spec: cfg.key_spec ?? cfg.node_key,
        index: cfg.index,
        title_key: cfg.title_key,
        description_key: cfg.description_key,
        domain: cfg.domain,
        type_description: cfg.type_description,
        aliases: cfg.aliases,
        role: cfg.role,
        identifiers: cfg.identifiers,
        embed: cfg.embed,
        untyped_search: cfg.untyped_search,
        erase_on_delete: cfg.erase_on_delete,
        find_by: cfg.find_by,
        key: cfg.key,
      });
      // No provenance marker: a Schema node is ontology, not data (not a
      // data node), so there is nothing for an ACCESSED edge to land on.
      return {
        status: r.created ? "Success" : "Warning",
        created: r.created,
        type: r.type,
        ref_id: r.ref_id,
        parent: r.parent,
        key_spec: r.key_spec,
        // Deprecated: key_spec's old name, kept for a release.
        node_key: r.key_spec,
        ...(r.created
          ? {}
          : {
              added_attributes: r.added,
              ...(r.changed.length ? { changed_rules: r.changed, rekeyed: r.rekeyed } : {}),
              messages: [r.added.length || r.changed.length ? `Schema already existed — ${[r.added.length ? `added ${r.added.join(", ")}` : "", r.changed.length ? `changed ${r.changed.join(", ")}` : ""].filter(Boolean).join("; ")}` : "Schema already existed — nothing to add"],
            }),
        attributes: r.attributes,
      };
    } catch (e) {
      return errText("graph/create-schema", e);
    }
  },
});
