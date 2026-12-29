export interface GraphLink {
  source: string;
  target: string;
  type: string;
}

export interface NodeParent {
  from?: string;
}

export interface EdgeTypeCount {
  type: string;
  count: number;
}

export interface HiddenEdgeCount {
  type: string;
  count: number;
  label: string;
  revealed: boolean;
}

/** Human-readable label for a default-hidden edge count indicator on a node card. */
export function hiddenEdgeLabel(
  edgeType: string,
  counts?: { forward?: number; reverse?: number },
): string {
  if (edgeType === "ACCESSED") {
    const rev = counts?.reverse ?? 0;
    const fwd = counts?.forward ?? 0;
    return rev > 0 && rev >= fwd ? "accessed by" : "accessed";
  }
  if (edgeType === "ACCESSED_BY") return "accessed by";
  if (edgeType === "IN_RUN") return "in run";
  return edgeType.toLowerCase().replace(/_/g, " ");
}

/**
 * Counts of default-hidden edge types present on `node`, excluding the edge
 * connecting `node` to its own `from` parent so revealed leaf nodes do not show
 * a redundant indicator back to their parent.
 */
export function hiddenEdgeCountsForNode(opts: {
  node: { ref_id: string; edges?: Record<string, number>; from?: string; edgeType?: string };
  defaultHiddenEdgeTypes: ReadonlySet<string>;
  links?: Iterable<GraphLink>;
  revealedTypes?: ReadonlySet<string>;
  onlyEdgeTypes?: readonly string[];
}): HiddenEdgeCount[] {
  const { node, defaultHiddenEdgeTypes, links, revealedTypes, onlyEdgeTypes } = opts;
  if (!defaultHiddenEdgeTypes.size) return [];
  const only = onlyEdgeTypes?.length ? new Set(onlyEdgeTypes) : null;
  const out: HiddenEdgeCount[] = [];

  for (const edgeType of defaultHiddenEdgeTypes) {
    if (only && !only.has(edgeType)) continue;
    let forward = 0;
    let reverse = 0;
    if (node.edges) {
      forward = node.edges[edgeType] ?? 0;
      reverse = node.edges[`<-${edgeType}`] ?? 0;
      if (node.from && node.edgeType === edgeType) {
        if (forward > 0 && reverse === 0) forward -= 1;
        else if (reverse > 0 && forward === 0) reverse -= 1;
        else if (forward + reverse > 0) {
          if (forward >= reverse) forward -= 1;
          else reverse -= 1;
        }
      }
    } else if (links) {
      for (const e of links) {
        if (e.type !== edgeType) continue;
        if (e.source === node.ref_id) {
          if (node.from && e.target === node.from) continue;
          forward += 1;
        } else if (e.target === node.ref_id) {
          if (node.from && e.source === node.from) continue;
          reverse += 1;
        }
      }
    }
    const count = forward + reverse;
    if (count <= 0) continue;
    out.push({
      type: edgeType,
      count,
      label: hiddenEdgeLabel(edgeType, { forward, reverse }),
      revealed: revealedTypes?.has(edgeType) ?? false,
    });
  }

  return out;
}

/**
 * Edge types connected to `nodeId` among `visibleIds`, excluding the link to
 * `parentOf` so filtering a non-centre node never severs it from its parent.
 * Sorted by count descending, then edge type ascending.
 */
export function edgeTypesForNode(
  nodeId: string,
  links: Iterable<GraphLink>,
  visibleIds: ReadonlySet<string>,
  parentOf?: string,
): EdgeTypeCount[] {
  const counts = new Map<string, number>();
  for (const e of links) {
    if (!visibleIds.has(e.source) || !visibleIds.has(e.target)) continue;
    const other = e.source === nodeId ? e.target : e.target === nodeId ? e.source : null;
    if (!other || (parentOf && other === parentOf)) continue;
    counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

/**
 * True when `link` is hidden — either because `link.type` is in `defaultHidden`
 * and neither endpoint has revealed it, or because an endpoint explicitly hid
 * `link.type` (ignoring a node's own parent edge).
 */
export function isLinkHiddenByNode(
  link: GraphLink,
  hiddenByNode: ReadonlyMap<string, ReadonlySet<string>>,
  parents: ReadonlyMap<string, NodeParent>,
  defaultHidden?: ReadonlySet<string>,
  revealedByNode?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (defaultHidden?.has(link.type)) {
    const srcRevealed = revealedByNode?.get(link.source)?.has(link.type) ?? false;
    const tgtRevealed = revealedByNode?.get(link.target)?.has(link.type) ?? false;
    if (!srcRevealed && !tgtRevealed) return true;
  }
  const srcHidden = hiddenByNode.get(link.source);
  if (srcHidden?.has(link.type) && parents.get(link.source)?.from !== link.target) return true;
  const tgtHidden = hiddenByNode.get(link.target);
  if (tgtHidden?.has(link.type) && parents.get(link.target)?.from !== link.source) return true;
  return false;
}

/** Nodes reachable from `rootId` across undirected `links`. Always includes `rootId`. */
export function reachableFrom(rootId: string, links: Iterable<GraphLink>): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of links) {
    let a = adj.get(e.source);
    if (!a) adj.set(e.source, (a = []));
    a.push(e.target);
    let b = adj.get(e.target);
    if (!b) adj.set(e.target, (b = []));
    b.push(e.source);
  }
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/** Toggle `edgeType` in `nodeId`'s hidden set; drops `nodeId`'s entry once empty. */
export function toggleNodeEdgeType(
  prev: ReadonlyMap<string, ReadonlySet<string>>,
  nodeId: string,
  edgeType: string,
): Map<string, Set<string>> {
  const next = new Map<string, Set<string>>();
  for (const [k, v] of prev) next.set(k, new Set(v));
  const set = next.get(nodeId) ?? new Set<string>();
  if (set.has(edgeType)) set.delete(edgeType);
  else set.add(edgeType);
  if (set.size > 0) next.set(nodeId, set);
  else next.delete(nodeId);
  return next;
}

/** Clear all hidden edge types for `nodeId` ("Show all"). */
export function clearNodeEdgeTypes(
  prev: ReadonlyMap<string, ReadonlySet<string>>,
  nodeId: string,
): Map<string, Set<string>> {
  if (!prev.has(nodeId)) return new Map([...prev].map(([k, v]) => [k, new Set(v)]));
  const next = new Map<string, Set<string>>();
  for (const [k, v] of prev) {
    if (k !== nodeId) next.set(k, new Set(v));
  }
  return next;
}
