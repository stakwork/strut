import type { GraphBackend } from "./backend.js";
import type { GraphTx } from "./engine.js";
import { isOptionalType } from "./node-writer.js";

/**
 * Write a node that stands for something new, though one with its key may
 * have been deleted: a write of that key brings the old node back and sets
 * only the fields it is given (and, on a LadybugDB file, the node's old
 * edges come back with it). So the optional fields the old one held and
 * `data` does not name go, and so do the edges of `links` into it. True as
 * `created` when there was no such node.
 */
export async function writeAnew(b: GraphBackend, type: string, data: Record<string, unknown>, links: string[], tx: GraphTx): Promise<{ ref: string; created: boolean }> {
  const { ref_id: ref, outcome } = await b.nodes.write({ type, data }, "create", { tx });
  if (outcome === "restored") {
    const { attributes } = (await b.schemas.schema(type, tx))!;
    const remove = Object.keys(attributes).filter((k) => isOptionalType(attributes[k]!) && k !== "updated_at" && data[k] === undefined);
    if (remove.length) await b.nodes.update(ref, { remove }, { tx });
    await tx.run(`MATCH (x)-[r:${links.join("|")}]->${b.dialect.node("n", type, { ref_id: "$ref" })} DELETE r`, { ref });
  }
  return { ref, created: outcome === "created" };
}
