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

/** True when either end of `link` has hidden `link.type` (ignoring a node's own parent edge). */
export function isLinkHiddenByNode(
  link: GraphLink,
  hiddenByNode: ReadonlyMap<string, ReadonlySet<string>>,
  parents: ReadonlyMap<string, NodeParent>,
): boolean {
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
