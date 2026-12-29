import { z } from "zod";
import { defineStep, type StepContext, withAccessedNodes, type AccessedNode } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { NodeEnvelope, EdgeEnvelope, NeighborsParams, SearchParams, SearchResult } from "../../../graph/search.js";
import { decisionParts, modelEvaluate, type Evaluate, type EvalQuestion, type EvalAnswer } from "../../../evaluate.js";
import { attachedFiles, listedFileSchema } from "../../../ai/attachments.js";
import { addUsage, emptyUsage, type TokenUsage } from "../../../pricing.js";
import { resolveEvaluationModel, stepAuth } from "../../../llm.js";
import { graphCtx, errText, deriveNodeName, isoDates, timeInputs, deletedOut, seededMapFor, excludedNodeTypes } from "./_shared.js";
import { bootEnv } from "../../../env.js";
import { stepFailed } from "../../../public-call.js";

/**
 * `graph/walk` — gather context for a goal by walking the graph.
 *
 * The walk is CODE; a decision model only answers typed questions
 * (`src/evaluate.ts`). Each hop: fetch one node's neighbors (the same call
 * as graph/graph-neighbors), then ONE evaluate call asks, independently,
 *   - `relevant_c<i>` (boolean) per new neighbor: worth keeping as context?
 *   - `next` (choice) over this hop's candidates + the best of the frontier:
 *     which node to expand next, or `none`;
 *   - `sufficient` (boolean): is what's gathered enough to answer the goal?
 * Kept nodes are ordered by relevance; the output is a context bundle for
 * an `llm`/`agent` step to synthesize from. Every hop is a nested run event
 * (`<path>/NNN-hop`, `iteration` = hop): `step.start` carries the subgraph
 * the hop discovered (each candidate with the edge it arrived by, and the
 * frontier under consideration), `step.end` the verdicts (relevance + kept
 * per candidate, next, sufficient). A viewer folding those deltas — from the
 * run's SSE tail live, or from the log afterwards — can light up the walk
 * as it goes. The step's provenance marker lists the expanded + kept nodes.
 *
 * It starts from the nodes `start` names and the top hits of `query`, both
 * when both are given. `asker` names who the goal is for, in the state every
 * judgment is made against: the same goal keeps different nodes for
 * different people. `maxMs` bounds the whole walk: past it the call in
 * flight is left and what was kept is the result (`stopped: "time"`).
 *
 * `runWalk` is pure over an injected reader + decider (offline-testable);
 * `run()` wires strut's graph backend and an evaluation model (jev, or an
 * aieo-resolved language model — `resolveEvaluationModel`).
 */

/** Neighbor fetch cap per hop, as in graph/graph-neighbors (importance-sorted first). */
const NEIGHBOR_CAP = 50;
/** Seeds taken from a `query` search. */
const SEED_LIMIT = 5;
/** Options offered to `next` per hop: this hop's candidates, then the best of the frontier. */
const OPTIONS_CAP = 60;
/** With `width`: how probable an option must be as `next` to be expanded beside the one chosen. */
const BESIDE_AT = 0.05;
/** `sufficient` probability at which the walk stops. */
const SUFFICIENT_AT = 0.8;
/**
 * Plateau stop: after PLATEAU_HOPS hops in a row that kept nothing at
 * PLATEAU_AT or above, the walk ends — jev's `sufficient` can hover below
 * SUFFICIENT_AT for a whole walk. Tuned on the youtube-clip walks, which
 * still found claims at hops 7–11: two hops or a 0.9 bar cut 3–4 of 5 claims.
 */
const PLATEAU_HOPS = 3;
const PLATEAU_AT = 0.85;
const SNIPPET_MAX = 240;
/** Long string properties in the output bundle are cut here (a document body is not context, its summary is). */
export const PROPERTY_MAX = 2000;
const TEXT_KEYS = ["description", "summary", "text", "content", "body", "docs", "prompt", "message"];
/** Edge attributes shown to the decider are cut here (HAS_SOURCE.context is a JSON blob). */
const EDGE_PROPERTY_MAX = 160;
/** Edge stamps that say nothing about the relationship itself. */
const EDGE_STAMPS = new Set(["created_at", "date_added_to_graph", "is_muted", "namespace", "importance"]);

/**
 * Claims and checks are immutable: an edit writes a successor that
 * `SUPERSEDES` the old node and closes it (claims-writer.ts) — a retired
 * check keeps its `TESTS` edge, an edited claim its `ABOUT` edge. Closed
 * nodes are history, not context: offered, they cost a judgment each and
 * a `SUPERSEDES` chain costs a hop per version. They are never offered
 * (explicit `start` ids excepted); their evidence still is.
 */
function isClosed(n: NodeEnvelope): boolean {
  const p = (n.properties ?? {}) as Record<string, unknown>;
  if (n.node_type === "Check") return p["retired_at"] != null;
  if (n.node_type === "Claim") return p["belief_valid_to"] != null;
  return false;
}

