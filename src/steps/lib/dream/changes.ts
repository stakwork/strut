import { z } from "zod";
import { defineStep, withAccessedNodes, workflowOf, type AccessedNode, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { kindWords } from "../context/_picked.js";
import { readConceptPage, renderConceptSection } from "../context/concept.js";
import { graphCtx } from "../graph/_shared.js";
import { requireKnowledge } from "../knowledge/_shared.js";
import type { Changed, ChangedRecord, NewRecord } from "./_records.js";
import { branchOfDream, dataDirOf, readState, type ChangesMark } from "./_state.js";
import { renderUse, treeUse } from "./_use.js";

/** The records of one type one source page asked for. */
export interface ChangedType {
  source: string;
  node_type: string;
  /** In the order they changed. */
  records: ChangedRecord[];
  /** Older ones of the type are unread: they come next time. */
  more?: true;
}

/** The kinds of source under `root` that name node types, by name, strut's
 *  own first: a type is read for the first to name it. Only a page whose text
 *  comes from GIT may name any, strut's own or an installed package's: what
 *  the dream is handed is no choice of a page made here, by a person or by
 *  the dream, whatever package its stamp names. */
async function sourcesOf(b: GraphBackend, root: string, ctx: StepContext<StrutCapabilities>): Promise<Array<{ name: string; types: string[] }>> {
  const { findNodes } = await import("../../../graph/find.js");
  const { SHIPPED_CONCEPTS } = await import("../../../concept-seed.js");
  const [top] = (await findNodes(b, { node_type: CONCEPT_TYPE, where: { name: root }, limit: 1 })).nodes;
  if (!top) return [];
  const { nodes } = await b.reader.neighbors(top.ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "forward" });
  const names = nodes.filter((n) => n.ref_id !== top.ref_id && Array.isArray(n.properties["types"])).map((n) => String(n.properties["name"] ?? n.name ?? ""));
  const sources = ctx.services.conceptSources;
  const git = await sources?.fromGit(names);
  const out: Array<{ name: string; types: string[]; own: boolean }> = [];
  for (const name of names) {
    const source = git?.get(name);
    const set = source?.set ?? "";
    const own = SHIPPED_CONCEPTS.some((s) => s.prefix === set);
    if (!own && (!set.startsWith("pkg/") || source?.missing)) {
      console.log(`[dream/changes] the Concept "${name}" was made here, so the types it names are not read: only one from git, strut's own or an installed package's, may name any`);
      continue;
    }
    // Main's page, on a branch too: a branch's copy may have been changed.
    const types = (await sources!.pageOf(name))?.page.attributes["types"];
    if (Array.isArray(types)) out.push({ name, types: types.map(String).filter(Boolean), own });
  }
  return out.sort((x, y) => Number(y.own) - Number(x.own) || x.name.localeCompare(y.name));
}

/** Takes from each type in turn, the newest of it first, while there is room:
 *  no type crowds out another. What does not fit is left, and its type stops
 *  there. */
function take(found: ReadonlyArray<{ fresh: readonly NewRecord[] }>, chars: number): number[] {
  const taken = found.map(() => 0);
  const open = new Set(found.keys());
  let left = chars;
  while (open.size) {
    for (const i of [...open]) {
      const next = found[i]!.fresh[taken[i]!];
      // One too long for all the room there is still goes, alone.
      if (!next || (next.text.length > left && left < chars)) {
        open.delete(i);
        continue;
      }
      taken[i]!++;
      left -= next.text.length + 2;
    }
  }
  return taken;
}

/**
 * What was written to the graph that no dream has read, for the kinds of
 * source that say which records they cover: a page under `Dream` names node
 * types (`types`), and each is read by when its nodes last changed, with
 * what each links to (_records.ts). This step names no type: a package takes
 * part by shipping a page under `Dream` that names its own. Deterministic,
 * as dream/turns is: the model is handed the records, it does not go
 * looking.
 *
 * The NEWEST first, as dream/turns reads: over the cap a type's latest
 * changes are handed over, and the older ones are left for the next runs,
 * which read what is new and then the newest of what was left. Nothing that
 * last changed more than `days` ago is read.
 */
