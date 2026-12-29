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
  example: EXAMPLE,
  description:
    "Register a node type in the graph's ontology, or add attributes to an existing one. Call it when graph_get_ontology lacks a type or attribute you need: node writes refuse undeclared types and properties. " +
    "On an existing type it only adds missing attributes; parent, key_spec and index stay, and role, identifiers, embed, untyped_search, erase_on_delete, find_by and key are set when given. " +
    "Strut's own types (StrutRun, …) can't be created or extended, and a name or alias another type already uses is refused. On a LadybugDB file an attribute name keeps one type across all types. " +
    "Edge types are not schemas: graph/create-triplet's create_schema_if_missing makes them.",
  input: z.object({
    type: z.string().describe("Type name, e.g. 'Evidence': letters, digits, underscore; starts with a letter."),
    parent: z.string().optional().describe("Parent type (must exist); its attributes are inherited."),
    attributes: z
      .record(z.string(), z.string())
      .describe("Attribute name → type: string, boolean, int, float, complex, datetime or list. A '?' prefix ('?float') is optional, else required. `name` always exists. May be {}."),
    key_spec: z
      .string()
      .optional()
      .describe("Identity: '-'-joined declared attributes (default 'name'). Nodes with equal values in a namespace are one node."),
    node_key: z.string().optional().describe("Old name of key_spec."),
    index: z.array(z.string()).optional().describe("Fulltext-searchable attributes (default: the key_spec ones)."),
    title_key: z.string().optional().describe("Attribute or template ('{first} {last}') for a node's title (default name)."),
    description_key: z.string().optional().describe("Attribute that describes a node (default: description)."),
    domain: z.string().optional().describe("Domain the type belongs to (default 'entity')."),
    type_description: z.string().optional().describe("What the type represents."),
    aliases: z.array(z.string()).optional().describe("Other names for the type; none may name another type."),
    role: z
      .enum(["entity", "concept", "claim", "source", "record"])
      .optional()
      .describe("What its nodes are (inherited): entity and concept need a title; a source (a transcript, a message) is keyword-searched only."),
    identifiers: z.array(z.string()).optional().describe("Attributes whose value is unique in a namespace, e.g. ['email']."),
    embed: z.boolean().optional().describe("false: keyword search only (the default for a source)."),
    untyped_search: z
      .boolean()
      .optional()
      .describe("false: only searches naming this type or its domain find it (for large types, like a code index). Inherited."),
    erase_on_delete: z
      .boolean()
      .optional()
      .describe("true: delete erases nodes for good instead of hiding them (for data that can be made again). Inherited."),
    find_by: z
      .array(z.string())
      .optional()
      .describe("Single-value attributes graph/find looks nodes up by; each gets an index. Not inherited."),
    key: z
      .string()
      .optional()
      .describe("Like key_spec, or 'ref_id' to make every write a new node. Changing it re-keys nodes; refused if two would collide."),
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