/** The slice of `GraphReader` the walk needs (structural, so tests inject a fake). */
export interface WalkReader {
  getNode(ref_id: string, opts?: { include_deleted?: boolean }): Promise<NodeEnvelope | null>;
  neighbors(ref_id: string, p?: NeighborsParams): Promise<{ nodes: NodeEnvelope[]; edges: EdgeEnvelope[] }>;
  search(p: SearchParams): Promise<SearchResult>;
}

export interface WalkConfig {
  goal: string;
  /** Who the goal is for, by name. */
  asker?: string;
  start?: string[];
  query?: string;
  edge_type?: string[];
  node_type?: string[];
  /** Types never offered (a node `start` names excepted). */
  exclude_node_type?: string[];
  namespace?: string;
  /** Temporal edges: current ones unless these say otherwise (`NeighborsParams`). */
  include_ended?: boolean;
  as_of?: string | number;
  /** Deleted nodes and edges too (`NeighborsParams`). */
  include_deleted?: boolean;
  maxHops: number;
  /** How many nodes one hop expands, at once: the one chosen and the next
   *  best. A decision over their neighbors together takes about as long as
   *  one over a single node's, so a wide walk sees as much in fewer hops.
   *  Default: 1. */
  width?: number;
  maxNodes: number;
  threshold: number;
  /** The most the walk may take. Default: no limit. */
  maxMs?: number;
}

export interface WalkDeps {
  reader: WalkReader;
  evaluate: Evaluate;
  ctx?: StepContext;
  /** Where it starts, read already (`searchSeeds`, a node in hand): `start`
   *  and `query` are not read then, and the walk's time is all decisions
   *  and hops. */
  seeds?: NodeEnvelope[];
  /** What is never offered, whatever leads to it: what the caller has already. */
  skip?: (n: Pick<NodeEnvelope, "node_type" | "properties">) => boolean;
}

interface Via {
  from: string;
  edge_type: string;
  direction: "forward" | "reverse";
  /** The arriving edge's own attributes (e.g. `EVIDENCED_BY.strength`), minus graph stamps. */
  properties?: Record<string, unknown>;
}

interface Candidate {
  ref_id: string;
  node_type: string;
  name: string;
  snippet: string;
  edges: Record<string, number>;
  properties: Record<string, unknown>;
  created_at?: number;
  updated_at?: number;
  hop: number;
  via?: Via;
  relevance?: number;
  /** Evidence only: verdict + claim. Evidence sharing one is shown to the decider once (`mergeEvidence`). */
  evidenceKey?: string;
  /** Evidence folded into this one: same claim, same verdict, other runs. */
  merged?: Candidate[];
}

interface Brief {
  ref_id: string;
  node_type: string;
  name: string;
}

export interface HopRecord {
  hop: number;
  /** The node whose neighbors this hop judged; absent on hop 0 (the seeds). */
  expanded?: Brief;
  /** …and those expanded beside it (`width`). */
  beside?: Brief[];
  candidates: number;
  /** ref_ids kept this hop. */
  kept: string[];
  /** Every candidate this hop judged: its relevance and whether it was kept. */
  verdicts: Array<{ ref_id: string; relevance: number; kept: boolean }>;
  next?: Brief;
  /** ref_id → probability for `next` (plus the `none` option), when the
   *  decider reports one — jev does; a wrapped language model does not. */
  next_probabilities?: Record<string, number>;
  sufficient: number;
  /** The time ran out during this hop: nothing in it was judged. */
  cut?: true;
}

export interface WalkOutput {
  goal: string;
  nodes: Array<
    Brief & {
      relevance: number;
      hop: number;
      via?: Via;
      /** Epoch ms, when the graph has them. */
      created_at?: number;
      updated_at?: number;
      properties: Record<string, unknown>;
      merged?: Array<{ ref_id: string; name: string }>;
    }
  >;
  hops: HopRecord[];
  stopped: "sufficient" | "plateau" | "hops" | "nodes" | "exhausted" | "time";
  usage: TokenUsage;
  /** Files the decision model was given but could not take (`decisionParts`). */
  unseen?: Array<{ name: string; mediaType: string }>;
}

function snippetOf(p: Record<string, unknown>): string {
  for (const k of TEXT_KEYS) {
    const v = p[k];
    if (typeof v === "string" && v.trim()) {
      const t = v.trim().replace(/\s+/g, " ");
      return t.length > SNIPPET_MAX ? t.slice(0, SNIPPET_MAX) + "…" : t;
    }
  }
  return "";
}

function clipStrings(v: unknown): unknown {
  if (typeof v === "string") return v.length > PROPERTY_MAX ? v.slice(0, PROPERTY_MAX) + "…" : v;
  if (Array.isArray(v)) return v.map(clipStrings);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, clipStrings(x)]));
  return v;
}

