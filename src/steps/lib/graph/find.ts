import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText, excludeDomainsInput, seededMapFor } from "./_shared.js";

const EXAMPLE = `- id: unpaid
  type: graph/find
  config:
    node_type: Invoice
    where:
      status: unpaid
      due: { lt: "{{ today }}" }
    orderBy: due
    limit: 100`;

export default defineStep({
  type: "graph/find",
  effect: "read",
  description:
    "The nodes of ONE type whose properties match, ordered and paged — a property query, not a search: " +
    "`where` maps a field to a value (equal; null = not set) or to operators, all of which must hold: " +
    "gt, gte, lt, lte (a string or a number), in (a list), contains (a substring of a string field, case-blind). " +
    "Fields are the type's attributes (graph/get-ontology-type lists them), `ref_id`, `updated_at` (when it last changed, epoch ms) and `created_at` (epoch ms; `date_added_to_graph` is accepted as its old name) — except on a type that declares its own `created_at` (a PullRequest's date), where that is its field and the epoch-ms stamp is `date_added_to_graph`. " +
    "`orderBy` names a field (default: newest first), `desc` reverses it; `limit` is 1–500 (default 50), and when there " +
    "are more the result carries a `cursor` to pass back for the next page; `count: true` adds `total`, every match. " +
    "Dates an app declares are ISO strings and compare as text. Returns `{ node_type, nodes: [{ ref_id, node_type, name?, properties }], returned, cursor?, total? }`. " +
    "For words or meaning use graph/graph-search; for one node, graph/graph-get.\n\n" +
    EXAMPLE,
  input: z.object({
    node_type: z.string().describe("The type to read, e.g. 'Invoice'."),
    where: z
      .record(z.string(), z.any())
      .optional()
      .describe("field → value, or field → { gt | gte | lt | lte | in | contains }. All must hold."),
    orderBy: z.string().optional().describe("The field to order by. Default: when the node was written, newest first."),
    desc: z.boolean().optional().describe("Order descending."),
    limit: z.number().int().optional().describe("Nodes per page, 1–500 (default 50)."),
    cursor: z.string().optional().describe("The `cursor` the previous page returned."),
    count: z.boolean().optional().describe("Also count every match (`total`)."),
    fields: z.array(z.string()).optional().describe("Only return these fields in `properties` (omitted: every field)."),
    namespace: z.string().optional().describe("The data partition to read (default: this server's)."),
    exclude_domains: z.string().optional().describe(excludeDomainsInput),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    try {
      const exclude_domains = cfg.exclude_domains?.split(",").map((d) => d.trim()).filter(Boolean);
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>, { exclude_domains });
      const { findNodes } = await import("../../../graph/find.js");
      const res = await findNodes(b, cfg);
      if (res.node_type === "Concept" && res.nodes.length) {
        const seeded = await seededMapFor(ctx as StepContext<StrutCapabilities> | undefined, res.nodes.map((n) => n.ref_id));
        if (seeded.size) {
          return {
            ...res,
            nodes: res.nodes.map((n) => ({ ...n, ...(seeded.get(n.ref_id) ?? {}) })),
          };
        }
      }
      // No provenance marker: a list is not what the caller named.
      return res;
    } catch (e) {
      return errText("graph/find", e);
    }
  },
});
