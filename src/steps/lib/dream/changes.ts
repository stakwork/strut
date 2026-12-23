import { z } from "zod";
import { defineStep, withAccessedNodes, type AccessedNode, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { GraphBackend } from "../../../graph/backend.js";
import type { FoundNode } from "../../../graph/find.js";
import type { NodeSchema } from "../../../graph/schema-resolver.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { isGenericProperty } from "../../../graph/strut-schemas.js";
import { nodeTitle, titleFields } from "../../../graph/title.js";
import { isSystemWorkflow } from "../../../system-workflows.js";
import { cut, flat, kindWords, LOG_TYPES, VERSION_TYPES } from "../context/_picked.js";
import { readConceptPage, renderConceptSection } from "../context/concept.js";
import { graphCtx } from "../graph/_shared.js";
import { requireKnowledge } from "../knowledge/_shared.js";
import { branchOfDream, dataDirOf, readState, type ChangesMark } from "./_state.js";
import { renderUse, treeUse } from "./_use.js";

/** A node written just before a read may be stored just after it: what
 *  changed this lately waits for the next dream, so nothing is missed. */
const WRITE_SLACK_MS = 10 * 60_000;
/** One value, all of a record's values, and its links. */
const VALUE_MAX = 300;
const VALUES_MAX = 1500;
const LINKS_MAX = 12;

/** A record's own bookkeeping, which says nothing to a reader: ids, keys, where a log is. */
const BOOKKEEPING = /(^|_)(id|key|ref|hash|json|path)$/;
/** What the writer stamps on a link. */
const EDGE_STAMPS = new Set(["created_at", "updated_at", "created_by", "namespace", "importance", "deleted_at"]);

export interface ChangedLink {
  /** The link's type, and whether it goes out from the record. */
  edge: string;
  out: boolean;
  ref_id: string;
  node_type: string;
  title: string;
  /** What the link itself says. */
  says?: string;
}

export interface ChangedRecord {
  ref_id: string;
  node_type: string;
  title: string;
  /** When it was made or last changed. */
  at: string;
  values: Record<string, string>;
  links: ChangedLink[];
  /** It has more links than these. */
  more?: true;
}

/** The records of one type one source page asked for. */
export interface ChangedType {
  source: string;
  node_type: string;
  records: ChangedRecord[];
  /** Changed too, and left out by the cap: older ones. */
  older?: number;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, "Z");
const titleOf = (n: { ref_id: string; name?: string; properties: Record<string, unknown> }, schema: NodeSchema | null) =>
  cut(flat(nodeTitle(n.properties, schema?.title_key) || n.name || n.ref_id), VALUE_MAX);

/** A value as a reader sees it; undefined when it says nothing. */
function words(name: string, value: unknown, type = ""): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number") {
    // Epoch seconds, as a datetime is stored; milliseconds where something keeps them.
    const time = /datetime/.test(type) || /(^|_)at$/.test(name);
    return time && value > 1e9 ? iso(value > 1e11 ? value : value * 1000) : String(value);
  }
  if (Array.isArray(value)) return value.length ? cut(flat(value.map(String).join(", ")), VALUE_MAX) : undefined;
  if (typeof value === "object") return undefined;
  return cut(flat(String(value)), VALUE_MAX) || undefined;
}

/** What a record says for itself: its type's own attributes, short. */
function valuesOf(p: Record<string, unknown>, schema: NodeSchema): Record<string, string> {
  const title = new Set(titleFields(schema.title_key || "name"));
  const out: Record<string, string> = {};
  let left = VALUES_MAX;
  for (const [name, type] of Object.entries(schema.attributes)) {
    if (title.has(name) || name === "unique_source_id" || BOOKKEEPING.test(name) || isGenericProperty(name)) continue;
    const said = words(name, p[name], type);
    if (said === undefined || said.length > left) continue;
    out[name] = said;
    left -= said.length;
  }
  return out;
}

