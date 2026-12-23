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
 * What the test's own runs make is seen too: it is kept in a namespace of
 * its own (`own`, ./apart.ts), which only they read.
 *
 * No imports: the readers and scope.ts load this.
 */

/** A run's cut, as the graph reads it. */
export interface GraphCut {
  /** Epoch ms: what was made then or later is not there. */
  before: number;
  /** The Concepts the run's test is ABOUT (`RunTrial.pages`), by name: seen,
   *  and in their places in the tree, whenever they were made. What was put
   *  under one since is not, but for another of them. */
  pages?: string[];
  /** The namespace what the sample's runs make is kept in (`RunTrial.own`,
   *  ./apart.ts): seen, whenever it was made. */
  own?: string;
}

/** The cut a trial's run is held to, if any. */
export function graphCutOf(trial: { cut?: string; pages?: string[]; own?: string } | undefined): GraphCut | undefined {
  const before = trial?.cut ? Date.parse(trial.cut) : Number.NaN;
  return Number.isFinite(before) ? { before, ...(trial!.pages?.length ? { pages: trial!.pages } : {}), ...(trial!.own ? { own: trial!.own } : {}) } : undefined;
}

/** A cut as query text: a condition per node or edge alias, each with its
 *  leading AND, and the parameters they read. With no cut, only `notApart`. */
export interface CutSql {
  node(alias: string): string;
  edge(alias: string): string;
  /** `clause`, or one of `aliases` is the run's own: a condition on where a
   *  node is (its namespace, its branch) that what the run made need not
   *  meet. The clause as it is when the run keeps nothing apart. */
  within(clause: string, ...aliases: string[]): string;
  params: Record<string, unknown>;
  /** `GraphCut.own`. */
  own?: string;
}

/** What the namespaces of `GraphCut.own` start with: a branch's prefix
 *  (`BRANCH_NAMESPACE_PREFIX`) and a name no Concept branch may have. */
export const APART_PREFIX = "branch-trial-";
/** An edge no test keeps apart: what everyone else reads, since a run may tie
 *  what it made to a node they read too. */
export const notApart = (alias: string): string => `NOT coalesce(${alias}.namespace, '') STARTS WITH '${APART_PREFIX}'`;

export const NO_CUT: CutSql = { node: () => "", edge: (r) => ` AND ${notApart(r)}`, within: (clause) => clause, params: {} };

/** The parameter every cut statement names: how a view's own query tells one
 *  that applies the cut from one that does not (`boundsOf`, scope.ts). */
export const CUT_PARAM = "$cut_before";

export function cutSql(kind: "neo4j" | "ladybug", cut: GraphCut | undefined): CutSql {
  if (!cut) return NO_CUT;
  const lady = kind === "ladybug";
  const made = (a: string) => (lady ? `(${a}.created_at IS NULL OR ${a}.created_at < ${CUT_PARAM})` : `coalesce(${a}.date_added_to_graph < ${CUT_PARAM}, true)`);
  // A page under test, and the link that puts it under its parent: not what was put under it since.
  const page = (a: string) => `${lady ? `${a}.node_type = 'Concept'` : `${a}:Concept`} AND ${a}.name IN $cut_pages AND ${notApart(a)}`;
  const place = (r: string) => `${lady ? "label" : "type"}(${r}) = 'PARENT_OF' AND ${lady ? "end_node" : "endNode"}(${r}).name IN $cut_pages AND ${notApart(r)}`;
  const pages = cut.pages?.length ? cut.pages : undefined;
  const { own } = cut;
  const mine = (a: string) => `${a}.namespace = $cut_own`;
  const seen = (a: string) => `${made(a)}${own ? ` OR ${mine(a)}` : ""}`;
  return {
    node: (a) => ` AND (${seen(a)}${pages ? ` OR (${page(a)})` : ""})`,
    edge: (r) => ` AND (${seen(r)}${pages ? ` OR (${place(r)})` : ""})`,
    within: own ? (clause, ...aliases) => `(${[clause, ...aliases.map(mine)].join(" OR ")})` : (clause) => clause,
    params: { [CUT_PARAM.slice(1)]: cut.before, ...(pages ? { cut_pages: pages } : {}), ...(own ? { cut_own: own } : {}) },
    ...(own ? { own } : {}),
  };
}
