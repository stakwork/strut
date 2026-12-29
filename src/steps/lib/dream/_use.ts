import type { KnowledgeCapability } from "../../../knowledge.js";

const DAY = 86_400_000;

/**
 * How a tree's pages were used, beside the dream's daily look over the tree
 * (plans/organization-memory.md §5): in how many turns each was picked or
 * opened since it was last said. Said once a day however often the dream
 * runs: an hour's turns say little.
 */
export const USE = {
  /** Under a day, so a schedule that slips does not skip one. */
  everyMs: DAY - 30 * 60_000,
  max: 15,
} as const;

export interface TreeUse {
  /** The turns these numbers are about, and since when. */
  turns: number;
  since: string;
  /** There were more turns: these are the newest. */
  cut?: true;
  used: Array<{ name: string; ref_id: string; turns: number; parents: string[] }>;
}

/** Undefined when it was said less than a day ago; no `use` when the turns
 *  since used nothing of the tree. */
export async function treeUse(tree: string, said: string | undefined, knowledge: Pick<KnowledgeCapability, "used" | "tree">, now: Date, days: number): Promise<{ use?: TreeUse } | undefined> {
  if (said && now.getTime() - Date.parse(said) < USE.everyMs) return undefined;
  const pages = await knowledge.tree(tree);
  if (!pages) return undefined;
  const since = said ?? new Date(now.getTime() - days * DAY).toISOString();
  const { turns, cut, concepts } = await knowledge.used({ since, until: now.toISOString() });
  const used = pages
    .flatMap((p) => (p.name !== tree && concepts[p.name] ? [{ name: p.name, ref_id: p.ref_id, turns: concepts[p.name]!, parents: p.parents }] : []))
    .sort((a, b) => b.turns - a.turns || a.name.localeCompare(b.name))
    .slice(0, USE.max);
  return used.length ? { use: { turns, since, ...(cut ? { cut } : {}), used } } : {};
}

/** Pure: the use of a tree as a section of the dream's prompt. */
export function renderUse(u: TreeUse): string {
  return [
    `HOW THIS TREE WAS USED. ${u.cut ? "The newest " : ""}${u.turns} turn${u.turns === 1 ? "" : "s"} since ${u.since.slice(0, 10)}, and in how many of them each Concept was picked or opened:`,
    ...u.used.map((c) => `- "${c.name}" (ref ${c.ref_id}${c.parents.length ? `, under ${c.parents.map((p) => `"${p}"`).join(" and ")}` : ""}): ${c.turns}`),
  ].join("\n");
}