function candidateOf(n: NodeEnvelope, hop: number, via?: Via): Candidate {
  const properties = (n.properties ?? {}) as Record<string, unknown>;
  return {
    ref_id: n.ref_id,
    node_type: n.node_type ?? "unknown",
    name: deriveNodeName(n, properties),
    snippet: snippetOf(properties),
    edges: n.edges ?? {},
    properties,
    ...(n.created_at ? { created_at: n.created_at } : {}),
    ...(n.updated_at ? { updated_at: n.updated_at } : {}),
    hop,
    ...(via ? { via } : {}),
  };
}

const brief = (c: Candidate): Brief => ({ ref_id: c.ref_id, node_type: c.node_type, name: c.name });
const round = (x: number) => Math.round(x * 100) / 100;
const prob = (a: EvalAnswer | undefined) => (a?.type === "boolean" ? a.probability : 0);
const chosen = (a: EvalAnswer | undefined) => (a?.type === "choice" ? a.choice : undefined);
/** Most relevant first, earlier hop breaks ties, then name. */
function byPriority(a: Candidate, b: Candidate): number {
  return (b.relevance ?? 0) - (a.relevance ?? 0) || a.hop - b.hop || a.name.localeCompare(b.name);
}

/** A temporal edge's bookkeeping (a Ladybug file's facts): what it was
 *  learned from and when it was last confirmed say nothing to the decider. */
const TEMPORAL_STAMPS = new Set(["updated_at", "last_confirmed_at", "edge_key", "created_by", "sources"]);

/** The arriving edge's attributes worth showing, strings clipped; undefined
 *  when none. A temporal edge (`last_confirmed_at` is its column alone)
 *  shows its sentence and its dates as ISO. */