export default defineStep({
  type: "dream/changes",
  effect: "read",
  // The dream's alone, as dream/turns is: it reads what every person's work left.
  sealed: true,
  description:
    "What changed in the graph that no dream has read, for each Concept under `sources` that comes from git and names node types in `types`: { count, read: [{ source, node_type, records: [{ ref_id, node_type, title, at, values, links }], more? }], more?, text, sources, use?, mark, skipped? }. " +
    "At most `limit` of a type and `chars` of text in all, the NEWEST of what is unread, given in the order they changed: the older ones come in the next runs, newest first, after what is new then, and `more` says some are left. Each has what it links to one hop out, as it is now. " +
    "One still changing waits for one dream, one kept per day until its day is over, and one of which only counts and times moved until a day after it was last read. " +
    "`text` is the same as a transcript, and `sources` those Concepts' own text, for the ones whose records are there. " +
    "`use`, once a day: in how many turns each Concept of the tree was used (it is said only beside something to learn from). `mark` is what dream/done takes once it is dealt with. " +
    "`skipped` names types this graph does not have, or does not show this reader. Nothing that last changed more than `days` ago is read.",
  input: z.object({
    tree: z.string().optional().default("Personal").describe("The tree this dream tends (its root Concept's name): each tree keeps its own marks."),
    sources: z.string().optional().default("Dream").describe("The Concept whose Concepts are the kinds of source."),
    turns: z.number().int().min(0).optional().default(0).describe("How many turns dream/turns handed over: with none, and nothing changed, nothing is handed over."),
    limit: z.number().int().positive().max(50).optional().default(12).describe("Most records of one type (default 12)."),
    chars: z.number().int().positive().optional().default(40_000).describe("Most text of all the records together (default 40000)."),
    days: z.number().int().positive().max(365).optional().default(14).describe("How far back a dream reads (default 14 days): a record that last changed before that, and that no dream has read, is never read."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = dataDirOf(ctx, "dream/changes");
    const knowledge = requireKnowledge(ctx, "dream/changes");
    const { changedOf } = await import("./_records.js");
    const b = await graphCtx(ctx);
    const now = new Date();
    const state = await readState(dir, cfg.tree, await branchOfDream(ctx));
    const floor = now.getTime() - cfg.days * 86_400_000;
    const first = { at: new Date(floor).toISOString() };

    const found: Array<Changed & { source: string; node_type: string }> = [];
    const skipped: string[] = [];
    for (const source of await sourcesOf(b, cfg.sources, ctx)) {
      for (const named of source.types) {
        const type = await b.schemas.resolveType(named);
        const schema = type ? await b.schemas.schema(type) : null;
        if (!type || !schema) {
          skipped.push(named);
          continue;
        }
        if (found.some((f) => f.node_type === type)) continue; // the first page to name it has it
        try {
          const q = { from: state?.changes?.[type] ?? first, left: state?.behind?.[type] ?? [], floor, seen: state?.seen ?? {}, now: now.getTime(), limit: cfg.limit, own: workflowOf(ctx) };
          found.push({ source: source.name, node_type: type, ...(await changedOf(b, type, schema, q)) });
        } catch (err) {
          if ((err as Error)?.name !== "FindError") throw err;
          skipped.push(named); // hidden from this reader (graph/scope.ts)
        }
      }
    }

    const taken = take(found, cfg.chars);
    const mark: ChangesMark = { points: {}, left: {}, seen: {} };
    const read: ChangedType[] = [];
    const parts: string[] = [];
    for (const [i, f] of found.entries()) {
      const mine = f.fresh.slice(0, taken[i]);
      // The first not taken, and the marks that leave it and the older ones unread.
      const stop = f.fresh[mine.length];
      const marks = stop ? stop.before : f.marks;
      mark.points[f.node_type] = marks.point;
      mark.left![f.node_type] = marks.left;
      Object.assign(mark.seen, f.changing, Object.fromEntries(mine.map((r) => [r.record.ref_id, r.seen])));
      const more = marks.left.length > 0;
      if (!mine.length) continue;
      // Handed over in the order they changed, as a transcript is.
      mine.reverse();
      if (read.at(-1)?.source !== f.source) parts.push(`FROM "${f.source}":`);
      read.push({ source: f.source, node_type: f.node_type, records: mine.map((r) => r.record), ...(more ? { more } : {}) });
      parts.push(...(more ? [`(these are the newest ${kindWords(f.node_type)} records no dream has read: older ones come next time)`] : []), ...mine.map((r) => r.text));
    }

    const count = read.reduce((n, r) => n + r.records.length, 0);
    const more = Object.values(mark.left!).some((l) => l.length > 0);
    const out = { count, read, ...(more ? { more } : {}), text: "", sources: "", ...(skipped.length ? { skipped } : {}), mark };
    if (!count && !cfg.turns) return out;

    const said = await treeUse(cfg.tree, state?.use, knowledge, now, cfg.days);
    if (said) mark.use = now.toISOString();
    // Opened, as context/concept opens a page: the run is judged by the claims on them.
    const opened: AccessedNode[] = [];
    const sections: string[] = [];
    for (const name of new Set(read.map((r) => r.source))) {
      const page = await readConceptPage(name, ctx, "dream/changes");
      if (!page) continue;
      opened.push(...page.opened);
      sections.push(renderConceptSection(page.page, "graph_graph_get"));
    }
    if (said?.use) parts.push(renderUse(said.use));
    return withAccessedNodes({ ...out, text: parts.join("\n\n"), sources: sections.join("\n\n"), ...(said?.use ? { use: said.use } : {}) }, opened);
  },
});
