/**
 * The CUT: a run that replays a past job reads the graph as it was when that
 * job began (`RunTrial.cut`, src/job-case.ts). A node or an edge made at the
 * cut or later is not there. It is part of what a view is (`withCut`,
 * scope.ts), and both readers apply it in every query (`ReadScope.cut`), so a
 * tool built on them cannot skip it.
 *
 * The time compared is strut's own stamp, epoch ms, set at create and never
 * after: `created_at` on a LadybugDB file, `date_added_to_graph` on Neo4j,
 * where a `created_at` may be the type's own field, in its own unit. One with
 * no stamp is from before stamps were kept: it is seen.
 *
 * What was made before the cut and changed after it is seen as it is now:
 * neither graph keeps what a node said before.
 *
 * No imports: the readers and scope.ts load this.
 */

/** A run's cut, as the graph reads it. */
export interface GraphCut {
  /** Epoch ms: what was made then or later is not there. */
  before: number;
  /** The Concepts the run's test is ABOUT (`RunTrial.pages`), by name: seen,
   *  and in their places in the tree, whenever they were made. */
  pages?: string[];
}

/** The cut a trial's run is held to, if any. */
export function graphCutOf(trial: { cut?: string; pages?: string[] } | undefined): GraphCut | undefined {
  const before = trial?.cut ? Date.parse(trial.cut) : Number.NaN;
  return Number.isFinite(before) ? { before, ...(trial!.pages?.length ? { pages: trial!.pages } : {}) } : undefined;
}

/** A cut as query text: a condition per node or edge alias, each with its
 *  leading AND, and the parameters they read. All empty with no cut. */
export interface CutSql {
  node(alias: string): string;
  edge(alias: string): string;
  params: Record<string, unknown>;
}

export const NO_CUT: CutSql = { node: () => "", edge: () => "", params: {} };

/** The parameter every cut statement names: how a view's own query tells one
 *  that applies the cut from one that does not (`boundsOf`, scope.ts). */
export const CUT_PARAM = "$cut_before";

export function cutSql(kind: "neo4j" | "ladybug", cut: GraphCut | undefined): CutSql {
  if (!cut) return NO_CUT;
  const lady = kind === "ladybug";
  const made = (a: string) => (lady ? `(${a}.created_at IS NULL OR ${a}.created_at < ${CUT_PARAM})` : `coalesce(${a}.date_added_to_graph < ${CUT_PARAM}, true)`);
  const page = (a: string) => `${lady ? `${a}.node_type = 'Concept'` : `${a}:Concept`} AND ${a}.name IN $cut_pages`;
  const [type, from, to] = lady ? ["label", "start_node", "end_node"] : ["type", "startNode", "endNode"];
  const place = (r: string) => `${type}(${r}) = 'PARENT_OF' AND (${from}(${r}).name IN $cut_pages OR ${to}(${r}).name IN $cut_pages)`;
  const pages = cut.pages?.length ? cut.pages : undefined;
  return {
    node: (a) => ` AND (${made(a)}${pages ? ` OR (${page(a)})` : ""})`,
    edge: (r) => ` AND (${made(r)}${pages ? ` OR (${place(r)})` : ""})`,
    params: { [CUT_PARAM.slice(1)]: cut.before, ...(pages ? { cut_pages: pages } : {}) },
  };
}
