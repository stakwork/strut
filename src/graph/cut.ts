/**
 * The CUT: a run that replays a past job reads the graph as it was when that
 * job began (`RunTrial.cut`, src/job-case.ts). A node or an edge made at the
 * cut or later is not there, nor is one that was deleted then and has been
 * written again since. It is part of what a view is (`withCut`, scope.ts),
 * and both readers apply it in every query (`ReadScope.cut`), so a tool built
 * on them cannot skip it.
 *
 * The time compared is strut's own stamp, epoch ms, set at create and never
 * after: `created_at` on a LadybugDB file, `date_added_to_graph` on Neo4j,
 * where a `created_at` may be the type's own field, in its own unit. One with
 * no stamp is from before stamps were kept: it is seen. A write that brings
 * back what was deleted keeps that stamp and notes when it was gone, its last
 * time (`deleted_from`, `deleted_until`).
 *
 * What was made before the cut and changed after it is seen as it is now:
 * neither graph keeps what a node said before. So is where a page sits: a link
 * that takes another's place is dated as that one (`EdgeInput.since`,
 * edge-writer.ts), so a page moved since is where it is now.
 *
 * The run writes nothing: every write to the graph and every publish is
 * refused (`readsOnly`: the graph's in scope.ts `withCut`, the rest in
 * src/runner.ts `bindTrial`).
 *
 * No imports: the readers and scope.ts load this.
 */

/** A run's cut, as the graph reads it. */
export interface GraphCut {
  /** Epoch ms: what was made then or later is not there. */
  before: number;
  /** The Concepts read as they are now (`RunTrial.pages`), by name: seen, and
   *  in their places in the tree, whenever they were made. What was put under
   *  one since is not, but for another of them. */
  pages?: string[];
}

/** The cut a trial's run is held to, if any. */
export function graphCutOf(trial: { cut?: string; pages?: string[] } | undefined): GraphCut | undefined {
  const before = trial?.cut ? Date.parse(trial.cut) : Number.NaN;
  return Number.isFinite(before) ? { before, ...(trial!.pages?.length ? { pages: trial!.pages } : {}) } : undefined;
}

/** What a run that replays a past job is told in place of a write or a publish. */
export const REPLAY_REFUSED =
  "refused: this run is a test of a past job, so nothing is written or published. Do not try another way. Say in your reply what you would have written or published";

export const refuseInReplay = async (): Promise<never> => {
  throw new Error(REPLAY_REFUSED);
};

/**
 * `part` as a run that replays a past job holds it: the methods named in
 * `reads` as they are, every other one refused. The list is of the reads, so
 * a method added later is refused there until it is named. `instead` answers
 * for the methods it holds. A value that is no method is answered as it is,
 * but for one kept under a symbol: a guarded writer hands out the writer
 * under its guard by one (scope.ts).
 */
export function readsOnly<T extends object>(part: T, reads: readonly (keyof T)[], instead: Partial<T> = {}): T {
  // A frozen object's own methods cannot be answered by others.
  return new Proxy(Object.isFrozen(part) ? { ...part } : part, {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (Object.hasOwn(instead, prop)) return instead[prop as keyof T];
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      return (reads as readonly PropertyKey[]).includes(prop) ? v.bind(target) : refuseInReplay;
    },
  });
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

/** On a LadybugDB file, the SET that brings back what a delete hid, at `now`:
 *  the last time it was gone is kept, for `made` below. (On Neo4j
 *  neo4j-engine.ts's own merge says it.) */
export const backFrom = (x: string, now: string): string => `${x}.deleted_from = ${x}.deleted_at, ${x}.deleted_until = CAST(${now} AS INT64), ${x}.deleted_at = NULL`;

/** A trial's own job's id (src/jobs.ts `isTrialJob`), as a pattern. */
export const TRIAL_JOB_ID = "trial-t[0-9a-f]{10}-[0-9a-f]{8}";

/** `noTests`: in a run that is part of an eval, or may come to be (`withEval`,
 *  scope.ts), what is tested and what the tests left are not there: a
 *  `TestCase`, and each node a trial's run or job left (`trial`, `job_id`).
 *  What of them such a run may read, the trials say (`knowledge/trials`,
 *  `knowledge/sample`): a hidden task is its counts alone. */
export function cutSql(kind: "neo4j" | "ladybug", cut: GraphCut | undefined, noTests?: boolean): CutSql {
  const lady = kind === "ladybug";
  const tests = noTests
    ? (a: string) => ` AND ${lady ? `${a}.node_type <> 'TestCase'` : `NOT ${a}:TestCase`} AND coalesce(${a}.trial, false) = false AND NOT coalesce(${a}.job_id, '') =~ '${TRIAL_JOB_ID}'`
    : () => "";
  if (!cut) return noTests ? { ...NO_CUT, node: tests } : NO_CUT;
  // Made by then, and not one that was deleted then and is back. Gone since a time not known, it was gone then.
  const made = (a: string) =>
    `${lady ? `(${a}.created_at IS NULL OR ${a}.created_at < ${CUT_PARAM})` : `coalesce(${a}.date_added_to_graph < ${CUT_PARAM}, true)`} AND (${a}.deleted_until IS NULL OR ${a}.deleted_until < ${CUT_PARAM} OR coalesce(${a}.deleted_from, 0) >= ${CUT_PARAM})`;
  // A page read as it is now, and the link that puts it under its parent: not what was put under it since.
  const page = (a: string) => `${lady ? `${a}.node_type = 'Concept'` : `${a}:Concept`} AND ${a}.name IN $cut_pages`;
  const place = (r: string) =>
    `${lady ? "label" : "type"}(${r}) = 'PARENT_OF' AND ${
      lady ? `end_node(${r}).node_type = 'Concept'` : `'Concept' IN labels(endNode(${r}))`
    } AND ${lady ? "end_node" : "endNode"}(${r}).name IN $cut_pages`;
  const pages = cut.pages?.length ? cut.pages : undefined;
  return {
    node: (a) => ` AND ((${made(a)})${pages ? ` OR (${page(a)})` : ""})${tests(a)}`,
    edge: (r) => ` AND ((${made(r)})${pages ? ` OR (${place(r)})` : ""})`,
    params: { [CUT_PARAM.slice(1)]: cut.before, ...(pages ? { cut_pages: pages } : {}) },
  };
}