function edgeProperties(p: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const temporal = p?.["last_confirmed_at"] !== undefined && p?.["last_confirmed_at"] !== null;
  const dates = temporal ? isoDates(p!) : {};
  for (const [k, v] of Object.entries(p ?? {})) {
    if (EDGE_STAMPS.has(k) || v === null || v === undefined || (temporal && TEMPORAL_STAMPS.has(k))) continue;
    if (k in dates) {
      out[k] = dates[k as keyof typeof dates];
      continue;
    }
    if (k === "deleted_at") {
      out[k] = deletedOut(v).deleted_at ?? v;
      continue;
    }
    out[k] = typeof v === "string" && v.length > EDGE_PROPERTY_MAX ? v.slice(0, EDGE_PROPERTY_MAX) + "…" : v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** An edge as the decider reads it, `from` which node when a hop expanded several. */
function viaText(v: Via, from?: string): string {
  const props = v.properties ? ` ${JSON.stringify(v.properties)}` : "";
  return `${v.edge_type} (${v.direction})${from ? ` from "${from}"` : ""}${props}`;
}

const shownAs = (c: Candidate) => ({ type: c.node_type, name: c.name, snippet: c.snippet });

/**
 * Evidence reads as its RESULT, not its claim. The verifier names every
 * Evidence node after the claim it bears on (verify.ts `writeEvidence`), so
 * a version's twenty evidence nodes would reach the decider under four
 * names. Here the label leads with the verdict (the claim's `EVIDENCED_BY`
 * strength: >0 supports, <0 refutes, absent = a planned slot) and the
 * observed result (`content`); the claim moves to the snippet. Display
 * only — the node and its properties are untouched. A candidate that did
 * not arrive over `EVIDENCED_BY` costs one filtered neighbors call.
 */
async function labelEvidence(reader: WalkReader, cands: Candidate[]): Promise<void> {
  await Promise.all(
    cands
      .filter((c) => c.node_type === "Evidence")
      .map(async (c) => {
        let strength: unknown;
        if (c.via?.edge_type === "EVIDENCED_BY") strength = c.via.properties?.["strength"];
        else {
          const r = await reader.neighbors(c.ref_id, { edge_types: ["EVIDENCED_BY"], limit: 5 });
          strength = r.edges?.find((e) => e.target === c.ref_id)?.properties?.["strength"];
        }
        const n = typeof strength === "number" ? strength : Number.NaN;
        const verdict = n > 0 ? "supports" : n < 0 ? "refutes" : "no verdict";
        const content = typeof c.properties["content"] === "string" ? c.properties["content"].trim().replace(/\s+/g, " ") : "";
        const claim = c.name;
        c.name = `${verdict}${Number.isNaN(n) ? "" : ` (${n})`}: ${content || claim}`.slice(0, SNIPPET_MAX);
        c.snippet = `claim: ${claim}`;
        c.evidenceKey = `${verdict}\u0000${claim}`;
      }),
  );
}

/**
 * One claim checked on many runs leaves near-identical Evidence (same claim,
 * same verdict, a different artifacts path in the result) that would crowd
 * the bundle and cost one judgment each. The first of each verdict + claim
 * stands for the rest: it is judged, kept and expanded; later ones — this
 * hop or any later hop — fold into its `merged` list and are never offered.
 * Returns the candidates left to judge and the folded (member → group) pairs.
 */
function mergeEvidence(cands: Candidate[], groups: Map<string, Candidate>): { cands: Candidate[]; folded: Array<[Candidate, Candidate]> } {
  const out: Candidate[] = [];
  const folded: Array<[Candidate, Candidate]> = [];
  for (const c of cands) {
    const group = c.evidenceKey ? groups.get(c.evidenceKey) : undefined;
    if (group) {
      (group.merged ??= []).push(c);
      folded.push([c, group]);
      continue;
    }
    if (c.evidenceKey) groups.set(c.evidenceKey, c);
    out.push(c);
  }
  return { cands: out, folded };
}

/** "N more like it" for a merged Evidence group, as the decider sees it. */
const similar = (c: Candidate) => (c.merged?.length ? { similar_results: c.merged.length } : {});

/** A candidate as the decider reads it: `id` is what a question calls it, `via` how it was found. */
const candidateState = (c: Candidate, id: string, via: string) => ({ id, type: c.node_type, name: c.name, via, connections: c.edges, snippet: c.snippet, ...similar(c) });

/** What the decider is asked of each candidate. */
const isRelevant = (c: Candidate, id: string, asker?: string): EvalQuestion => ({
  type: "boolean",
  instructions: `Is candidate ${id} (${c.node_type} "${c.name}") relevant context for the goal${asker ? `, asked by ${asker}` : ""} — worth including in what an assistant reads before answering it?`,
});

/** The walk's judging alone, in one call, for a caller that has every node
 *  already and opens none: how relevant each is to `goal`, in order. */
export async function judgeNodes(goal: string, nodes: readonly NodeEnvelope[], evaluate: Evaluate): Promise<number[]> {
  const candidates = nodes.map((n) => candidateOf(n, 0));
  const { answers } = await evaluate({
    state: { goal, candidates: candidates.map((c, i) => candidateState(c, `c${i}`, "seed")) },
    questions: Object.fromEntries(candidates.map((c, i) => [`relevant_c${i}`, isRelevant(c, `c${i}`)])),
  });
  return candidates.map((_, i) => prob(answers[`relevant_c${i}`]));
}

/** The top `limit` nodes a search for the walk's `query` finds. */
export async function searchSeeds(cfg: Pick<WalkConfig, "query" | "node_type" | "exclude_node_type" | "namespace" | "include_deleted">, reader: Pick<WalkReader, "search">, limit = SEED_LIMIT): Promise<NodeEnvelope[]> {
  const q = cfg.query?.trim();
  if (!q) return [];
  const r = await reader.search({
    q,
    types: cfg.node_type?.length ? cfg.node_type : undefined,
    namespace: cfg.namespace,
    // Left out by the search, not after it: a busy app's runs alone fill any page.
    ...(cfg.exclude_node_type?.length ? { exclude_types: cfg.exclude_node_type } : {}),
    limit,
    include_edge_counts: true,
    facts: false, // a walk starts from nodes
    ...(cfg.include_deleted ? { include_deleted: true } : {}),
  });
  return r.nodes.filter((n) => !isClosed(n));
}

/** Where the walk starts: the nodes `start` names, then the top hits of
 *  `query` that are not among them; or the caller's `seeds`. */
async function seedCandidates(cfg: WalkConfig, { reader, seeds }: Pick<WalkDeps, "reader" | "seeds">): Promise<Candidate[]> {
  if (!seeds && !cfg.start?.length && !cfg.query?.trim()) throw new Error("needs `start` (ref_ids) or `query`");
  const named = async () => Promise.all((cfg.start ?? []).map((ref_id) => reader.getNode(ref_id, cfg.include_deleted ? { include_deleted: true } : undefined)));
  const found =
    seeds ??
    (
      await Promise.all([
        named(),
        // A search that fails takes nothing from the nodes that were named.
        searchSeeds(cfg, reader).catch((e): NodeEnvelope[] => {
          if (!cfg.start?.length) throw e;
          console.warn("[graph/walk] the search for its query failed:", e instanceof Error ? e.message : e);
          return [];
        }),
      ])
    ).flat();
  const out = new Map<string, Candidate>();
  for (const n of found) if (n && !out.has(n.ref_id)) out.set(n.ref_id, candidateOf(n, 0));
  return [...out.values()];
}

/** One node's neighbors as candidates — the graph/graph-neighbors shape
 *  (direction, first edge wins on parallel edges, self-loops skipped). */
async function neighborsOf(reader: WalkReader, current: Candidate, filters: NeighborsParams, hop: number): Promise<Candidate[]> {
  const data = await reader.neighbors(current.ref_id, filters);
  const nodes = new Map<string, NodeEnvelope>();
  for (const n of data.nodes ?? []) if (n.ref_id !== current.ref_id) nodes.set(n.ref_id, n);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of data.edges ?? []) {
    const direction: Via["direction"] = e.source === current.ref_id ? "forward" : "reverse";
    const ref_id = direction === "forward" ? e.target : e.source;
    if (ref_id === current.ref_id || seen.has(ref_id)) continue;
    const n = nodes.get(ref_id);
    if (!n || isClosed(n)) continue;
    seen.add(ref_id);
    const properties = edgeProperties(e.properties);
    out.push(candidateOf(n, hop, { from: current.ref_id, edge_type: e.edge_type, direction, ...(properties ? { properties } : {}) }));
    if (out.length >= NEIGHBOR_CAP) break;
  }
  return out;
}

/** What a wait past the walk's time throws, inside `runWalk` alone. */
const OUT_OF_TIME = Symbol("out of time");

/** What a hop's options are expanded in, the one chosen first: then the most
 *  probable as `next`, where the decider says, and the most relevant. */
function toExpand(next: Candidate, options: Map<string, Candidate>, answer: EvalAnswer | undefined, cfg: WalkConfig): Candidate[] {
  const p = (answer?.type === "choice" && answer.probabilities) || {};
  const beside = [...options]
    .filter(([k, c]) => c !== next && ((p[k] ?? 0) >= BESIDE_AT || (c.relevance ?? 0) >= cfg.threshold))
    .sort(([j, a], [k, b]) => (p[k] ?? 0) - (p[j] ?? 0) || byPriority(a, b))
    .map(([, c]) => c);
  return [next, ...beside].slice(0, cfg.width ?? 1);
}

/** Several lists as one, a node once, a turn each so that a long list does
 *  not crowd out the others. */
function interleave(lists: Candidate[][]): Candidate[] {
  const out = new Map<string, Candidate>();
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i] && !out.has(l[i]!.ref_id)) out.set(l[i]!.ref_id, l[i]!);
  return [...out.values()];
}

