import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext, withAccessedNodes } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { graphCtx, errText, describeNodes } from "./_shared.js";
import { stepFailed } from "../../../public-call.js";

const EXAMPLE = `- id: retire
  type: graph/delete-node
  config:
    ref_id: "{{ input.concept }}"`;

/** A type that says `erase_on_delete` (graph/create-schema): its delete
 *  removes the node for good. */
const ERASES =
  "A node whose type says `erase_on_delete` (nodes copied from elsewhere, such as an index of code) is ERASED instead: " +
  "the node, every edge it has and its vector are removed for good, nothing is left to find with `include_deleted`, " +
  "and nothing can restore it; a later create of the same identity makes a new node. ";

/** Does a node of `type` erase on delete? False when it cannot tell. */
async function erases(b: GraphBackend | undefined, type: string | undefined): Promise<boolean> {
  if (!b || !type) return false;
  try {
    return (await b.schemas.schema(type))?.erase_on_delete === true;
  } catch {
    return false;
  }
}

export default defineStep({
  type: "graph/delete-node",
  description:
    "Delete a node from the knowledge graph (writes live to the graph). Any node type. The node is soft-deleted " +
    "— hidden from every read, restored in place by a later create of the same identity — and EVERY edge it had in " +
    "the namespace is deleted for good, so whatever hung under it is cut loose (its children stay, parentless). " +
    ERASES +
    "Read the node first (graph/graph-get with its `edges` counts, graph/graph-neighbors) and be sure: a delete is " +
    "the write with the least room for a mistake. To detach one link keep the node and use graph/delete-edge; to " +
    "re-home it use graph/move-node.\n\n" +
    EXAMPLE,
  graphNotes: {
    ladybugDescription:
      "Delete a node from the knowledge graph (writes live to the graph). Any node type. The node is soft-deleted " +
      "— hidden from every read — and on this graph its edges and facts are kept, hidden while it is deleted " +
      "(`include_deleted` on graph/graph-search, graph/graph-get, graph/graph-neighbors and graph/walk shows them); " +
      "graph/restore-node (or a later create of the same identity) brings it back with its edges. " +
      ERASES +
      "Read the node first (graph/graph-get with its `edges` counts, graph/graph-neighbors) and be sure: a delete is " +
      "the write with the least room for a mistake. To detach one link keep the node and use graph/delete-edge; to " +
      "re-home it use graph/move-node.\n\n" +
      EXAMPLE,
    ladybug:
      "The user (the Person marked is_owner) is never deleted: delete or end their edges instead. " +
      "To record that a fact stopped being true, end it with graph/assert (`ended` or `invalid_at`) instead of deleting anything.",
  },
  input: z.object({
    ref_id: z.string().describe("The ref_id of the node to delete (from graph_graph_search/graph_graph_get)."),
    namespace: z
      .string()
      .optional()
      .describe("Namespace (data partition) the node lives in — must be registered. Not an access-control boundary."),
    reason: z.string().optional().describe("Why, in a few words ('the user asked', 'wrong person'): kept on the deleted node."),
  }),
  output: z.any(),
  async describe(cfg, ctx) {
    const graph = (ctx as StepContext<StrutCapabilities> | undefined)?.services?.graph;
    const [node] = graph ? await describeNodes(graph, [cfg.ref_id]).catch(() => []) : [];
    const name = node?.name || cfg.ref_id;
    return {
      title: `Delete node ${name}`,
      // Its type may erase it; else a Ladybug file hides the node and keeps
      // its edges, and Neo4j deletes them.
      fields: [
        { label: "Node", value: name, kind: "ref", danger: true },
        (await erases(graph, node?.node_type))
          ? { label: "Erased", value: "For good, with every edge. It can't be restored", danger: true }
          : graph?.kind === "ladybug"
            ? { label: "Edges", value: "Kept, hidden while it is deleted", danger: true }
            : { label: "Edges", value: "Every edge it has is deleted too", danger: true },
      ],
      actions: { accept: "Delete", reject: "Keep" },
    };
  },
  async run(cfg, ctx) {
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
      // Described BEFORE the delete: a deleted node is hidden from every read.
      const [node] = await describeNodes(b, [cfg.ref_id]);
      if (!node?.node_type) return stepFailed(`graph/delete-node failed — NOT_FOUND: no live node with ref_id ${cfg.ref_id}`);
      if ((await b.reader.getNode(cfg.ref_id))?.properties["is_owner"] === true) {
        return stepFailed("graph/delete-node failed — REFUSED: this is the user (is_owner), who is never deleted; delete or end their edges instead");
      }
      const namespace = await b.reader.resolveNamespace(cfg.namespace);
      const r = await b.nodes.deleteNode(cfg.ref_id, { namespace, ...(cfg.reason ? { reason: cfg.reason } : {}) });
      if (!r) return stepFailed(`graph/delete-node failed — NOT_FOUND: no node with ref_id ${cfg.ref_id} in namespace ${namespace}`);
      return withAccessedNodes(
        {
          status: "Success",
          ref_id: cfg.ref_id,
          node_type: node.node_type,
          name: node.name ?? "",
          deleted_edges: r.edges,
          ...(r.erased ? { erased: true } : {}),
        },
        // Provenance: the node the caller named, as it was.
        [node],
      );
    } catch (e) {
      return errText("graph/delete-node", e);
    }
  },
});
