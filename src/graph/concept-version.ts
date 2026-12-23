/**
 * A Concept's VERSION: a hash of what opening its page returns — its name,
 * description and docs, and the name and description of each Concept under
 * it (`PARENT_OF`). The children are in it because they are what a reader
 * of the page is shown to choose from (`context/concept`'s list, graph-get's
 * `children`): rewriting a child's description changes what this page does.
 *
 * It is what a claim about a Concept is versioned by (`claims.ts`, subject
 * kind `concept`), the twin of a workflow's or step's content hash. ONE
 * function computes it for both sides, over the graph as it is, never a
 * reader's scoped view of it, so the two always agree:
 *
 *   - the read: `graph/graph-get` stamps it on the node it reports
 *     (`AccessedNode.version`), so the run's log says which version it read;
 *   - the claims reader: `activeVersion` computes it now.
 *
 * A page elsewhere in the tree does not move it, nor does what a test on a
 * past job puts under it (./apart.ts): that is the test's alone.
 */
import { contentHash } from "../version.js";
import type { GraphBackend } from "./backend.js";
import { notApart } from "./cut.js";

/** `seed-types.ts` `CONCEPT_TYPE` (not imported: that module imports claims.ts, which imports this). */
const CONCEPT = "Concept";
const PARENT_OF = "PARENT_OF";

export interface ConceptPageForVersion {
  name: string;
  description?: string | null;
  docs?: string | null;
  children: ReadonlyArray<{ name: string; description?: string | null }>;
}

/** One Concept node inside a subtree, for `conceptTreeVersionOf`. */
export interface ConceptTreeNodeForVersion {
  name: string;
  description?: string | null;
  docs?: string | null;
  /** Parent Concept names within the subtree (sorted & deduplicated before hashing). */
  parents: ReadonlyArray<string>;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Pure: the version of a single Concept. Children in name order, so the order
 *  they were read in never matters. */
export function conceptVersionOf(page: ConceptPageForVersion): string {
  const children = page.children
    .map((c) => [text(c.name), text(c.description)] as const)
    .sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  return contentHash(JSON.stringify([text(page.name), text(page.description), text(page.docs), children]));
}

/**
 * Pure: the whole-tree version of a Concept subtree (Contract §2):
 * deterministic `contentHash` over the root Concept and all live `PARENT_OF`
 * descendants' `[name, description, docs, sortedParentNames]`, ordered by name.
 * Works with or without git history.
 */
export function conceptTreeVersionOf(nodes: ReadonlyArray<ConceptTreeNodeForVersion>): string {
  const entries = nodes
    .map((n) => {
      const parents = [...new Set(n.parents.map(text).filter(Boolean))].sort(cmp);
      return [text(n.name), text(n.description), text(n.docs), parents] as const;
    })
    .sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]) || cmp(a[2], b[2]));
  return contentHash(JSON.stringify(entries));
}

/** The version of the live Concept `ref_id` names, or null when there is
 *  none. `query` must be unscoped (a scoped view's is `boundsOf(b).whole`). */
export async function readConceptVersion(g: Pick<GraphBackend, "query" | "dialect">, ref_id: string): Promise<string | null> {
  const d = g.dialect;
  const page = await g.query(
    `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })} WHERE ${d.live("p")} RETURN p.name AS name, p.description AS description, p.docs AS docs LIMIT 1`,
    { ref: ref_id },
  );
  if (!page.length) return null;
  const children = await g.query(
    `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT)}
     WHERE ${d.edgeLive("r")} AND ${notApart("r")} AND ${d.live("c")} RETURN c.name AS name, c.description AS description`,
    { ref: ref_id },
  );
  return conceptVersionOf({
    name: text(page[0]!["name"]),
    description: text(page[0]!["description"]),
    docs: text(page[0]!["docs"]),
    children: children.map((c) => ({ name: text(c["name"]), description: text(c["description"]) })),
  });
}

/**
 * The whole-tree version of the live Concept subtree rooted at `rootRef`
 * (Contract §2), or null when `rootRef` is missing or deleted. Walks live
 * `PARENT_OF` descendants within the root's namespace (cycle-safe, handles
 * multi-parent DAGs) and hashes every node's `[name, description, docs,
 * sortedParentNames]` in canonical order.
 */
export async function readConceptTreeVersion(g: Pick<GraphBackend, "query" | "dialect">, rootRef: string): Promise<string | null> {
  const d = g.dialect;
  const rows = await g.query(
    `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })} WHERE ${d.live("p")}
     RETURN p.ref_id AS ref_id, p.name AS name, p.description AS description, p.docs AS docs, p.namespace AS ns LIMIT 1`,
    { ref: rootRef },
  );
  if (!rows.length) return null;
  const root = rows[0]!;
  const ns = typeof root["ns"] === "string" && root["ns"] ? (root["ns"] as string) : undefined;
  const seen = new Map<string, { name: string; description: string; docs: string; parents: Set<string> }>();
  seen.set(rootRef, {
    name: text(root["name"]),
    description: text(root["description"]),
    docs: text(root["docs"]),
    parents: new Set(),
  });
  for (let level = [rootRef]; level.length; ) {
    const childMatch = ns ? d.node("c", CONCEPT, { namespace: "$ns" }) : d.node("c", CONCEPT);
    const edges = await g.query(
      `MATCH ${d.node("p", CONCEPT)}-[r:\`${PARENT_OF}\`]->${childMatch}
       WHERE p.ref_id IN $refs AND ${d.edgeLive("r")} AND ${notApart("r")} AND ${d.live("c")}
       RETURN p.name AS parent_name, c.ref_id AS ref_id, c.name AS name, c.description AS description, c.docs AS docs`,
      { refs: level, ...(ns ? { ns } : {}) },
    );
    const next: string[] = [];
    for (const r of edges) {
      const ref = typeof r["ref_id"] === "string" ? (r["ref_id"] as string) : "";
      if (!ref) continue;
      const parentName = text(r["parent_name"]);
      let entry = seen.get(ref);
      if (!entry) {
        entry = {
          name: text(r["name"]),
          description: text(r["description"]),
          docs: text(r["docs"]),
          parents: new Set(),
        };
        seen.set(ref, entry);
        next.push(ref);
      }
      if (parentName) entry.parents.add(parentName);
    }
    level = next;
  }
  return conceptTreeVersionOf([...seen.values()].map((n) => ({ name: n.name, description: n.description, docs: n.docs, parents: [...n.parents] })));
}