/** Holds each wait to one deadline. What is still running past it is left:
 *  its result, or its failure, goes nowhere. */
function clock(maxMs: number | undefined): { within<T>(p: () => Promise<T>): Promise<T>; stop(): void } {
  if (maxMs === undefined) return { within: (p) => p(), stop: () => {} };
  const until = Date.now() + maxMs;
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(OUT_OF_TIME), maxMs);
  });
  over.catch(() => {});
  return {
    within: (p) => (Date.now() >= until ? Promise.reject(OUT_OF_TIME) : Promise.race([p(), over])),
    stop: () => clearTimeout(timer),
  };
}

export async function runWalk(cfg: WalkConfig, deps: WalkDeps): Promise<WalkOutput> {
  const time = clock(cfg.maxMs);
  try {
    return await walkWithin(cfg, deps, time.within);
  } finally {
    time.stop();
  }
}

async function walkWithin(cfg: WalkConfig, deps: WalkDeps, within: <T>(p: () => Promise<T>) => Promise<T>): Promise<WalkOutput> {
  const { reader, evaluate, ctx } = deps;
  const filters: NeighborsParams = {
    edge_types: cfg.edge_type?.length ? cfg.edge_type : undefined,
    node_types: cfg.node_type?.length ? cfg.node_type : undefined,
    exclude_node_types: [...excludedNodeTypes(cfg.node_type), ...(cfg.exclude_node_type ?? [])],
    limit: NEIGHBOR_CAP,
    namespace: cfg.namespace,
    include_edge_counts: true,
    ...(cfg.include_ended ? { include_ended: true } : {}),
    ...(cfg.as_of !== undefined ? { as_of: cfg.as_of } : {}),
    ...(cfg.include_deleted ? { include_deleted: true } : {}),
  };
  // Same cast as the agent step's per-tool emit: the runner stamps ts/runId.
  const emit = ctx?.emit && ctx.path ? (ctx.emit as unknown as (e: Record<string, unknown>) => Promise<void>) : undefined;

  const seen = new Set<string>(); // every node ever discovered — offered once
  const frontier = new Map<string, Candidate>(); // discovered, not yet expanded
  const kept = new Map<string, Candidate>();
  const expanded: Candidate[] = [];
  const hops: HopRecord[] = [];
  const asker = cfg.asker?.trim();
  const evidenceGroups = new Map<string, Candidate>();
  let usage = emptyUsage();

  /** Label, mark seen, and fold repeated Evidence: what's left is this hop's to judge. */
  const discover = async (all: Candidate[]) => {
    const found = deps.skip ? all.filter((c) => !deps.skip!(c)) : all;
    await labelEvidence(reader, found);
    for (const c of found) seen.add(c.ref_id);
    return mergeEvidence(found, evidenceGroups);
  };
  let candidates: Candidate[] = [];
  let folded: Array<[Candidate, Candidate]> = [];
  let current: Candidate[] = []; // what this hop's candidates are the neighbors of
  const from = () => (current.length ? { expanded: brief(current[0]!), ...(current.length > 1 ? { beside: current.slice(1).map(brief) } : {}) } : {});
  let stopped: WalkOutput["stopped"] | undefined;
  let flatHops = 0; // consecutive hops that kept nothing at PLATEAU_AT
  try {
    ({ cands: candidates, folded } = await within(async () => discover(await seedCandidates(cfg, deps))));
  } catch (e) {
    if (e !== OUT_OF_TIME) throw e;
    stopped = "time";
  }

  for (let hop = 0; !stopped; hop++) {
    if (candidates.length === 0 && frontier.size === 0) {
      stopped = "exhausted";
      break;
    }
    await ctx?.control?.checkpoint();
    const path = `${ctx?.path ?? "walk"}/${String(hop + 1).padStart(3, "0")}-hop`;
    const startedAt = Date.now();
    let judged = false;
    // Options for `next`: this hop's candidates (c<i>), then the frontier's best (f<i>).
    const shown = [...frontier.values()].sort(byPriority).slice(0, Math.max(0, OPTIONS_CAP - candidates.length));
    const options = new Map<string, Candidate>();
    candidates.forEach((c, i) => options.set(`c${i}`, c));
    shown.forEach((f, i) => options.set(`f${i}`, f));
    // The subgraph this hop discovered: nodes + the edge each arrived by, and
    // the frontier being considered. Verdicts follow on step.end.
    await emit?.({
      type: "step.start",
      path,
      stepType: "walk:hop",
      iteration: hop,
      input: {
        hop,
        expanded: null,
        ...from(),
        candidates: [
          ...candidates.map((c) => ({ ...brief(c), ...(c.via ? { via: c.via } : {}) })),
          ...folded.map(([m, g]) => ({ ...brief(m), ...(m.via ? { via: m.via } : {}), merged_into: g.ref_id })),
        ],
        frontier: shown.map((f) => ({ ref_id: f.ref_id, relevance: round(f.relevance ?? 0) })),
      },
    });
    try {
      const state = {
        goal: cfg.goal,
        ...(asker ? { asked_by: asker } : {}),
        gathered: [...kept.values()].sort(byPriority).map((k) => ({ type: k.node_type, name: k.name, snippet: k.snippet, ...similar(k) })),
        expanded: current.length > 1 ? current.map(shownAs) : current[0] ? shownAs(current[0]) : null,
        candidates: candidates.map((c, i) => candidateState(c, `c${i}`, c.via ? viaText(c.via, current.length > 1 ? current.find((e) => e.ref_id === c.via!.from)?.name : undefined) : "seed")),
        frontier: shown.map((f, i) => ({ id: `f${i}`, type: f.node_type, name: f.name, relevance: round(f.relevance ?? 0), snippet: f.snippet })),
      };
      const questions: Record<string, EvalQuestion> = {};
      candidates.forEach((c, i) => {
        questions[`relevant_c${i}`] = isRelevant(c, `c${i}`, asker);
      });
      const criteria: Record<string, string> = {};
      for (const [k, c] of options) criteria[k] = `${c.node_type}: ${c.name}${c.via ? ` (via ${c.via.edge_type}, ${c.via.direction}${c.via.properties ? ` ${JSON.stringify(c.via.properties)}` : ""})` : ""}`;
      criteria["none"] = "no option is worth another hop";
      questions["next"] = {
        type: "choice",
        instructions: "Which node is most worth expanding next (fetching ITS neighbors) to gather more context for the goal? Pick none to stop expanding.",
        criteria,
      };
      questions["sufficient"] = {
        type: "boolean",
        instructions: "Counting the relevant candidates as gathered, is the gathered context sufficient to answer the goal well?",
      };

      const r = await within(() => evaluate({ state, questions }));
      usage = addUsage(usage, r.usage);
      const answers = r.answers as Record<string, EvalAnswer>;

      const keptNow: string[] = [];
      candidates.forEach((c, i) => {
        c.relevance = prob(answers[`relevant_c${i}`]);
        if (c.relevance >= cfg.threshold && kept.size < cfg.maxNodes) {
          kept.set(c.ref_id, c);
          keptNow.push(c.ref_id);
        }
        frontier.set(c.ref_id, c);
      });
      const sufficient = prob(answers["sufficient"]);
      const nextAnswer = answers["next"];
      const choice = chosen(nextAnswer);
      const next = choice && choice !== "none" ? options.get(choice) : undefined;
      // Option keys → ref_ids, so a viewer can heat the whole frontier, not just the winner.
      const nextProbabilities =
        nextAnswer?.type === "choice" && nextAnswer.probabilities
          ? Object.fromEntries(Object.entries(nextAnswer.probabilities).map(([k, p]) => [options.get(k)?.ref_id ?? k, round(p)]))
          : undefined;

      judged = true;
      const keptSet = new Set(keptNow);
      const record: HopRecord = {
        hop,
        ...from(),
        candidates: candidates.length,
        kept: keptNow,
        verdicts: [
          ...candidates.map((c) => ({ ref_id: c.ref_id, relevance: round(c.relevance ?? 0), kept: keptSet.has(c.ref_id) })),
          // A folded member shares its group's verdict (judged this hop or earlier).
          ...folded.map(([m, g]) => ({ ref_id: m.ref_id, relevance: round(g.relevance ?? 0), kept: kept.has(g.ref_id) })),
        ],
        ...(next ? { next: brief(next) } : {}),
        ...(nextProbabilities ? { next_probabilities: nextProbabilities } : {}),
        sufficient: round(sufficient),
      };
      hops.push(record);
      await emit?.({
        type: "step.end",
        path,
        stepType: "walk:hop",
        iteration: hop,
        output: record,
        durationMs: Date.now() - startedAt,
        // Provenance: the node this hop expanded and what it KEPT. A
        // candidate it judged and dropped was shown, not chosen.
        nodes: [
          ...current.map(brief),
          ...candidates.filter((c) => keptSet.has(c.ref_id)).map(brief),
          ...folded.filter(([, g]) => kept.has(g.ref_id)).map(([m]) => brief(m)),
        ],
      });

      if (sufficient >= SUFFICIENT_AT) {
        stopped = "sufficient";
        break;
      }
      if (kept.size >= cfg.maxNodes) {
        stopped = "nodes";
        break;
      }
      flatHops = keptNow.some((id) => (kept.get(id)!.relevance ?? 0) >= PLATEAU_AT) ? 0 : flatHops + 1;
      if (flatHops >= PLATEAU_HOPS) {
        stopped = "plateau";
        break;
      }
      if (!next) {
        stopped = "exhausted";
        break;
      }
      if (hop + 1 >= cfg.maxHops) {
        stopped = "hops";
        break;
      }
      current = toExpand(next, options, nextAnswer, cfg);
      for (const c of current) frontier.delete(c.ref_id);
      expanded.push(...current);
      const found = await within(() => Promise.all(current.map((c) => neighborsOf(reader, c, filters, hop + 1))));
      ({ cands: candidates, folded } = await within(() => discover(interleave(found.map((l) => l.filter((c) => !seen.has(c.ref_id)))).slice(0, NEIGHBOR_CAP))));
    } catch (e) {
      if (e === OUT_OF_TIME) {
        stopped = "time";
        // A hop that started and was not judged still ends: nothing kept.
        if (judged) break;
        const record: HopRecord = { hop, ...from(), candidates: candidates.length, kept: [], verdicts: [], sufficient: 0, cut: true };
        hops.push(record);
        await emit?.({ type: "step.end", path, stepType: "walk:hop", iteration: hop, output: record, durationMs: Date.now() - startedAt, nodes: current.map(brief) });
        break;
      }
      await emit?.({ type: "step.error", path, stepType: "walk:hop", iteration: hop, error: { message: (e as Error).message } });
      throw e;
    }
  }

  const nodes: WalkOutput["nodes"] = [...kept.values()].sort(byPriority).map((c) => ({
    ...brief(c),
    relevance: round(c.relevance ?? 0),
    hop: c.hop,
    ...(c.via ? { via: c.via } : {}),
    ...(c.created_at ? { created_at: c.created_at } : {}),
    ...(c.updated_at ? { updated_at: c.updated_at } : {}),
    properties: clipStrings(c.properties) as Record<string, unknown>,
    ...(c.merged?.length ? { merged: c.merged.map((m) => ({ ref_id: m.ref_id, name: m.name })) } : {}),
  }));
  const out: WalkOutput = { goal: cfg.goal, nodes, hops, stopped: stopped!, usage };
  const rawProvenance = [...expanded.map(brief), ...nodes, ...[...kept.values()].flatMap((k) => (k.merged ?? []).map(brief))];
  const seeded = await seededMapFor(deps.ctx as StepContext<StrutCapabilities> | undefined, rawProvenance.filter((c) => c.node_type === "Concept").map((c) => c.ref_id));
  const provenance: AccessedNode[] = rawProvenance.map((c) => ({
    ref_id: c.ref_id,
    node_type: c.node_type,
    name: c.name,
    ...(seeded.get(c.ref_id) ?? {}),
  }));
  return withAccessedNodes(out, provenance);
}

