import { z } from "zod";
import { defineStep, withAccessedNodes, withUsage, type AccessedNode, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { GraphBackend } from "../../../graph/backend.js";
import type { NodeEnvelope } from "../../../graph/search.js";
import { composeNodeKey } from "../../../graph/node-writer.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { graphCtx, seededMapFor } from "../graph/_shared.js";
import { conceptVersion, contentsOf, cutDescription } from "../graph/graph-get.js";
import { judgeNodes } from "../graph/walk.js";
import { renderConceptSection } from "./concept.js";
import { costOf, countedEvaluate, goalOf, isKnown, isNamed, lastSent, nothingSpent, PICKED, pickedId, pickModel, reason, soon, within, type PickSpent } from "./_picked.js";

/**
 * The pages under a Concept that apply to a message, in full
 * (plans/job-pages.md): what an agent would have to open by itself, and when
 * it does not, misses. The `job` workflow is its first use, over `Job`.
 *
 * Every page under `under` is judged against the message by a decision model
 * (graph/walk's own judging, `judgeNodes`), by its name and its description,
 * which is written to say when to open it. The most relevant come in full,
 * rendered as `context/concept` renders a page, and the run opened each at a
 * version, so the claims on it judge the turn. The others that apply are a
 * line each.
 *
 * What is handed over is what the tree's one read a level brought: a page is
 * never lost because one more read of it was late. On a LadybugDB file the
 * reads of a turn's opening steps wait in one line, and a graph/graph-get of
 * each page is dozens more (measured 2026-12-24 with them: at 15 ms a read,
 * one page of three came within `maxMs`; without, all three at 150).
 *
 * The tree may be any size: the pages go to the model in batches, sent
 * together, and one that fails takes its own pages and no more. Past
 * `ceiling` pages, the top levels are judged, and below them only what is
 * under a page that applies.
 *
 * Once per thread, as `context/memory`'s picks are: the ids of what a turn
 * was sent are on its line (`tags: { pages: <ids> }`), what the thread still
 * has in the same words is left out, and `carry` is this turn's whole, sent
 * or not, for the agent step to keep over a compaction.
 *
 * Never fails a run, and holds it no longer than `maxMs`: no such Concept, no
 * graph, no decision model in reach, or a read that is late is
 * `{ text: "", ids: "" }`.
 */
export const PAGES = {
  /** The tag the agent step keeps the ids of what a turn was sent under. */
  tag: "pages",
  /** The most pages one decision call judges. */
  batch: 100,
  /** The most pages judged at once: past it, from the top down. */
  ceiling: 1000,
  /** The most of one page, in characters: what a kind's page gets. */
  max: 6000,
} as const;

const PARENT_OF = "PARENT_OF";
const TOOL = "graph_graph_get";
const LISTED = `These apply too. Open one when the work comes to it, with ${TOOL}({ node_type: "Concept", name: "<name>" }):`;

const text = (p: NodeEnvelope, key: "name" | "description" | "docs"): string => {
  const v = p.properties[key];
  return typeof v === "string" ? v.trim() : "";
};

/** A page that applies, as the turn is told of it. */
interface Told {
  ref_id: string;
  id: string;
  /** Its id with its text, when it is a line: a thread given the whole page is not told of it again. */
  whole?: string;
  line?: string;
  page?: string;
}

/** Pure: the pages with their text, then a line for each other; "" of none. */
function render(lead: string, told: readonly Told[]): string {
  const lines = told.flatMap((t) => t.line ?? []);
  return told.length ? lead + [...told.flatMap((t) => t.page ?? []), ...(lines.length ? [[LISTED, ...lines].join("\n")] : [])].join("\n\n") : "";
}

const input = z.object({
  under: z.string().optional().describe('The Concept whose tree is read, by name ("Job"): every Concept under it, at any depth, never itself. None renders nothing.'),
  message: z.string().optional().describe("What the Concepts are picked for. None renders nothing."),
  have: z.array(z.string().nullish()).optional().describe("Concepts the turn is given already, by name (its kind of work): never picked. Those under one still are."),
  session: z.string().optional().describe("The thread the agent continues: what its replayed turns were already given is left out, and a short message is judged with the exchange before it."),
  lead: z.string().default("").describe("Put before what is handed over, in `text` and in `carry`, and nowhere when nothing is."),
  pages: z.number().int().min(0).default(3).describe("How many come in full: the most relevant."),
  max: z.number().int().min(1).max(40_000).default(PAGES.max).describe("The most of one Concept's docs, in characters; one that is cut says so."),
  threshold: z.number().min(0).max(1).default(0.7).describe("How sure the model must be that a Concept applies, as graph/walk's."),
  maxMs: z.number().int().positive().default(5000).describe("The most the step may take, in milliseconds: past it, the turn goes on without it."),
  model: z.string().optional().describe("The decision model, as graph/walk's `model`. Named, it may be a language model. Default: Gemini Decision or jev, whichever is in reach; with neither, nothing is picked."),
});
type Config = z.infer<typeof input>;
type Ctx = StepContext<StrutCapabilities>;

interface Picked {
  /** The pages that apply, most relevant first. */
  best: Array<{ page: NodeEnvelope; relevance: number }>;
  judged: number;
  /** What is right under and right above a page, of what was read. */
  hop: Parameters<typeof contentsOf<Item>>[1];
}
interface Item {
  ref_id: string;
  name: string;
  description?: string;
}
const itemOf = (p: NodeEnvelope): Item => {
  const description = cutDescription(text(p, "description"));
  return { ref_id: p.ref_id, name: text(p, "name"), ...(description ? { description } : {}) };
};

/** The pages under `cfg.under` that apply. Undefined with no such Concept. */
async function pick(cfg: Config, b: GraphBackend, goal: string, evaluate: Parameters<typeof judgeNodes>[2], left: () => number): Promise<Picked | undefined> {
  const schema = await b.schemas.schema(CONCEPT_TYPE);
  const root = schema && (await b.reader.getNodeByKey(CONCEPT_TYPE, composeNodeKey(schema, { name: cfg.under })));
  if (!root) return undefined;

  const all: NodeEnvelope[] = [];
  const met = new Set([root.ref_id]);
  const relevance = new Map<string, number>();
  let judged = 0;
  /** Whether there are pages past the ceiling, not read yet. */
  let more = false;
  const [below, above] = [new Map<string, Map<string, Item>>(), new Map<string, Map<string, Item>>()];
  const note = (side: typeof below, of: string, item: Item) => void side.set(of, (side.get(of) ?? new Map()).set(item.ref_id, item));
  /** The pages right under these that are not among `all` yet, by name. */
  const under = async (parents: NodeEnvelope[]): Promise<NodeEnvelope[]> => {
    const byRef = new Map(parents.map((p) => [p.ref_id, p]));
    const pages = new Map<string, NodeEnvelope>();
    const links = await b.reader.outgoing([...byRef.keys()], PARENT_OF, PAGES.ceiling + 1);
    more ||= links.length > PAGES.ceiling;
    for (const { source, node } of links) {
      if (node.node_type !== CONCEPT_TYPE) continue;
      note(below, source, itemOf(node));
      note(above, node.ref_id, itemOf(byRef.get(source)!));
      if (!met.has(node.ref_id)) pages.set(node.ref_id, node);
    }
    return [...pages.values()].sort((x, y) => text(x, "name").localeCompare(text(y, "name")));
  };
  const add = (pages: NodeEnvelope[]) => {
    for (const p of pages) met.add(p.ref_id);
    all.push(...pages);
    return pages;
  };
  const judge = async (pages: NodeEnvelope[]) => {
    const asked = pages.filter((p) => !isNamed(p, cfg.have));
    judged += asked.length;
    const batches = Array.from({ length: Math.ceil(asked.length / PAGES.batch) }, (_, i) => asked.slice(i * PAGES.batch, (i + 1) * PAGES.batch));
    await Promise.all(
      batches.map(async (batch) => {
        try {
          const answers = await within(left() * PICKED.walkShare, judgeNodes(goal, batch, evaluate), "it was late");
          batch.forEach((p, i) => relevance.set(p.ref_id, answers[i]!));
        } catch (err) {
          console.warn(`[context/pages] ${batch.length} of the Concepts under "${cfg.under}" were not judged, so none of them is handed over: ${reason(err)}`);
        }
      }),
    );
  };
  const applies = (p: NodeEnvelope) => (relevance.get(p.ref_id) ?? 0) >= cfg.threshold;

  // Whole levels from the top, while they fit under the ceiling.
  let level = add(await under([root]));
  while (level.length && !more) {
    const next = await under(level);
    more ||= all.length + next.length > PAGES.ceiling;
    if (!more) level = add(next);
  }
  await judge(all.slice(0, PAGES.ceiling));
  // Past it, only what is under a page that applies, or that the turn has.
  const open = (pages: NodeEnvelope[]) => pages.filter((p) => applies(p) || isNamed(p, cfg.have));
  for (let from = more ? open(all) : []; from.length; ) {
    const next = add(((await soon(under(from), left())) ?? []).slice(0, PAGES.ceiling));
    await judge(next);
    from = open(next);
  }
  const best = all
    .filter(applies)
    .map((page) => ({ page, relevance: relevance.get(page.ref_id)! }))
    .sort((x, y) => y.relevance - x.relevance || text(x.page, "name").localeCompare(text(y.page, "name")));
  const hop: Picked["hop"] = async (ref, direction, cap) => {
    const all = [...((direction === "forward" ? below : above).get(ref)?.values() ?? [])].sort((x, y) => x.name.localeCompare(y.name));
    return { nodes: all.slice(0, cap), more: all.length > cap };
  };
  return { best, judged, hop };
}

/** What the turn is handed. Undefined with nothing to pick by or from. Throws what the caller logs. */
async function hand(cfg: Config, ctx: Ctx, spent: PickSpent, signal: AbortSignal) {
  const until = Date.now() + cfg.maxMs * PICKED.waitShare;
  const left = () => until - Date.now();
  const model = await pickModel(cfg, ctx);
  if (!model) return undefined;
  const b = await graphCtx(ctx);
  const turns = (cfg.session ? await soon((async () => ctx.services.sessions?.turns(cfg.session!))(), left()) : undefined) ?? [];
  const picked = await pick(cfg, b, goalOf(cfg.message!.trim(), turns.at(-1)?.exchange), countedEvaluate(model, spent, { abortSignal: signal }), left);
  if (!picked) return undefined;

  const { best, judged, hop } = picked;
  const full = best.map(({ page }) => page).filter((p) => text(p, "docs")).slice(0, cfg.pages);
  // The run opened a page without its version when that read does not come.
  const [versions, seeded] = await Promise.all([Promise.all(full.map((p) => soon(conceptVersion(b, p, !!ctx.trial), left()))), soon(seededMapFor(ctx, full.map((p) => p.ref_id)), left())]);
  const opened = full.map((p, k): AccessedNode => ({ ref_id: p.ref_id, node_type: CONCEPT_TYPE, name: text(p, "name"), ...versions[k], ...seeded?.get(p.ref_id) }));
  const told = await Promise.all(
    best.map(async ({ page: p }): Promise<Told> => {
      const { ref_id, name, description } = itemOf(p);
      const docs = text(p, "docs");
      if (!full.includes(p)) {
        const line = `- ${name}${description ? ` — ${description}` : ""}`;
        return { ref_id, id: pickedId(p, line), whole: pickedId(p, docs), line };
      }
      const { paths, children, more } = await contentsOf(ref_id, hop);
      const section = renderConceptSection({ name, docs, paths, children: children.map(({ children_truncated, ...c }) => ({ ...c, ...(children_truncated ? { more: true } : {}) })), ...(more ? { more } : {}) }, TOOL, { max: cfg.max });
      return { ref_id, id: pickedId(p, docs), page: docs.length > cfg.max ? `${section}\n\n(That is the start of "${name}", ${cfg.max} of its ${docs.length} characters: open the Concept for the rest.)` : section };
    }),
  );
  const sent = lastSent(turns, PAGES.tag);
  const fresh = told.filter((t) => !isKnown(sent, t));
  const ids = (of: readonly Told[]) => of.map((t) => t.id).join(" ");
  return {
    opened,
    out: {
      text: render(cfg.lead, fresh),
      ids: ids(fresh),
      ...(told.length ? { carry: { text: render(cfg.lead, told), rest: render(cfg.lead, told.filter((t) => !fresh.includes(t))), tags: { [PAGES.tag]: ids(told) } } } : {}),
      sent: fresh.filter((t) => t.page).map((t) => t.ref_id),
      kept: best.map(({ page, relevance }) => ({ ref_id: page.ref_id, name: text(page, "name"), relevance: Math.round(relevance * 100) / 100 })),
      judged,
    },
  };
}

export default defineStep({
  type: "context/pages",
  description:
    "Hand an agent's turn the Concepts under a root Concept that apply to its message: a decision model judges every one of them, at any depth, by its name and description; the most relevant come with their text, as context/concept renders one, and any other that applies as a line. " +
    "`{ text, ids, judged }`: put `text` in the turn's prompt before the message and keep `ids` on the turn (the agent step's `tags: { pages }`); `judged` is how many were put to the model. With `session`, `text` holds only what is news to that thread; `carry` is all of it, for the agent step's `carry` (a compaction drops the thread's copy). " +
    "Needs the graph and a decision model (Gemini Decision, or jev) or a named `model`: without either, nothing. Never fails the run, and holds it no longer than `maxMs`.",
  input,
  output: z.object({
    text: z.string(),
    ids: z.string(),
    carry: z.object({ text: z.string(), rest: z.string(), tags: z.record(z.string(), z.string()) }).optional(),
    /** The Concepts whose text is in `text`, by ref. */
    sent: z.array(z.string()).optional(),
    /** Every Concept that applies, given now or before, most relevant first. */
    kept: z.array(z.object({ ref_id: z.string(), name: z.string(), relevance: z.number() })).optional(),
    /** How many Concepts the model was asked about. */
    judged: z.number().optional(),
    model: z.string().optional(),
    usage: z.any().optional(),
    cost: z.number().optional(),
  }),
  async run(cfg, ctx: Ctx) {
    const none = { text: "", ids: "" };
    if (!cfg.under || !cfg.message?.trim() || !ctx?.services?.graph) return none;
    const spent = nothingSpent();
    const stop = new AbortController();
    const handed = await within(cfg.maxMs, hand(cfg, ctx, spent, stop.signal), `it took over ${cfg.maxMs} ms`)
      .catch((err) => void console.warn(`[context/pages] this turn goes on without the Concepts under "${cfg.under}": ${reason(err)}`))
      .finally(() => stop.abort());
    const out = { ...(handed?.out ?? none), ...(await costOf(spent, "context/pages")) };
    // Opened, those the thread has already included: it still goes by them.
    return withUsage(withAccessedNodes(out, handed?.opened ?? []), out.usage && out.cost !== undefined ? { modelCalls: spent.calls, usage: out.usage, cost: out.cost } : undefined);
  },
});
