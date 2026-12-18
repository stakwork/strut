// A plan's items as a small left-to-right chart (plans/plan-nodes.md, the
// chart on a plan job's card): each item a node — its title and a mark —
// the `after`s its arrows, laid out in columns by the longest path from the
// items that wait on none, so a line of items reads as a line and a fork as
// two rows. `later` items are no nodes: their titles, for one line under it.
// Pure: what `job/plan` returns in, where to draw each node out.

/** An item as `job/plan` returns it. */
export interface PlanChartItem {
  id: string;
  title: string;
  /** planned | later | done | dropped; anything else is planned. */
  state?: string;
  /** The items it comes after. */
  after?: readonly string[];
  /** The jobs it was done in: started once it has one. */
  jobs?: readonly string[];
}

/** What a node's mark says: done, its job running now, started (it has a
 *  job), not started, or dropped from the plan. */
export type PlanMark = "done" | "running" | "started" | "planned" | "dropped";

export interface PlanChartNode {
  id: string;
  title: string;
  mark: PlanMark;
  /** The job a tap opens: the item's newest. */
  job?: string;
  col: number;
  row: number;
}

export interface PlanChart {
  /** In the plan's order. */
  nodes: PlanChartNode[];
  /** An arrow from the item waited on to the one that waits. */
  edges: Array<{ from: string; to: string }>;
  cols: number;
  rows: number;
  /** The `later` items' titles: what the plan leaves out for now. */
  later: string[];
}

function markOf(item: PlanChartItem, running: ReadonlySet<string>): PlanMark {
  if (item.state === "done" || item.state === "dropped") return item.state;
  if (item.jobs?.some((j) => running.has(j))) return "running";
  return item.jobs?.length ? "started" : "planned";
}

/**
 * The chart of a plan's items. `running`: the jobs Jamie knows to be running
 * now, whose items are marked running rather than started.
 *
 * An item's column is one past the furthest of the items it comes after (an
 * `after` naming a later item, an unknown one or itself is no arrow; one that
 * closes a loop is dropped). An arrow another path already implies (c after
 * a and b, where b is after a) is dropped, so no arrow runs through a node.
 * In each column the items take the row of the first item they come after
 * when it is free, else the next free one, in the plan's order.
 */
export function planChart(items: readonly PlanChartItem[], running: ReadonlySet<string> = new Set()): PlanChart {
  const shown = items.filter((i) => i.state !== "later");
  const index = new Map(shown.map((i, n) => [i.id, n]));
  const preds = new Map(shown.map((i) => [i.id, [...new Set(i.after ?? [])].filter((a) => a !== i.id && index.has(a))]));

  // Columns by the longest path; an `after` that closes a loop is dropped.
  const col = new Map<string, number>();
  const visiting = new Set<string>();
  const colOf = (id: string): number => {
    const known = col.get(id);
    if (known !== undefined) return known;
    visiting.add(id);
    const kept = preds.get(id)!.filter((p) => !visiting.has(p));
    preds.set(id, kept);
    const c = kept.length ? 1 + Math.max(...kept.map(colOf)) : 0;
    visiting.delete(id);
    col.set(id, c);
    return c;
  };
  for (const i of shown) colOf(i.id);

  // No arrow another path already implies.
  const reaches = (from: string, to: string, skip: string): boolean => {
    const stack = [to];
    const seen = new Set<string>();
    while (stack.length) {
      const at = stack.pop()!;
      for (const p of preds.get(at)!) {
        if (at === to && p === skip) continue;
        if (p === from) return true;
        if (!seen.has(p)) seen.add(p), stack.push(p);
      }
    }
    return false;
  };
  const edges = shown.flatMap((i) => preds.get(i.id)!.filter((p) => !reaches(p, i.id, p)).map((p) => ({ from: p, to: i.id })));

  // Rows, column by column: the first waited-on item's row when free.
  const row = new Map<string, number>();
  const cols = shown.length ? Math.max(...col.values()) + 1 : 0;
  for (let c = 0; c < cols; c++) {
    const want = (id: string) => Math.min(...preds.get(id)!.map((p) => row.get(p) ?? 0), Infinity);
    const here = shown
      .filter((i) => col.get(i.id) === c)
      .map((i) => ({ id: i.id, want: preds.get(i.id)!.length ? want(i.id) : 0 }))
      .sort((a, b) => a.want - b.want || index.get(a.id)! - index.get(b.id)!);
    let next = 0;
    for (const n of here) {
      const r = Math.max(n.want, next);
      row.set(n.id, r);
      next = r + 1;
    }
  }

  const nodes = shown.map((i) => {
    const job = i.jobs?.length ? i.jobs[i.jobs.length - 1] : undefined;
    return { id: i.id, title: i.title, mark: markOf(i, running), ...(job ? { job } : {}), col: col.get(i.id)!, row: row.get(i.id)! };
  });
  return {
    nodes,
    edges,
    cols,
    rows: nodes.length ? Math.max(...nodes.map((n) => n.row)) + 1 : 0,
    later: items.filter((i) => i.state === "later").map((i) => i.title),
  };
}
