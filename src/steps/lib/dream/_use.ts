import type { ConceptSources } from "../../../concept-sources.js";
import type { KnowledgeCapability } from "../../../knowledge.js";
import type { DreamState, UseMark } from "./_state.js";

const DAY = 86_400_000;

/**
 * How a tree's pages were used, for the dream to promote and prune by
 * (plans/organization-memory.md §5): which ones turns used since it was last
 * said, and which none has for a month. Said once a day however often the
 * dream runs: an hour's turns say little, and the same unused pages handed
 * over every hour would be judged two dozen times a day.
 */
export const USE = {
  /** Under a day, so a schedule that slips does not skip one. */
  everyMs: DAY - 30 * 60_000,
  /** How long a page goes unused before it is named, and the record must
   *  cover that long first: before then nobody knows. */
  unusedMs: 30 * DAY,
  usedMax: 15,
  unusedMax: 10,
} as const;

export interface TreeUse {
  /** The turns these numbers are about, and since when. */
  turns: number;
  since: string;
  used: Array<{ name: string; ref_id: string; turns: number; parents: string[] }>;
  unused: Array<{ name: string; ref_id: string; parents: string[]; changed?: string }>;
  /** Unused ones left out by the cap. */
  more?: number;
}

/** Undefined when it was said less than a day ago, or the tree is gone. */
export async function treeUse(
  tree: string,
  state: DreamState | null,
  services: { knowledge: Pick<KnowledgeCapability, "used" | "tree">; conceptSources?: Pick<ConceptSources, "fromGit"> },
  now: Date,
  days: number,
): Promise<{ use?: TreeUse; mark: UseMark } | undefined> {
  const prev = state?.use;
  if (prev && now.getTime() - Date.parse(prev.at) < USE.everyMs) return undefined;
  const pages = await services.knowledge.tree(tree);
  if (!pages) return undefined;
  const under = pages.filter((p) => p.name !== tree);
  const until = now.toISOString();
  const since = prev?.at ?? new Date(now.getTime() - days * DAY).toISOString();
  const { turns, first, concepts } = await services.knowledge.used({ since, until });

  const last: Record<string, string> = {};
  for (const { name } of under) {
    const at = concepts[name]?.last ?? prev?.last[name];
    if (at) last[name] = at;
  }
  const from = prev?.from ?? first;
  const mark: UseMark = { at: until, ...(from ? { from } : {}), last };
  // Nothing was picked for any turn: that says nothing about the pages.
  if (!turns) return { mark };

  const used = under
    .flatMap((p) => (concepts[p.name] ? [{ name: p.name, ref_id: p.ref_id, turns: concepts[p.name]!.turns, parents: p.parents }] : []))
    .sort((a, b) => b.turns - a.turns || a.name.localeCompare(b.name))
    .slice(0, USE.usedMax);

  const month = now.getTime() - USE.unusedMs;
  // A page with others under it is where they are found, whatever its own use.
  const idle = from && Date.parse(from) <= month ? under.filter((p) => !p.under && p.changed && p.changed < month && !(last[p.name] && Date.parse(last[p.name]!) >= month)) : [];
  // One from git is put back on every start: nothing the dream can prune.
  const shipped = idle.length ? await services.conceptSources?.fromGit(idle.map((p) => p.name)) : undefined;
  const unused = idle.filter((p) => !shipped?.has(p.name)).sort((a, b) => a.changed! - b.changed!);
  return {
    mark,
    use: {
      turns,
      since,
      used,
      unused: unused.slice(0, USE.unusedMax).map((p) => ({ name: p.name, ref_id: p.ref_id, parents: p.parents, changed: new Date(p.changed!).toISOString() })),
      ...(unused.length > USE.unusedMax ? { more: unused.length - USE.unusedMax } : {}),
    },
  };
}

const under = (parents: readonly string[]) => (parents.length ? `, under ${parents.map((p) => `"${p}"`).join(" and ")}` : "");

/** Pure: the use of a tree as a section of the dream's prompt; "" when there
 *  is nothing to say. */
export function renderUse(u: TreeUse | undefined): string {
  if (!u || (!u.used.length && !u.unused.length)) return "";
  return [
    `HOW THIS TREE WAS USED. ${u.turns} turn${u.turns === 1 ? "" : "s"} since ${u.since.slice(0, 10)}, and in how many of them each Concept was picked or opened:`,
    ...(u.used.length ? u.used.map((c) => `- "${c.name}" (ref ${c.ref_id}${under(c.parents)}): ${c.turns}`) : ["- none"]),
    ...(u.unused.length
      ? ["Used in no turn for a month:", ...u.unused.map((c) => `- "${c.name}" (ref ${c.ref_id}${under(c.parents)}), last changed ${c.changed?.slice(0, 10)}`), ...(u.more ? [`- and ${u.more} more`] : [])]
      : []),
  ].join("\n");
}