/** The step's input — also the source of the `graph_walk` chat tool's fields (src/ai/walk-tool.ts). */
export const walkInput = z.object({
  goal: z.string().describe("what the gathered context is for — the question an LLM should be able to answer from it; every decision is judged against this"),
  asker: z.string().optional().describe("who the goal is for, by name: every decision is judged for them, so the same goal keeps different nodes for different people"),
  start: z.array(z.string()).optional().describe("ref_ids to start from (from graph_graph_search / graph_graph_get)"),
  query: z.string().optional().describe("start from the top hits of a graph search for this text; with `start`, from both"),
  edge_type: z.array(z.string()).optional().describe('only hop along these edge types, e.g. ["VERSION_OF", "USES_STEP"]'),
  node_type: z.array(z.string()).optional().describe('only visit these node types, e.g. ["StrutStep", "Concept"]'),
  namespace: z.string().optional().describe("the one namespace to walk (seed search, hops and edge counts); default: every one this caller may read"),
  exclude_domains: z.array(z.string()).optional().describe('domains to leave out, e.g. ["strut"] to skip strut\'s own runs and workflows; only narrows what this caller may read'),
  ...timeInputs,
  maxHops: z.number().int().positive().default(12).describe("decision rounds; each round judges one node's neighbors and expands at most one"),
  maxNodes: z.number().int().positive().default(25).describe("stop once this many nodes are kept"),
  threshold: z.number().min(0).max(1).default(0.7).describe("minimum relevance probability for a node to be kept in the bundle"),
  maxMs: z.number().int().positive().optional().describe('the most the walk may take, in milliseconds: past it, it returns what it kept (`stopped: "time"`). Default: no limit'),
  attachments: z
    .union([z.boolean(), z.array(listedFileSchema)])
    .default(true)
    .describe(
      "files the decision model SEES beside the goal at every hop, as the agent step's `attachments`: `true` the files the run was launched with (a screenshot a person attached), `false` none, a LIST exactly those files of the run. Images as images, text and Word documents as their text; one the model cannot take is left out and named in the output's `unseen`",
    ),
  provider: z
    .string()
    .optional()
    .describe("anthropic | openai | google | openrouter | xai | maple | numes | tokenfactory | tinker — usually omitted (inferred from `model`; not used for jev)"),
  model: z
    .string()
    .optional()
    .meta({
      description:
        "the decision model. 'google/gemini-decision-2' (Gemini Decision) is the default where Google can answer (its key, or the deployment's LLM gateway); " +
        "'jev' is TypeSafe's (TYPESAFE_AI_API_KEY), the default otherwise when that key is set — both fast, with calibrated probabilities; " +
        "otherwise any language model as in the llm step — a small fast one is ideal (e.g. 'haiku')",
      suggest: "llm-models",
    }),
});

