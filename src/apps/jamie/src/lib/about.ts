// The nodes a chat or a job is linked to (`about` on conversation/get and
// job/get): what the pill says, and each node once.
import type { AboutView } from "./types";

/** "<type>: <name>", else what there is of it, else the node's ref_id. */
export function nodeLabel(node: AboutView): string {
  return [node.type, node.name].filter(Boolean).join(": ") || node.node;
}

/** Each node once, the first link's kept: a chat's own, then its jobs'. */
export function nodesOnce(...lists: Array<readonly AboutView[] | undefined>): AboutView[] {
  const out: AboutView[] = [];
  for (const list of lists) for (const n of list ?? []) if (!out.some((o) => o.node === n.node)) out.push(n);
  return out;
}