async function linksOf(b: GraphBackend, ref: string): Promise<{ links: ChangedLink[]; more?: true }> {
  // Logs of what ran, and versions: neither says what happened.
  const { nodes, edges } = await b.reader.neighbors(ref, { exclude_node_types: [...LOG_TYPES, ...VERSION_TYPES], limit: LINKS_MAX + 1 });
  const links: ChangedLink[] = [];
  for (const e of edges) {
    const out = e.source === ref;
    const other = nodes.find((n) => n.ref_id === (out ? e.target : e.source));
    if (!other?.node_type || other.ref_id === ref) continue;
    const says = Object.entries(e.properties).flatMap(([k, v]) => {
      const said = EDGE_STAMPS.has(k) ? undefined : words(k, v);
      return said ? [`${k} ${said}`] : [];
    });
    links.push({
      edge: e.edge_type,
      out,
      ref_id: other.ref_id,
      node_type: other.node_type,
      title: titleOf(other, await b.schemas.schema(other.node_type).catch(() => null)),
      ...(says.length ? { says: says.join(", ") } : {}),
    });
  }
  return { links: links.slice(0, LINKS_MAX), ...(links.length > LINKS_MAX ? { more: true as const } : {}) };
}

/** Whether all a record is about is strut's own housekeeping (a workflow
 *  strut ships and schedules): the dream's own last run is such a one, and
 *  reading of it every time would leave it never with nothing to read. */
const housekeeping = (links: readonly ChangedLink[]) => links.length > 0 && links.every((l) => l.node_type === "StrutWorkflow" && isSystemWorkflow(l.title));

/** The kinds of source under `root` that name node types, by name. */
async function sourcesOf(b: GraphBackend, root: string): Promise<Array<{ name: string; types: string[] }>> {
  const { findNodes } = await import("../../../graph/find.js");
  const [top] = (await findNodes(b, { node_type: CONCEPT_TYPE, where: { name: root }, limit: 1 })).nodes;
  if (!top) return [];
  const { nodes } = await b.reader.neighbors(top.ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "forward" });
  return nodes
    .filter((n) => n.ref_id !== top.ref_id && Array.isArray(n.properties["types"]))
    .map((n) => ({ name: String(n.properties["name"] ?? n.name ?? ""), types: (n.properties["types"] as unknown[]).map(String).filter(Boolean) }))
    .filter((s) => s.name && s.types.length)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Pure: the records as a section of the dream's prompt, under the source
 *  page each came by. */
export function renderChanges(read: readonly ChangedType[]): string {
  const out: string[] = [];
  for (const source of new Set(read.map((r) => r.source))) {
    out.push(`FROM "${source}":`);
    for (const { node_type, records, older } of read.filter((r) => r.source === source)) {
      for (const r of records) {
        out.push(
          [
            `[${kindWords(node_type)} "${r.title}" · changed ${r.at} · ref ${r.ref_id}]`,
            ...Object.entries(r.values).map(([k, v]) => `${k}: ${v}`),
            ...r.links.map((l) => {
              const other = `${kindWords(l.node_type)} "${l.title}" (ref ${l.ref_id})`;
              return `${l.out ? `${l.edge} ${other}` : `${other} ${l.edge} this`}${l.says ? `: ${l.says}` : ""}`;
            }),
            ...(r.more ? ["and more links"] : []),
          ].join("\n"),
        );
      }
      if (older) out.push(`(${older} older ${kindWords(node_type)} record${older === 1 ? "" : "s"} changed too, not shown)`);
    }
  }
  return out.join("\n\n");
}

/**
 * What was written to the graph since the last dream, for the kinds of
 * source that say which records they cover: a page under `Dream` names node
 * types (`types`), and each is read by when its nodes last changed, newest
 * first, with what each links to. This step names no type: a package takes
 * part by shipping a page under `Dream` that names its own. Deterministic,
 * as dream/turns is: the model is handed the records, it does not go looking.
 */