const EXAMPLE = `- id: gather
  type: graph/walk
  config:
    goal: "Why did the nightly deliver workflow start failing last week?"
    query: "nightly deliver"
    maxHops: 8
    maxNodes: 15
    # model: omitted = google/gemini-decision-2 where Google can answer; or jev, haiku, …
- id: answer
  type: llm
  config:
    prompt: "Context:\\n{{ gather.nodes }}\\n\\nQuestion: {{ gather.goal }}"`;

export default defineStep({
  type: "graph/walk",
  description:
    "Walk the knowledge graph to GATHER CONTEXT for a goal. Seeds from ref_ids (start), a graph search (query) or both, then hop by hop " +
    "expands one node's neighbors while a small decision model judges each neighbor's relevance (kept or not), which node to expand next, " +
    "and whether enough has been gathered. Traversal is code and the model only answers typed choice/boolean questions, so it is cheap and " +
    "bounded (maxHops decision rounds, maxNodes kept, maxMs of time). Output: { goal, nodes: [{ref_id, node_type, name, relevance, hop, via, properties}] " +
    "ordered by relevance, hops (the trace), stopped: sufficient|plateau|hops|nodes|exhausted|time, usage, unseen? } — hand nodes to an llm or agent step to " +
    "synthesize an answer. The model also sees the files the run was launched with (`attachments`), so a screenshot steers the walk. " +
    "Each hop emits a nested run event. Needs the graph backend (NEO4J_*) and the decision model's provider key.\n\n" +
    EXAMPLE,
  graphNotes: { ladybugInputs: ["include_deleted"] },
  input: walkInput,
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    try {
      if (!cfg.start?.length && !cfg.query?.trim()) return stepFailed("graph/walk failed: needs `start` (ref_ids) or `query`");
      const b = await graphCtx(ctx, { ...(cfg.exclude_domains ? { exclude_domains: cfg.exclude_domains } : {}), ...(cfg.namespace ? { namespace: cfg.namespace } : {}) });
      // No model named: Gemini Decision where Google can answer, else jev
      // when its key is configured, else the deployment's
      // default language model (STRUT_LLM_*), as the llm step would use.
      const em = await resolveEvaluationModel({
        model: cfg.model,
        provider: cfg.provider,
        secrets: ctx?.services?.secrets,
        fallback: { model: bootEnv()["STRUT_LLM_MODEL"], provider: bootEnv()["STRUT_LLM_PROVIDER"] },
        ...stepAuth(ctx),
      });
      // The files go with every hop's question: each judgment is against the
      // goal and what the person showed.
      const files = await attachedFiles(ctx?.services?.artifacts, ctx?.runId ?? "", cfg.attachments ?? true, ctx?.agentTool ? [] : ctx?.attachments);
      const { parts, unseen } = await decisionParts(files, em.media);
      // A walk that ran out of time leaves a call in flight: it is stopped here.
      const left = new AbortController();
      const out = await runWalk(cfg, { reader: b.reader, evaluate: modelEvaluate(em.model, { parts, abortSignal: left.signal }), ctx }).finally(() => left.abort());
      return unseen.length ? Object.assign(out, { unseen }) : out;
    } catch (e) {
      return errText("graph/walk", e);
    }
  },
});
