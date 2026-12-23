import { createHash } from "node:crypto";
import { accessedNodesOf, type AccessedNode, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { GraphBackend } from "../../../graph/backend.js";
import type { ListedFile } from "../../../ai/attachments.js";
import { attachedFiles } from "../../../ai/attachments.js";
import { decisionParts, modelEvaluate, type Evaluate } from "../../../evaluate.js";
import { bootEnv } from "../../../env.js";
import type { PeopleReader } from "../../../people.js";
import { defaultDecisionModel, resolveEvaluationModel, stepAuth, type ResolvedEvaluationModel } from "../../../llm.js";
import { addUsage, emptyUsage, type TokenUsage } from "../../../pricing.js";
import { CONCEPT_TYPE, PERSON_TYPE } from "../../../graph/seed-types.js";
import { nodeTitle } from "../../../graph/title.js";
import { graphCtx } from "../graph/_shared.js";
import graphGet from "../graph/graph-get.js";
import { PROPERTY_MAX, runWalk, type WalkOutput } from "../graph/walk.js";
import { carriedOver, type ThreadLine } from "./recent.js";

/**
 * The part of a server's memory PICKED for one message (`context/memory`,
 * plans/organization-memory.md §2): a walk of the graph (graph/walk's
 * `runWalk`) from the server's root, the person asking and what the message's
 * words find, judged against the message and that person. Each node it keeps
 * is a line; the first few pages it keeps come with their text.
 */
export const PICKED = {
  /** The tag the agent step keeps the ids of the lines a turn was sent under. */
  tag: "picked",
  /** The most lines one turn is sent, so the most ids its tag holds. */
  linesMax: 30,
  /** The one line of a node, and the names in it. */
  textMax: 240,
  /** An inlined page's text: as much of it as the walk's nodes carry, so a
   *  page that is only listed has the same id as when it was inlined. */
  pageMax: PROPERTY_MAX,
  /** The message as the walk's goal, and as its search. */
  goalMax: 4000,
  queryMax: 300,
  /** The share of the time the walk may take; the rest reads the pages. */
  walkShare: 0.8,
  /** The attribute of an app that says how much it was used lately (one
   *  sentence, src/usage.ts), when the app has it. */
  use: "usage_week",
} as const;

/** Logs of what ran: a person's own runs alone would fill every hop, and a
 *  line about one tells a reader nothing. */
export const LOG_TYPES = ["StrutRun", "StrutAgentSession", "StrutToolCall", "StrutChat", "StrutTurn", "StrutWorkflowStep"];
/** Versions: the app or the workflow is the line. */
export const VERSION_TYPES = ["StrutAppVersion", "StrutWorkflowVersion", "StrutStepVersion"];

/** What the walk is never offered. Beside the two above, what judges the
 *  work: a claim on the root is one hop away on every turn, and the turn
 *  would read what it is judged by. An app's use is read as its own
 *  sentence. */
const NOT_OFFERED = [...LOG_TYPES, ...VERSION_TYPES, ...["Claim", "Check", "Evidence", "TestCase"], "Usage"];

// ── the lines (pure) ───────────────────────────────────────────────────────

export interface PickedItem {
  ref_id: string;
  node_type: string;
  /** What a person calls it, and the name it is found by when that is another. */
  title: string;
  name?: string;
  /** Its one line. */
  text?: string;
  /** How much it was used lately, a sentence. */
  use?: string;
  /** Whose it is, in words ("Kate's", "started by Kate"). */
  whose?: string;
  /** Epoch ms. */
  at?: number;
  /** A page's docs. */
  docs?: string;
}

export const flat = (s: string) => s.trim().replace(/\s+/g, " ");
export const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const string = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** A node type in plain words: `StrutApp` an app, `PullRequest` a pull
 *  request. A `Concept` keeps its name: "page" is a web page to a model. */
export function kindWords(type: string): string {
  if (type === CONCEPT_TYPE) return CONCEPT_TYPE;
  return type
    .replace(/^Strut(?=[A-Z])/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
}

/** One line: what it is, its name, its one line, its use, whose, its date, its ref. */
export function pickedLine(i: PickedItem): string {
  const said = [i.text, i.use].filter(Boolean).map((s) => (/[.!?…]$/.test(s!) ? s! : `${s}.`)).join(" ");
  const about = [i.whose, i.at ? new Date(i.at).toISOString().slice(0, 10) : undefined, `ref ${i.ref_id}`].filter(Boolean).join(", ");
  return `- ${kindWords(i.node_type)} "${i.title}"${i.name ? ` (${i.name})` : ""}${said ? `: ${said}` : ""} (${about})`;
}

/** A line's id, from its ref and its text: another text is another id. */
export const pickedId = (i: PickedItem, text: string): string => createHash("sha256").update(`${i.ref_id}\n${text}`).digest("hex").slice(0, 8);

const docsOf = (i: PickedItem) => cut((i.docs ?? "").trim(), PICKED.pageMax);
const withDocs = (i: PickedItem) => `${pickedLine(i)}\n${docsOf(i)}`;

/** The ids a thread was sent and still replays: each turn's line keeps its
 *  own, and of the turns before the last compaction only what it carried
 *  over is still there. */
export function sentIds(turns: readonly ThreadLine[]): Set<string> {
  const from = turns[turns.length - 1]?.replayFrom ?? 0;
  const lists = [carriedOver(turns), ...turns.filter((t) => t.offset >= from).map((t) => t.tags)];
  return new Set(lists.flatMap((tags) => (tags?.[PICKED.tag] ?? "").split(" ").filter(Boolean)));
}

/** What a thread has not seen of `items`, in order, as the section's text
 *  and the ids to keep. `inlined`: the pages that come with their text. A
 *  page the thread was given whole is not listed again. */
export function renderPicked(items: readonly PickedItem[], inlined: ReadonlySet<string>, seen: ReadonlySet<string>): { text: string; ids: string[] } {
  const lines: string[] = [];
  const pages: string[] = [];
  const ids: string[] = [];
  for (const i of items) {
    const whole = i.docs ? pickedId(i, withDocs(i)) : undefined;
    if (whole && seen.has(whole)) continue;
    if (whole && inlined.has(i.ref_id)) {
      pages.push(`${pickedLine(i)}, in full:\n${docsOf(i)}`);
      ids.push(whole);
      continue;
    }
    const line = pickedLine(i);
    const id = pickedId(i, line);
    if (seen.has(id)) continue;
    lines.push(line);
    ids.push(id);
  }
  if (!ids.length) return { text: "", ids };
  const lead = "Picked for this message from what this server knows. A line is only a pointer: open its ref when it bears on the work.";
  return { text: [[lead, ...lines].join("\n"), ...pages].join("\n\n"), ids };
}

/** A long message as its start and its end: what was pasted sits between. */
export function gist(message: string, max: number): string {
  const m = message.trim();
  if (m.length <= max) return m;
  const tail = Math.floor(max / 3);
  return `${m.slice(0, max - tail)} … ${m.slice(-tail)}`;
}

// ── the pick ───────────────────────────────────────────────────────────────

export interface PickInput {
  message?: string;
  maxHops: number;
  maxNodes: number;
  maxMs: number;
  inline: number;
  attachments: boolean | ListedFile[];
  model?: string;
  provider?: string;
}

/** The root as the always-loaded part read it: its ref, and the names it lists. */
export interface PickRoot {
  ref_id: string;
  listed: readonly string[];
}

export interface Picked {
  text: string;
  ids: string[];
  /** The same with nothing left out as seen: what a compaction carries over. */
  whole: { text: string; ids: string[] };
  /** The pages it read whole, at a version each. */
  opened: AccessedNode[];
  /** Everything the walk kept, sent or already seen: most relevant first. */
  kept: Array<{ ref_id: string; node_type: string; name: string; relevance: number }>;
  stopped: WalkOutput["stopped"];
  hops: number;
}

/** What the decisions of one pick spent, whatever became of it. */
export interface PickSpent {
  model?: ResolvedEvaluationModel;
  calls: number;
  usage: TokenUsage;
}
export const nothingSpent = (): PickSpent => ({ calls: 0, usage: emptyUsage() });

/** `p`, or undefined once `ms` are up or it failed. */
async function soon<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  return Promise.race([p.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

type Ctx = StepContext<StrutCapabilities>;

/** The name strut knows an actor by, when it knows one. */
async function nameOf(ctx: Ctx, actor: string): Promise<string | undefined> {
  const people = (ctx.services as { people?: PeopleReader }).people;
  return string((await people?.names([actor]).catch(() => undefined))?.[actor]?.name);
}

/** The run's person: their Person node when the graph has one, never made
 *  here, and the name they go by. */
async function asking(b: GraphBackend, ctx: Ctx): Promise<{ ref_id?: string; name?: string }> {
  const actor = ctx.actor;
  if (!actor) return {};
  const { findNodes } = await import("../../../graph/find.js");
  const [name, person] = await Promise.all([nameOf(ctx, actor), findNodes(b, { node_type: PERSON_TYPE, where: { actor }, limit: 1 }).then((r) => r.nodes[0], () => undefined)]);
  const inGraph = string(person?.properties["name"]);
  const called = name ?? (inGraph !== actor ? inGraph : undefined);
  return { ...(person ? { ref_id: person.ref_id } : {}), ...(called ? { name: called } : {}) };
}

/** Whose a node is, when the graph says: its `owner`, else the person its own
 *  `…_BY` link names (SAID_BY), else who STARTED it. Any other link with a
 *  person says something else (who opened it, who it is about). A page is
 *  the server's. */
async function whoseIs(b: GraphBackend, ctx: Ctx, n: WalkOutput["nodes"][number]): Promise<string | undefined> {
  if (n.node_type === CONCEPT_TYPE || n.node_type === PERSON_TYPE) return undefined;
  const owner = string(n.properties["owner"]);
  if (owner) {
    const name = await nameOf(ctx, owner);
    return name ? `${flat(name)}'s` : undefined;
  }
  const { nodes, edges } = await b.reader.neighbors(n.ref_id, { node_types: [PERSON_TYPE], limit: 10 });
  for (const e of edges) {
    const out = e.source === n.ref_id;
    if (out ? !e.edge_type.endsWith("_BY") : e.edge_type !== "STARTED") continue;
    const person = nodes.find((p) => p.ref_id === (out ? e.target : e.source));
    const name = string(person?.properties["name"]);
    if (!name || name === person!.properties["actor"]) continue; // an id is no name
    return `${e.edge_type.toLowerCase().replace(/_/g, " ")}${out ? "" : " by"} ${flat(name)}`;
  }
  return undefined;
}

async function itemOf(b: GraphBackend, ctx: Ctx, n: WalkOutput["nodes"][number], whose: string | undefined): Promise<PickedItem> {
  const p = n.properties;
  const schema = await b.schemas.schema(n.node_type).catch(() => null);
  const title = cut(flat(nodeTitle(p, schema?.title_key) || n.name || n.ref_id), PICKED.textMax);
  const name = string(p["name"]);
  const text = string(p[schema?.description_key || "description"]);
  // Rewritten as the days pass: in a past job's case it says what came after that job.
  const use = n.node_type === "StrutApp" && !ctx.trial?.cut ? string(p[PICKED.use]) : undefined;
  // A job says when it was last worked on (epoch seconds); any other node when it last changed.
  const used = typeof p["last_used_at"] === "number" ? p["last_used_at"] * 1000 : undefined;
  const at = used ?? n.updated_at ?? n.created_at;
  const docs = n.node_type === CONCEPT_TYPE ? string(p["docs"]) : undefined;
  return {
    ref_id: n.ref_id,
    node_type: n.node_type,
    title,
    ...(name && flat(name) !== title ? { name: cut(flat(name), PICKED.textMax) } : {}),
    ...(text && flat(text) !== title ? { text: cut(flat(text), PICKED.textMax) } : {}),
    ...(use ? { use: cut(flat(use), PICKED.textMax) } : {}),
    ...(whose ? { whose } : {}),
    ...(at ? { at } : {}),
    ...(docs ? { docs } : {}),
  };
}

/**
 * Picks for one message. Undefined with nothing to judge by: no message and
 * no file, or no decision model in reach and none named. Throws what the
 * caller logs; it holds nobody past `maxMs` but for what is not its own to
 * bound, so the caller races it too. `spent` is filled as it goes.
 */
export async function pickMemory(cfg: PickInput, ctx: Ctx, root: PickRoot, seen: ReadonlySet<string>, spent: PickSpent): Promise<Picked | undefined> {
  const until = Date.now() + cfg.maxMs;
  const left = () => until - Date.now();
  const message = cfg.message?.trim() ?? "";
  const files = Array.isArray(cfg.attachments) ? cfg.attachments.length : cfg.attachments && !ctx.agentTool ? (ctx.attachments?.length ?? 0) : 0;
  if (!message && !files) return undefined;
  const opts = { secrets: ctx.services.secrets, ...stepAuth(ctx) };
  const em =
    cfg.model || cfg.provider
      ? await resolveEvaluationModel({ ...opts, model: cfg.model, provider: cfg.provider, fallback: { model: bootEnv()["STRUT_LLM_MODEL"], provider: bootEnv()["STRUT_LLM_PROVIDER"] } })
      : await defaultDecisionModel(opts);
  if (!em) return undefined;
  spent.model = em;

  const b = await graphCtx(ctx);
  const [who, shown] = await Promise.all([
    asking(b, ctx),
    attachedFiles(ctx.services.artifacts, ctx.runId, cfg.attachments, ctx.agentTool ? [] : ctx.attachments).then((f) => decisionParts(f, em.media)),
  ]);
  const stop = new AbortController();
  const ask = modelEvaluate(em.model, { parts: shown.parts, abortSignal: stop.signal });
  const evaluate: Evaluate = async (q) => {
    const r = await ask(q);
    spent.calls++;
    spent.usage = addUsage(spent.usage, r.usage);
    return r;
  };
  const walked = await runWalk(
    {
      goal: message ? gist(message, PICKED.goalMax) : "What the attached files show",
      ...(who.name ? { asker: who.name } : {}),
      start: [root.ref_id, ...(who.ref_id ? [who.ref_id] : [])],
      ...(message ? { query: gist(message, PICKED.queryMax) } : {}),
      exclude_node_type: NOT_OFFERED,
      maxHops: cfg.maxHops,
      maxNodes: cfg.maxNodes + 1, // the root may be kept, and is no line
      threshold: 0.7,
      maxMs: Math.max(1, Math.floor(left() * PICKED.walkShare)),
    },
    // Its hops are not run events here: a node a hop kept is listed, not opened.
    { reader: b.reader, evaluate, ctx: { ...ctx, emit: undefined } as unknown as StepContext },
  ).finally(() => stop.abort());

  const shipped = new Set((accessedNodesOf(walked) ?? []).filter((n) => n.seeded).map((n) => n.ref_id));
  // The root lists the pages under it already: one is worth more only for
  // its text, and one strut or a package ships there says how to write under it.
  const listed = new Set(root.listed);
  const nodes = walked.nodes.filter((n) => n.ref_id !== root.ref_id && !(shipped.has(n.ref_id) && listed.has(n.name))).slice(0, cfg.maxNodes);
  const pages = nodes.filter((n) => n.node_type === CONCEPT_TYPE).slice(0, cfg.inline);
  const [items, reads] = await Promise.all([
    Promise.all(nodes.map(async (n) => itemOf(b, ctx, n, await soon(whoseIs(b, ctx, n), left())))),
    Promise.all(pages.map((n) => soon(graphGet.run(graphGet.input.parse({ ref_id: n.ref_id }), ctx) as Promise<unknown>, left()))),
  ]);
  const opened: AccessedNode[] = [];
  const inlined = new Set<string>();
  for (const [k, read] of reads.entries()) {
    const docs = string((read as { properties?: { docs?: unknown } } | undefined)?.properties?.docs);
    if (!docs) continue;
    items.find((i) => i.ref_id === pages[k]!.ref_id)!.docs = docs;
    inlined.add(pages[k]!.ref_id);
    opened.push(...(accessedNodesOf(read) ?? []));
  }
  const shows = items.filter((i) => inlined.has(i.ref_id) || !(i.node_type === CONCEPT_TYPE && listed.has(i.title)));
  return {
    ...renderPicked(shows, inlined, seen),
    whole: renderPicked(shows, inlined, new Set()),
    opened,
    kept: walked.nodes.filter((n) => n.ref_id !== root.ref_id).map(({ ref_id, node_type, name, relevance }) => ({ ref_id, node_type, name, relevance })),
    stopped: walked.stopped,
    hops: walked.hops.length,
  };
}