export default defineStep({
  type: "dream/changes",
  effect: "read",
  // The dream's alone, as dream/turns is: it reads what every person's work left.
  sealed: true,
  description:
    "What changed in the graph since the last dream, for each Concept under `sources` that names node types in `types`: { count, read: [{ source, node_type, records: [{ ref_id, node_type, title, at, values, links }], older? }], text, sources, use?, mark, skipped? }. " +
    "Newest first, at most `limit` of a type (`older` says how many more changed), each with what it links to one hop out. `text` is the same as a transcript, and `sources` those Concepts' own text, for the ones whose records are there. " +
    "`use`, once a day: which Concepts of the tree turns used, and which none has for a month (it is said only beside something to learn from). `mark` is what dream/done takes once it is dealt with. " +
    "`skipped` names types this graph does not have, or does not show this reader. The first dream reads the last `days` only.",
  input: z.object({
    tree: z.string().optional().default("Personal").describe("The tree this dream tends (its root Concept's name): each tree keeps its own marks."),
    sources: z.string().optional().default("Dream").describe("The Concept whose Concepts are the kinds of source."),
    turns: z.number().int().min(0).optional().default(0).describe("How many turns dream/turns handed over: with none, and nothing changed, nothing is handed over."),
    limit: z.number().int().positive().max(50).optional().default(12).describe("Most records of one type (default 12)."),
    days: z.number().int().positive().max(365).optional().default(14).describe("How far back the FIRST dream reads (default 14 days). Later ones read from where the last left off."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const knowledge = requireKnowledge(ctx, "dream/changes");
    const { findNodes } = await import("../../../graph/find.js");
    const b = await graphCtx(ctx);
    const now = new Date();
    const state = await readState(dataDirOf(ctx, "dream/changes"), cfg.tree, await branchOfDream(ctx));
    const from = state?.changes ? Date.parse(state.changes) : now.getTime() - cfg.days * 86_400_000;
    const until = now.getTime() - WRITE_SLACK_MS;

    const read: ChangedType[] = [];
    const skipped: string[] = [];
    const asked = new Set<string>();
    for (const source of await sourcesOf(b, cfg.sources)) {
      for (const named of source.types) {
        const type = await b.schemas.resolveType(named);
        const schema = type ? await b.schemas.schema(type) : null;
        if (!type || !schema) {
          skipped.push(named);
          continue;
        }
        if (asked.has(type)) continue; // the first page to name it has it
        asked.add(type);
        let found;
        try {
          found = await findNodes(b, { node_type: type, where: { updated_at: { gt: from, lte: until } }, orderBy: "updated_at", desc: true, limit: cfg.limit * 2, count: true });
        } catch (err) {
          if ((err as Error)?.name !== "FindError") throw err;
          skipped.push(named); // hidden from this reader (graph/scope.ts)
          continue;
        }
        const records: ChangedRecord[] = [];
        let left = 0;
        for (const n of found.nodes as FoundNode[]) {
          if (records.length === cfg.limit) break;
          const linked = await linksOf(b, n.ref_id);
          if (housekeeping(linked.links)) {
            left++;
            continue;
          }
          records.push({ ref_id: n.ref_id, node_type: type, title: titleOf(n, schema), at: iso(Number(n.properties["updated_at"])), values: valuesOf(n.properties, schema), ...linked });
        }
        const older = (found.total ?? found.nodes.length) - records.length - left;
        if (records.length) read.push({ source: source.name, node_type: type, records, ...(older > 0 ? { older } : {}) });
      }
    }

    const count = read.reduce((n, r) => n + r.records.length, 0);
    const mark: ChangesMark = { at: new Date(Math.max(from, until)).toISOString() };
    const nothing = { count, read, text: "", sources: "", ...(skipped.length ? { skipped } : {}), mark };
    if (!count && !cfg.turns) return nothing;

    const said = await treeUse(cfg.tree, state, { knowledge, conceptSources: ctx.services.conceptSources }, now, cfg.days);
    if (said) mark.use = said.mark;
    // Opened, as context/concept opens a page: the run is judged by the claims on them.
    const opened: AccessedNode[] = [];
    const sections: string[] = [];
    for (const name of new Set(read.map((r) => r.source))) {
      const page = await readConceptPage(name, ctx, "dream/changes");
      if (!page) continue;
      opened.push(...page.opened);
      sections.push(renderConceptSection(page.page, "graph_graph_get"));
    }
    return withAccessedNodes(
      { ...nothing, text: [renderChanges(read), renderUse(said?.use)].filter(Boolean).join("\n\n"), sources: sections.join("\n\n"), ...(said?.use ? { use: said.use } : {}) },
      opened,
    );
  },
});
