/**
 * The read surface (`plans/jarvis-graph-compat.md` §7) — exactly what the
 * `jarvis/*` lab steps touch, ported from jarvis's own read paths so the
 * `graph/*` step twins return the same shapes:
 *
 *   - `getNode`            GET /v2/nodes/:ref_id           (`node_service.py:get_node_by_id`)
 *   - `connectionCounts`   …/connection-counts             (`node_service_v2.py:get_connection_counts`)
 *   - `edgeCounts`         `include_edge_counts` batch      (`_batch_edge_type_counts`)
 *   - `neighbors`          GET /v2/nodes/:ref_id?expand=edges&sort_by=importance (`node_helper_v2.py`)
 *   - `search`             GET /v2/nodes?q&input_q&output_q (`_search_pipeline` + fusion/boost/tiebreak)
 *   - `listSchemas`/`getSchema`   GET /v2/schema[/type]   (`schema_crud.py:get_all_schemas`, `format_single_schema`)
 *   - `registerNamespace`/`listNamespaces`  POST/GET /namespace (`namespace_service.py`)
 *
 * Everything jarvis does beyond these (radar, scratchpad, legal boosts,
 * paid-property stripping, S3 presigning, GDS) is out of scope by design.
 *
 * `GraphReader` is the INTERFACE every consumer reads through
 * (`backend.reader`: the `graph/*` steps, `GET /graph/nodes`, the walk);
 * `Neo4jReader` below is jarvis's read paths over bolt, and
 * `ladybug/reader.ts` the same surface over one Ladybug file
 * (plans/ladybug-backend.md §6, slice 3). The ranking — `fuseHits`,
 * `applyTitleBoost`, `applyUsageTiebreak`, `serializeNode` and the rest of
 * the pure helpers — is shared: an engine's retrievers hand back `Hit`s
 * and the same pipeline orders them.
 */
import type { FactTrust } from "./fact-score.js";
import { randomUUID } from "node:crypto";
import type { ManagedTransaction } from "neo4j-driver";
import { Bolt, int, txRows, type Row } from "./bolt.js";
import { isSealedNamespace, SEALED_CLAIMS_NAMESPACE } from "./claims.js";
import { NO_CUT, cutSql, refuseInReplay, type CutSql, type GraphCut } from "./cut.js";
import { EDGE_LIVE, NODE_LIVE, SCHEMA_LIVE } from "./deletion.js";
import { typeLabelOf } from "./edge-writer.js";
import { renderVectorField, type Embedder } from "./node-writer.js";
import { fromNeo4j } from "./neo4j-engine.js";
import { nodeTitle } from "./title.js";
import { worldTime } from "./world-time.js";
import type { SchemaResolver } from "./schema-resolver.js";
import { GLOBAL_VECTOR_INDEX, SEARCH_TEXT_INDEX, domainSearchTextIndex } from "./schema-seed.js";
import { HIDDEN_TYPES } from "./ladybug/registry.js";
import { OWN_CREATED_AT, PACKAGE_STAMPS, SCHEMA_CORE_PROPERTIES, THING_TYPE, getStrutSchema, vectorIndexedPairs, vectorStem } from "./strut-schemas.js";

// ── Constants (jarvis) ──────────────────────────────────────────────────────

export const RRF_K = 60;
export const RRF_WEIGHTS: Record<string, number> = { fulltext: 1.15, semantic: 1.0 };
export const DEFAULT_VECTOR_WEIGHT = 1.2;
export const VECTOR_Q_K = 50;
export const VECTOR_Q_SIM_FLOOR = 0.4;
/** MiniLM's floors on a Ladybug file's vector search (nodes and facts,
 *  `Embedder.minSimilarity` / `aloneMinSimilarity`): cosine similarity below
 *  the first is no match; when the keyword search found nothing, a match by
 *  meaning alone must reach the second, so a question the graph cannot
 *  answer finds little. Tuned on `npm run bench:memory-graph -- --embed`.
 *  Keyword hits are never floored. */
export const LADYBUG_VECTOR_MIN_SIM = 0.4;
export const LADYBUG_VECTOR_ALONE_MIN_SIM = 0.55;
export const USAGE_TIEBREAK_EPSILON = 0.02;
export const SEARCH_CANDIDATE_CAP = 5000;
export const DEFAULT_NAMESPACE = "default";
/** What a Concept BRANCH's namespace starts with (src/branches.ts): a
 *  read that names no namespace, where it would read every one (a Ladybug
 *  file's search), never reads a branch's — main does not see a branch. */
export const BRANCH_NAMESPACE_PREFIX = "branch-";
export const isBranchNamespace = (ns: unknown): boolean => typeof ns === "string" && ns.startsWith(BRANCH_NAMESPACE_PREFIX);
/** Whether the graph holds a Concept branch now (`GraphBackendBase.branches`):
 *  kept by the branches service, read where a read that names no namespace
 *  must leave `branch-*` out — and only while one is there. */
export interface BranchesHeld {
  held: boolean;
}

/** `node_visibility_helper.BLOCKED_NODE_STATUSES`. */
export const BLOCKED_NODE_STATUSES = ["halted", "paused", "stopped", "stopping", "error", "failed", "stuck"];

/** jarvis `GENERIC_NODE_PROPERTIES` — stripped from every response
 *  `properties` map, under jarvis's names (a Neo4j node) and the shared ones
 *  (a Ladybug row). (Distinct from the write-side set in strut-schemas.) */
export const RESPONSE_STRIPPED_NODE_PROPERTIES = new Set([
  "key", "search_text", "created_at",
  "Data_Bank", "namespace", "spelling_verification", "topic_lower", "ref_id", "node_key",
  "relevancy_score", "date_added_to_graph", "updated_at", "text_embeddings", "input_embeddings",
  "output_embeddings", "embeddings", "algo_page_rank", "algo_score", "algo_community_id",
  "algo_embedding", "workflow_author", "weight", "labels", "system_id", "_search_fields_used",
  "unique_source_id", "deleted_from", "deleted_until",
]);

/** jarvis `GENERIC_EDGE_PROPERTIES`. */
export const RESPONSE_STRIPPED_EDGE_PROPERTIES = new Set([
  "ref_id", "edge_text_embeddings", "edge_text", "edge_key", "weight", "unique_source_id", "algo_similarity",
  "deleted_from", "deleted_until",
]);

export { SCHEMA_CORE_PROPERTIES };
const SCHEMA_PARENT_PROPERTIES_TO_IGNORE = new Set(["type_description"]);

const LUCENE_SPECIAL = new Set('+-!(){}[]^"~*?:\\/'.split(""));

/** A typed search's semantic over-fetch (plans/semantic-search.md ruling
 *  5): the database cannot filter a vector query, so `type` is applied
 *  after the nearest-k cut. Start at `cap × start`, multiply by `growth`
 *  until `cap` survive or `k` reaches `maxK`. Constants to tune on a swarm.
 *  `exclude` and `linked` are applied after the cut too, so a search with
 *  either widens both halves — the keyword one's `limit` as `k`. */
export const TYPED_OVERFETCH = { start: 10, growth: 4, maxK: 2000 } as const;
/** The keyword half's, when the search says what to leave out
 *  (`exclude_types`): logs, where one word can match many thousands of rows
 *  before the thing it names. A read stops where the index has no more, so
 *  only a search that meets that many pays for them. */
export const EXCLUDED_OVERFETCH = { start: 10, growth: 10, maxK: 50_000 } as const;

// ── Types ───────────────────────────────────────────────────────────────────

export interface NodeEnvelope {
  ref_id: string;
  node_type: string | undefined;
  properties: Record<string, unknown>;
  name?: string;
  /** The node's title (`title.ts`): a Ladybug row's stored one, else its
   *  type's `title_key` field. Set by `envelope`. */
  title?: string;
  /** When the node was created, epoch ms (Neo4j's `date_added_to_graph`). */
  created_at?: number;
  /** When the node was last edited, epoch ms. */
  updated_at?: number;
  /** Who created the node (actor id), when recorded. */
  created_by?: string;
  /** @deprecated `created_at` under its old name, kept for a release so
   *  readers of the old envelope (hive) keep working. */
  date_added_to_graph?: number;
  weight?: number;
  score?: number;
  match_type?: string;
  /** `{EDGE_TYPE: count}` when edge counts were requested. */
  edges?: Record<string, number>;
}

export interface EdgeEnvelope {
  source: string;
  target: string;
  ref_id: string;
  edge_type: string;
  weight?: number;
  properties: Record<string, unknown>;
  /** A fact's (a temporal edge's) trust now, worked out on read (`NeighborsParams.trust`). */
  trust?: FactTrust;
}

/**
 * What one reader may see (plans/graph-memory-plan.md step 6): the
 * namespaces it may read, and the domains whose types it never sees. A
 * reader built `withScope` applies it in every query, below the tools: a
 * node outside it reads as missing, and an edge shows only when its own
 * namespace (Ladybug; a Neo4j edge has none) and both its ends are in it.
 * An empty list reads nothing.
 */
export interface ReadScope {
  /** Undefined: every namespace. */
  namespaces?: string[];
  /** Lowercase domain names (`strut`). */
  exclude_domains?: string[];
  /** A run on a Concept BRANCH (src/branches.ts): the branch's namespace.
   *  A `Concept` is read there alone, and that namespace holds nothing
   *  else — a node is seen when it is a Concept exactly when it is in it.
   *  A keyed read of a Concept in the backend's own namespace reads the
   *  branch's (`branchedNamespace`); every other type reads as before. */
  concepts?: string;
  /** A run that replays a past job: no node and no edge made after its cut
   *  (./cut.ts). */
  cut?: GraphCut;
  /** A job's run, or a trial's: no test case, and nothing a trial left (`cutSql`). */
  noTests?: boolean;
}

/** The namespace a read of ONE type asks for, under a scope whose Concepts
 *  are on a branch (`ReadScope.concepts`): a Concept asked in the backend's
 *  own namespace, `default` or none is the branch's; anything else as asked. */
export function branchedNamespace(scope: ReadScope | undefined, type: string, asked: string | undefined, own: string): string | undefined {
  if (!scope?.concepts || type.trim().toLowerCase() !== "concept") return asked;
  const ns = asked?.trim().toLowerCase();
  return !ns || ns === own || ns === DEFAULT_NAMESPACE ? scope.concepts : asked;
}

export interface SearchParams {
  q?: string;
  input_q?: string;
  output_q?: string;
  /** Node type labels (exact Neo4j labels). */
  types?: string[];
  /** Types left out, any case: their nodes take no place among the hits,
   *  however many match (`EXCLUDED_OVERFETCH`). */
  exclude_types?: string[];
  /** Domain suffixes, e.g. `["strut"]`. Validated against the registry. */
  domains?: string[];
  namespace?: string;
  limit?: number;
  skip?: number;
  include_edge_counts?: boolean;
  /** Leave out nodes whose `file` or `path` matches one of these
   *  (`excludeRegex`, `excludeClause`): a path part (`__tests__`,
   *  `src/lib/mock`) or a file-name glob (`*.test.ts`). A node with neither
   *  is never left out. */
  exclude?: string[];
  /** Keep only nodes with an edge of a type to a node of a type
   *  (`parseLinks`): `MODIFIES>File` leaving the node, `TOUCHES<PullRequest`
   *  arriving at it. A node passes with any one. */
  linked?: string[];
  /** Temporal edges that ended (or were superseded) as well as current ones.
   *  A Ladybug file only: Neo4j holds no temporal edges, and ignores it. */
  include_ended?: boolean;
  /** The temporal edges true at this time (`asOfTime`): an ISO date or epoch
   *  ms. Wins over `include_ended`. A Ladybug file only, as above. */
  as_of?: string | number;
  /** `false` leaves facts out (no fact queries run). Default: a Ladybug
   *  search finds them too. Neo4j holds none. */
  facts?: boolean;
  /** Deleted nodes and facts too, each marked `deleted_at`. A Ladybug file
   *  only: Neo4j ignores it. */
  include_deleted?: boolean;
  /** Each fact found scored for how far to trust it now (`FactTrust`,
   *  `fact-score.ts`). A Ladybug file only. */
  trust?: boolean;
}

/** One end of a fact. */
export interface FactEnd {
  ref_id: string;
  node_type: string | undefined;
  title?: string;
  /** Set when the end is deleted (an `include_deleted` read): epoch ms. */
  deleted_at?: number;
}

/**
 * A fact a search found (plans/graph-edge-search.md "Reads"): a temporal
 * edge, matched through its search row, with its sentence, both ends and
 * its clocks (epoch ms). Ranked among facts only, by its own `score`.
 */
export interface FactEnvelope {
  ref_id: string;
  /** How far to trust it now, worked out on read (`trust`). */
  trust?: FactTrust;
  edge_type: string;
  text: string;
  source: FactEnd;
  target: FactEnd;
  valid_at?: number;
  invalid_at?: number;
  expired_at?: number;
  superseded_by?: string;
  sources: string[];
  namespace?: string;
  /** Set on a deleted fact (an `include_deleted` read): epoch ms. */
  deleted_at?: number;
  score: number;
  match_type?: string;
}

export interface SearchResult {
  nodes: NodeEnvelope[];
  /** Facts, apart from the nodes; a Ladybug file only, left out when none matched. */
  facts?: FactEnvelope[];
  total: number;
  truncated: boolean;
  /** Retriever layers that failed and were skipped (jarvis logs these and
   *  carries on with the other layers — e.g. Lucene's TooManyNestedClauses
   *  when a many-word query meets the 150-property global fulltext index). */
  warnings?: string[];
}

export interface NeighborsParams {
  /** As `SearchParams`: each fact among the edges scored. A Ladybug file only. */
  trust?: boolean;
  edge_types?: string[];
  node_types?: string[];
  exclude_node_types?: string[];
  /** Only edges leaving the node (`forward`) or arriving at it (`reverse`);
   *  applied before `limit`. Default: both. */
  direction?: "forward" | "reverse";
  limit?: number;
  /** Explicit namespace pins the edge-count map to that partition. */
  namespace?: string;
  include_edge_counts?: boolean;
  /** As `SearchParams`: ended temporal edges too, or the ones true at a time. Ignored on Neo4j. */
  include_ended?: boolean;
  as_of?: string | number;
  /** As `SearchParams`: deleted nodes and edges too. Ignored on Neo4j. */
  include_deleted?: boolean;
}

/** `as_of` as epoch ms: an ISO date (a bare year or year-month is its first
 *  day, `worldTime`) or epoch ms, as a number or as digits that are not a year. Undefined when not
 *  given; anything else is `INVALID_INPUT`. */
export function asOfTime(v: string | number | undefined): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  // A date first, so a bare year ("2021") is the year, not 2021 ms.
  const ms = typeof v === "number" ? v : worldTime(v) ?? (/^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined);
  if (ms === undefined || !Number.isFinite(ms)) throw new GraphReadError("INVALID_INPUT", `as_of: ${String(v)} is not a date (an ISO date or epoch ms)`);
  return ms;
}

export interface ConnectionCount {
  edge_type: string;
  target_type: string;
  /** "out" = the node is the edge's source, "in" = its target. */
  direction: "out" | "in";
  count: number;
}

export interface SchemaEnvelope {
  [core: string]: unknown;
  type: string;
  attributes: Record<string, unknown>;
  inherited_attributes: Record<string, unknown>;
}

export interface OntologyEdge {
  edge_type: string;
  source_type: string;
  target_type: string;
}

export class GraphReadError extends Error {
  constructor(
    readonly code: "INVALID_DOMAIN" | "INVALID_NAMESPACE" | "NOT_FOUND" | "INVALID_INPUT",
    message: string,
  ) {
    super(message);
    this.name = "GraphReadError";
  }
}

// ── Pure helpers (exported for tests) ───────────────────────────────────────

export interface RouteInput {
  /** The explicit `domains` filter (lowercased suffixes). */
  domains: string[];
  /** For a typed search: each requested type → the lowercased domain its
   *  Schema's label names, or null (no domain). */
  typeDomains?: Map<string, string | null>;
  /** Every domain the graph's Schemas name (lowercased). */
  allDomains: string[];
  /** Index names the database has (`SHOW INDEXES`, read once up front). */
  existing: Set<string>;
}

/**
 * Which vector indexes a search reads: an explicit `domains` filter → those
 * domains'; a typed search → the union of the requested types' domain
 * indexes, a type with no domain (or a domain whose index is absent)
 * contributing the global index instead; neither → the global index. When
 * the global index is absent (a graph seeded without it) the domains' union
 * stands in. The domain route is what lets a typed search see a rare type:
 * `Endpoint` is a few hundred of ~40k vectors in `Domain_codeartifact`, and
 * a few hundred of ~330k globally. The keyword half reads one index over
 * every node's search text (`SEARCH_TEXT_INDEX`), its types and domains a
 * WHERE after it.
 */
export function routeIndexes(r: RouteInput): string[] {
  const domain = (d: string) => `domain_${d}_vector_index`;
  const fallback = () => (r.existing.has(GLOBAL_VECTOR_INDEX) ? [GLOBAL_VECTOR_INDEX] : r.allDomains.map(domain));
  let out: string[];
  if (r.domains.length) out = r.domains.map(domain);
  else if (r.typeDomains) {
    out = [];
    for (const d of r.typeDomains.values()) out.push(...(d && r.existing.has(domain(d)) ? [domain(d)] : fallback()));
  } else out = fallback();
  return [...new Set(out)].filter((i) => r.existing.has(i));
}

/** One Schema as `untypedOut` reads it. */
export interface UntypedRow {
  type: string;
  parent?: unknown;
  domain?: unknown;
  untyped_search?: unknown;
}

/** What an untyped search (no `type`, no `domains`) leaves out. */
export interface UntypedOut {
  /** The types that say `untyped_search: false`, or inherit it, and those
   *  the search itself leaves out (`exclude_types`). */
  types: string[];
  /** Lowercased domains all of whose types are left out: not read at all. */
  closed: string[];
  /** Lowercased domains holding a type left out beside one that is not:
   *  read, and those types dropped after the read. */
  mixed: string[];
  /** A type that stays has no domain, so only the global indexes hold its
   *  nodes. */
  undomained: boolean;
}

/**
 * The types an untyped search leaves out: each type's own
 * `untyped_search`, else its nearest ancestor's, else true (searched). Null
 * when no type is left out, so a graph with none searches as it always did.
 * The root and the wildcard hold no nodes and say nothing of the domains.
 * `exclude`: types this search leaves out too, by name, not their subtypes.
 */
export function untypedOut(rows: UntypedRow[], exclude: readonly string[] = []): UntypedOut | null {
  const excluded = new Set(exclude.map((t) => t.toLowerCase()));
  const byType = new Map(rows.map((r) => [r.type.toLowerCase(), r]));
  const searched = (r: UntypedRow): boolean => {
    let at: UntypedRow | undefined = r;
    for (let i = 0; at && i < 20; i++) {
      if (typeof at.untyped_search === "boolean") return at.untyped_search;
      at = typeof at.parent === "string" ? byType.get(at.parent.toLowerCase()) : undefined;
    }
    return true;
  };
  const types: string[] = [];
  const inDomain = new Map<string, { out: number; kept: number }>();
  let undomained = false;
  for (const r of rows) {
    if (r.type === THING_TYPE || r.type === "*") continue;
    const out = excluded.has(r.type.toLowerCase()) || !searched(r);
    if (out) types.push(r.type);
    const d = typeof r.domain === "string" && r.domain ? r.domain.toLowerCase() : null;
    if (!d) {
      if (!out) undomained = true;
      continue;
    }
    const c = inDomain.get(d) ?? { out: 0, kept: 0 };
    c[out ? "out" : "kept"]++;
    inDomain.set(d, c);
  }
  if (!types.length) return null;
  const domains = [...inDomain].sort(([a], [b]) => cmp(a, b));
  return {
    types: types.sort(cmp),
    closed: domains.filter(([, c]) => c.out && !c.kept).map(([d]) => d),
    mixed: domains.filter(([, c]) => c.out && c.kept).map(([d]) => d),
    undomained,
  };
}

/** One read of an index, the nodes an untyped search leaves out dropped
 *  after it (`untypedOut`): what stays (`hits`), how many were dropped
 *  (`leftOut`), and whether the index gave every row it was asked for
 *  (`full`: it may hold more). */
export interface PastRead<T> {
  hits: T[];
  leftOut: number;
  full: boolean;
}

/** An untyped search's read past the types it leaves out: one read at `cap`,
 *  as a search that leaves nothing out; wider (by `growth`) only when
 *  left-out nodes took places on the page and the index may hold more. So a
 *  type left out costs nothing until its nodes match. `run` reads with `k`. */
export async function readPast<T>(cap: number, run: (k: number) => Promise<PastRead<T>>, o: { growth: number; maxK: number } = TYPED_OVERFETCH): Promise<T[]> {
  for (let k = cap; ; k = Math.min(k * o.growth, o.maxK)) {
    const r = await run(k);
    if (r.hits.length >= cap || !r.leftOut || !r.full || k >= o.maxK) return r.hits;
  }
}

/** Widen `k` until `cap` hits survive the caller's filter or the ceiling
 *  is reached; `run` queries the index with the given `k`. A `run` that can
 *  tell says when the index had no more rows than it gave (`full: false`):
 *  a wider read would find the same. */
export async function overfetch<T>(cap: number, run: (k: number) => Promise<T[] | { hits: T[]; full: boolean }>, o: { start: number; growth: number; maxK: number } = TYPED_OVERFETCH): Promise<T[]> {
  let k = Math.min(cap * o.start, o.maxK);
  for (;;) {
    const r = await run(k);
    const { hits, full } = Array.isArray(r) ? { hits: r, full: true } : r;
    if (hits.length >= cap || !full || k >= o.maxK) return hits;
    k = Math.min(k * o.growth, o.maxK);
  }
}

/** Where `exclude` reads a node's path: `file` (a code graph that counts
 *  lines from 0, stakgraph's standalone server) or `path` (a code index
 *  over git, as stadeum/code-graph keeps one, with `repo`). */
export const EXCLUDE_FIELDS: readonly string[] = ["file", "path"];

/** `exclude`'s clause over `alias`, for the fields the graph has: each,
 *  when the node holds it, must not match `$exclude_re`. A node with none
 *  of them stays. Null with no field to read. */
export function excludeClause(alias: string, fields: readonly string[] = EXCLUDE_FIELDS): string | null {
  if (!fields.length) return null;
  return fields.map((f) => `(${alias}.${f} IS NULL OR NOT ${alias}.${f} =~ $exclude_re)`).join(" AND ");
}

/** `exclude` as ONE regex for Cypher's `=~` (a full match), null for none.
 *  An entry with no wildcard is a path part: it matches whole `/`-delimited
 *  segments of a path (`test` leaves out `src/test/a.ts`, never
 *  `latest.ts`); one with `*` or `?` is a glob over the file name
 *  (`*.test.ts`). Case-insensitive; everything but the wildcards is
 *  literal. */
export function excludeRegex(entries: string[]): string | null {
  const alts: string[] = [];
  for (const raw of entries) {
    const e = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!e) continue;
    const re = e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, "[^/]*").replace(/\\\?/g, "[^/]");
    alts.push(/[*?]/.test(e) ? re : `${re}(?:/.*)?`);
  }
  return alts.length ? `(?i)(?:.*/)?(?:${alts.join("|")})` : null;
}

/** One `linked` entry: an edge type, its direction (`>` leaves the result,
 *  `<` arrives at it), and the type of the node at its other end. */
export interface Link {
  edge: string;
  direction: ">" | "<";
  type: string;
}

/** `linked`'s entries, each `EDGE>Type` or `EDGE<Type`; blank ones are
 *  ignored, anything else throws. */
export function parseLinks(entries: string[]): Link[] {
  const links: Link[] = [];
  for (const raw of entries) {
    if (!raw.trim()) continue;
    const m = /^\s*([A-Za-z_]\w*)\s*([<>])\s*([A-Za-z_]\w*)\s*$/.exec(raw);
    if (!m) throw new GraphReadError("INVALID_INPUT", `linked: "${raw.trim()}" is not EDGE>Type or EDGE<Type (e.g. MODIFIES>File)`);
    links.push({ edge: m[1]!, direction: m[2] as Link["direction"], type: m[3]! });
  }
  return links;
}

/** `links` as ONE condition on the result `n`, null for none: a live edge
 *  of one of their types, in its direction, to a live node of its type.
 *  Cypher takes neither a relationship type nor a label as a parameter, so
 *  both are written into the query, backquoted. */
export function linkedClause(links: Link[], cut: CutSql = NO_CUT): string | null {
  const name = (s: string) => `\`${s.replace(/`/g, "``")}\``;
  const alts = links.map(({ edge, direction, type }) => {
    const rel = direction === ">" ? `-[e:${name(edge)}]->` : `<-[e:${name(edge)}]-`;
    return `EXISTS { MATCH (n)${rel}(x:${name(type)}) WHERE ${EDGE_LIVE("e")} AND ${NODE_LIVE("x")}${cut.edge("e")}${cut.node("x")} }`;
  });
  return alts.length ? `(${alts.join(" OR ")})` : null;
}

export function escapeLucene(value: string): string {
  let out = "";
  for (const ch of value) out += LUCENE_SPECIAL.has(ch) ? `\\${ch}` : ch;
  return out;
}

/** A word with a separator inside it: the `english` analyzer splits it, and
 *  each fragment would match on its own. */
const SPLIT_WORD = /[\p{L}\p{N}][^\p{L}\p{N}\s'_]+[\p{L}\p{N}]/u;

/** The keyword half's view of a query: a double-quoted span is a phrase,
 *  and so is a word with a separator inside it (`x-hub-signature-256`,
 *  `src/lib/x.ts`, `real-time`) — sent as words, `x-hub-signature-256`
 *  matched every function named `X` (swarm38, 2026-10-11). The rest are
 *  words. */
export function queryParts(q: string): Array<{ text: string; phrase: boolean }> {
  const parts: Array<{ text: string; phrase: boolean }> = [];
  for (const m of (q ?? "").matchAll(/"([^"]+)"|(\S+)/g)) {
    if (m[1] !== undefined) {
      const text = m[1].trim();
      if (text) parts.push({ text, phrase: true });
    } else parts.push({ text: m[2]!, phrase: SPLIT_WORD.test(m[2]!) });
  }
  return parts;
}

/** One phrase or one split word: the caller wants that string as written. */
export function isExactQuery(q: string): boolean {
  const parts = queryParts(q);
  return parts.length === 1 && parts[0]!.phrase;
}

/** `_build_fulltext_query` (gs=false): one part as-is; several → each
 *  `+`-prefixed (all required). A phrase part is quoted, a word escaped. */
export function buildFulltextQuery(q: string): string {
  const parts = queryParts(q);
  const clause = (p: { text: string; phrase: boolean }) => (p.phrase ? `"${p.text.replace(/[\\"]/g, (c) => `\\${c}`)}"` : escapeLucene(p.text));
  if (parts.length === 0) return "";
  if (parts.length === 1) return clause(parts[0]!);
  return parts.map((p) => `+${clause(p)}`).join(" ");
}

/** The keyword half at half weight for a question of four words or more;
 *  jarvis's `RRF_WEIGHTS` (keyword ahead) for anything shorter or exact.
 *  Measured on swarm38 (plans/semantic-search.md §3): under jarvis's
 *  weights any of the top ten keyword-only hits outranks the best
 *  semantic-only one, so a prompt constant whose `body` holds every word
 *  of a question ranked first; a code string (a header, an error message)
 *  is the opposite case — the semantic half has nothing to say about it. */
export const PROSE_RRF_WEIGHTS: Record<string, number> = { fulltext: 0.5, semantic: 1.0 };
export const PROSE_MIN_WORDS = 4;

export function fusionWeights(q: string): Record<string, number> {
  const words = (q ?? "").trim().split(/\s+/).filter(Boolean).length;
  return words >= PROSE_MIN_WORDS && !isExactQuery(q) ? { ...RRF_WEIGHTS, ...PROSE_RRF_WEIGHTS } : RRF_WEIGHTS;
}

/** `_search_fetch_limit`. */
export function fetchLimit(limit: number | undefined, skip: number | undefined): number {
  const requested = Math.max(limit || 20, 20);
  const offset = Math.max(skip || 0, 0);
  return Math.min(Math.max(requested + offset + 100, requested * 5), SEARCH_CANDIDATE_CAP);
}

/** Python `round()` — half to even. */
export function pyRound(x: number, digits = 0): number {
  const m = 10 ** digits;
  const v = x * m;
  const f = Math.floor(v);
  const diff = v - f;
  let r: number;
  if (diff > 0.5) r = f + 1;
  else if (diff < 0.5) r = f;
  else r = f % 2 === 0 ? f : f + 1;
  return r / m;
}

export interface Hit {
  node: HitNode;
  raw_score: number;
}
export interface HitNode {
  labels: string[];
  properties: Record<string, unknown>;
}
export interface RankedEntry {
  node: HitNode;
  sources: Set<string>;
  raw_scores: Record<string, number>;
  score: number;
  best_rank: number;
  extra: { score: number; match_type: string };
}

export function refIdOf(n: HitNode): string {
  return String(n.properties["ref_id"] ?? "");
}

/** `_rank_search_hits`: best raw score per ref_id, sorted desc. */
export function rankHits(hits: Hit[]): Hit[] {
  const best = new Map<string, Hit>();
  for (const h of hits) {
    const id = refIdOf(h.node);
    if (!id) continue;
    const cur = best.get(id);
    if (!cur || h.raw_score > cur.raw_score) best.set(id, h);
  }
  return [...best.values()].sort((a, b) => b.raw_score - a.raw_score);
}

/** String order for the ranking's tiebreaks. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `_fuse_search_hits`: weighted RRF, `(-score, best_rank, ref_id)` order,
 *  score normalized to the top entry. `weights` per source; a source it
 *  does not name (the `input_q` / `output_q` buckets) weighs
 *  `DEFAULT_VECTOR_WEIGHT`. */
export function fuseHits(fulltext: Hit[], semantic: Hit[], buckets: Record<string, Hit[]> = {}, weights: Record<string, number> = RRF_WEIGHTS): RankedEntry[] {
  const sources: Array<[string, Hit[]]> = [
    ["fulltext", rankHits(fulltext)],
    ["semantic", rankHits(semantic)],
    ...Object.entries(buckets).map(([k, v]): [string, Hit[]] => [k, rankHits(v ?? [])]),
  ];
  const fused = new Map<string, RankedEntry>();
  for (const [source, hits] of sources) {
    const weight = weights[source] ?? DEFAULT_VECTOR_WEIGHT;
    hits.forEach((hit, i) => {
      const rank = i + 1;
      const id = refIdOf(hit.node);
      let e = fused.get(id);
      if (!e) {
        e = { node: hit.node, sources: new Set(), raw_scores: {}, score: 0, best_rank: rank, extra: { score: 0, match_type: "" } };
        fused.set(id, e);
      }
      e.sources.add(source);
      e.raw_scores[source] = hit.raw_score;
      e.score += weight / (RRF_K + rank);
      e.best_rank = Math.min(e.best_rank, rank);
    });
  }
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score || a.best_rank - b.best_rank || cmp(refIdOf(a.node), refIdOf(b.node)));
  if (ranked.length === 0) return [];
  const max = ranked[0]!.score;
  for (const e of ranked) {
    e.extra = {
      score: max ? pyRound(e.score / max, 6) : 0,
      match_type: e.sources.size > 1 ? "hybrid" : [...e.sources][0]!,
    };
  }
  return ranked;
}

/** jarvis wraps every retriever in try/except and logs — a failing layer
 *  (Lucene clause explosion, a missing index, a model gap) must never sink
 *  the whole search. The wrapper pushes the message onto `warnings` and
 *  returns `empty` for that layer. */
export function retrieverLayer(warnings: string[]): <T>(name: string, fn: () => Promise<T>, empty: T) => Promise<T> {
  return async (name, fn, empty) => {
    try {
      return await fn();
    } catch (e) {
      const msg = `${name} layer error: ${(e as Error)?.message?.split("\n")[0] ?? String(e)}`;
      warnings.push(msg);
      console.warn(`[graph search] ${msg}`);
      return empty;
    }
  };
}

export function titleMatchMultiplier(qLower: string, valLower: string): number {
  if (!valLower) return 1.0;
  if (valLower === qLower) return 4.0;
  if (valLower.startsWith(qLower)) return 2.5;
  if (valLower.includes(qLower)) return 2.0;
  return 1.0;
}

/** `_apply_title_key_boost`: multiply by the title's match tier, re-sort,
 *  re-normalize. The title is the node's type's `title_key` field, else its
 *  stored one (`nodeTitle`); `titleKeyFor` resolves a node type's
 *  `title_key` (default `name`). */
export function applyTitleBoost(ranked: RankedEntry[], q: string, titleKeyFor: (type: string | undefined) => string): RankedEntry[] {
  if (!q || ranked.length === 0) return ranked;
  const ql = q.toLowerCase();
  for (const e of ranked) {
    const val = nodeTitle(e.node.properties, titleKeyFor(typeLabelOf(e.node.labels)) || "name");
    if (val) e.score *= titleMatchMultiplier(ql, val.toLowerCase());
  }
  ranked.sort((a, b) => b.score - a.score || a.best_rank - b.best_rank || cmp(refIdOf(a.node), refIdOf(b.node)));
  const max = ranked[0]!.score || 1;
  for (const e of ranked) e.extra.score = max ? pyRound(e.score / max, 6) : 0;
  return ranked;
}

/** How far above its end a lifted fact lands (`liftFactsOverEnds`). */
export const FACT_LIFT = 1e-3;

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * A fact takes its end's place when the query says more than the end's
 * title. A node that holds little more than a name matches any question
 * naming it, by its words and its meaning, about as well as a fact about it
 * does, so it would rank first though the fact is the answer. Each node hit
 * whose title holds at most half the query's words, and does not match it
 * (no title boost), lifts its best-ranked fact hit (one it is an end of) to
 * just above itself. A query that is the name, or a rewording of it
 * ("renovating the kitchen" for "Kitchen renovation"), keeps the node first.
 * Fact hits are the rows with `source_ref_id` / `target_ref_id`. Re-sorts
 * and re-normalizes, as `applyTitleBoost` does. Measured on
 * scripts/bench-memory-graph.ts with `--embed`.
 */
export function liftFactsOverEnds(ranked: RankedEntry[], q: string, titleKeyFor: (type: string | undefined) => string): RankedEntry[] {
  if (!q || ranked.length === 0) return ranked;
  const ql = q.toLowerCase();
  const qWords = wordCount(q);
  const isFact = (e: RankedEntry) => typeof e.node.properties["source_ref_id"] === "string";
  // Best fact per end: `ranked` is in score order.
  const bestFact = new Map<string, RankedEntry>();
  for (const e of ranked) {
    if (!isFact(e)) continue;
    for (const end of [e.node.properties["source_ref_id"], e.node.properties["target_ref_id"]] as string[]) if (end && !bestFact.has(end)) bestFact.set(end, e);
  }
  if (bestFact.size === 0) return ranked;
  let lifted = false;
  for (const e of ranked) {
    if (isFact(e)) continue;
    const fact = bestFact.get(refIdOf(e.node));
    if (!fact || fact.score > e.score) continue;
    const title = nodeTitle(e.node.properties, titleKeyFor(typeLabelOf(e.node.labels)) || "name");
    if (!title || wordCount(title) * 2 > qWords || titleMatchMultiplier(ql, title.toLowerCase()) > 1) continue;
    fact.score = e.score * (1 + FACT_LIFT);
    lifted = true;
  }
  if (!lifted) return ranked;
  ranked.sort((a, b) => b.score - a.score || a.best_rank - b.best_rank || cmp(refIdOf(a.node), refIdOf(b.node)));
  const max = ranked[0]!.score || 1;
  for (const e of ranked) e.extra.score = pyRound(e.score / max, 6);
  return ranked;
}

/** `_apply_usage_tiebreak`: bucket normalized score by epsilon, then
 *  usage_count_30d desc → usage_count desc → best rank → ref_id. */
export function applyUsageTiebreak(ranked: RankedEntry[], epsilon = USAGE_TIEBREAK_EPSILON): RankedEntry[] {
  const key = (e: RankedEntry) => {
    const p = e.node.properties;
    return {
      bucket: epsilon ? -pyRound(e.extra.score / epsilon) : -e.extra.score,
      u30: -(Number(p["usage_count_30d"]) || 0),
      ut: -(Number(p["usage_count"]) || 0),
      rank: e.best_rank,
      id: refIdOf(e.node),
    };
  };
  return [...ranked].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka.bucket - kb.bucket || ka.u30 - kb.u30 || ka.ut - kb.ut || ka.rank - kb.rank || cmp(ka.id, kb.id);
  });
}

/** A node read from Neo4j: every node jarvis or strut writes there carries
 *  `:Data_Bank`, stamped or not. A Ladybug row's labels are its type alone. */
const onNeo4j = (n: HitNode): boolean => n.labels.includes("Data_Bank");

/** `_serialize_node`, under the shared names: a Neo4j node is read through
 *  `fromNeo4j`, so its stamp is `created_at` and a version's own stored
 *  `created_at` its `published_at`. Any other `created_at` stored there is
 *  the type's own field (jarvis's Concept, PullRequest; an Advisor* node
 *  another writer left with no stamp at all), and the stamp keeps its
 *  jarvis name beside it. */
export function serializeNode(n: HitNode, extra?: Record<string, unknown>): NodeEnvelope {
  const type = typeLabelOf(n.labels);
  const neo4j = onNeo4j(n);
  const props = neo4j ? fromNeo4j(n.properties, type) : n.properties;
  const ownCreatedAt = neo4j && !(type && OWN_CREATED_AT[type]) && "created_at" in n.properties;
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) if (!RESPONSE_STRIPPED_NODE_PROPERTIES.has(k) || (ownCreatedAt && k === "created_at")) filtered[k] = v;
  if ("image_url" in filtered && typeof filtered["image_url"] !== "string") filtered["image_url"] = "";
  const created = Number(ownCreatedAt ? props["date_added_to_graph"] : props["created_at"]) || 0;
  const updated = Number(props["updated_at"]) || 0;
  const createdBy = typeof props["created_by"] === "string" && props["created_by"].trim() ? props["created_by"] : undefined;
  const out: NodeEnvelope = {
    ref_id: String(props["ref_id"]),
    node_type: type,
    created_at: created,
    ...(updated > 0 ? { updated_at: updated } : {}),
    ...(createdBy ? { created_by: createdBy } : {}),
    date_added_to_graph: created,
    properties: filtered,
  };
  if (props["weight"] !== null && props["weight"] !== undefined) out.weight = Number(props["weight"]);
  if (extra) Object.assign(out, extra);
  return out;
}

/** `_serialize_edge`: the edge envelope, generic stamps stripped, its
 *  creation stamp under the shared name (a Neo4j edge's
 *  `date_added_to_graph` as `created_at`) — unless the edge holds a
 *  `created_at` of its own (jarvis's Cause -[EVIDENCED_BY]->, EvalSet
 *  -[HAS_CASE]->): then each keeps its name. */
export function serializeEdge(type: string, props: Record<string, unknown>, source: string, target: string): EdgeEnvelope {
  const ownCreatedAt = "created_at" in props;
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) if (!RESPONSE_STRIPPED_EDGE_PROPERTIES.has(k)) filtered[k === "date_added_to_graph" && !ownCreatedAt ? "created_at" : k] = v;
  const out: EdgeEnvelope = { source, target, ref_id: String(props["ref_id"] ?? ""), edge_type: type, properties: filtered };
  if (props["weight"] !== null && props["weight"] !== undefined) out.weight = Number(props["weight"]);
  return out;
}

/** A node or edge not in `SEALED_CLAIMS_NAMESPACE` (`"sealed"`). */
const NOT_SEALED_NEO4J = (alias: string) => `(${alias}.namespace IS NULL OR ${alias}.namespace <> '${SEALED_CLAIMS_NAMESPACE}')`;

/** A node a reader shows: live, not muted or blocked, not in the sealed
 *  namespace, and no record strut keeps hidden (`HIDDEN_TYPES`: dictation's
 *  `Mishearing`, the one a Neo4j graph holds), as a Ladybug file's reader
 *  leaves them out. */
function visibility(alias: string): string {
  return [
    NODE_LIVE(alias),
    `NOT (${HIDDEN_TYPES.map((t) => `${alias}:\`${t}\``).join(" OR ")})`,
    `(${alias}.is_muted IS NULL OR ${alias}.is_muted <> true)`,
    `(${alias}.status IS NULL OR NOT ${alias}.status IN $blocked_statuses)`,
  ].join(" AND ");
}

/** An edge as a view draws it: its two ends and its type. */
export interface EdgeLink {
  source: string;
  target: string;
  edge_type: string;
}

/** The most edges one `edgesAmong` returns. */
export const EDGES_AMONG_MAX = 20_000;

/** An edge type spliced into a query (Cypher cannot take one as a parameter): a plain identifier, or nothing. */
export const EDGE_TYPE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** GET /v2/nodes/:ref_id's response shape for one node, with its `title`:
 *  a Ladybug row's stored one, else (a Neo4j node, or one written before
 *  titles) `name`, else jarvis's name chain.
 *  `name` is kept, the same, for callers that read it. */
export function envelope(n: HitNode): NodeEnvelope {
  const p = n.properties;
  const env = serializeNode(n);
  if (!env.created_at) delete env.created_at;
  delete env.date_added_to_graph;
  const fallback = p["name"] ?? p["episode_title"] ?? p["show_title"] ?? p["search_text"] ?? p["Data_Bank"];
  // A Ladybug row's `title` is the writer's (or the type's own, read by its
  // title_key): the title. A Neo4j node's is a field of its type's, if any.
  const stored = !onNeo4j(n) && typeof p["title"] === "string" ? p["title"].trim() : "";
  const name = stored || nodeTitle(p) || (fallback === undefined || fallback === null ? undefined : String(fallback));
  return { name, ...(name ? { title: name } : {}), ...env };
}

function asHit(r: Row): Hit {
  const n = r["n"] as HitNode;
  return { node: { labels: n.labels, properties: n.properties }, raw_score: Number(r["score"]) };
}

// ── Reader ──────────────────────────────────────────────────────────────────

export interface GraphReaderOptions {
  /** Needed for the semantic and field-scoped retrievers; without it search
   *  is fulltext-only (jarvis logs "TEXT_MODEL not loaded" and does the same). */
  embedder?: Embedder;
  /** Canonicalizes `type` filters case-insensitively (jarvis
   *  `resolve_canonical_node_types`); unresolved names are kept verbatim
   *  (they match nothing — jarvis's silent-empty behaviour). */
  resolver?: SchemaResolver;
}

/** One `namesLike` hit: what a typeahead shows. */
export interface NameHit {
  ref_id: string;
  node_type: string;
  name: string;
  description?: string;
}

/**
 * The read surface, whatever the engine. Every method answers in jarvis's
 * shapes (above); a backend's `reader` is one of these. The Neo4j reader
 * resolves types through the live Schema meta-graph and routes a search
 * through domain indexes; the Ladybug reader resolves them from the
 * file's Schema rows and reads one FTS and one HNSW index. What one engine
 * cannot answer it says so: a namespace other than `default` or a
 * `registerNamespace` on a Ladybug file is a `GraphReadError`.
 */
export interface GraphReader {
  /** Registered namespaces beyond the implicit `default`. */
  listNamespaces(): Promise<string[]>;
  /** Idempotent `POST /namespace`. */
  registerNamespace(name: string): Promise<{ namespace: string; created: boolean }>;
  /** `default` always resolves; anything else must be registered. */
  resolveNamespace(namespace: string | undefined): Promise<string>;
  /** GET /v2/nodes/:ref_id — null when absent or hidden. */
  getNode(ref_id: string, opts?: { include_deleted?: boolean }): Promise<NodeEnvelope | null>;
  /** The node of `type` under `key` — an exact lookup, never a search. */
  getNodeByKey(type: string, key: string, namespace?: string): Promise<NodeEnvelope | null>;
  /** The nodes of `type` whose name contains a fragment — the typeahead. */
  namesLike(type: string, q: string, limit?: number, namespace?: string): Promise<NameHit[]>;
  /** `(edge_type, target_type, direction) → count` around one node. */
  connectionCounts(ref_id: string, namespace?: string): Promise<ConnectionCount[]>;
  /** `{ref_id: {EDGE_TYPE: count}}` for a batch of nodes. */
  edgeCounts(ref_ids: string[], namespace: string, pinNamespace?: boolean): Promise<Record<string, Record<string, number>>>;
  /** One hop out, importance first, with the source node in `nodes`. */
  neighbors(ref_id: string, p?: NeighborsParams): Promise<{ nodes: NodeEnvelope[]; edges: EdgeEnvelope[] }>;
  /** The live edges among a set of nodes: each edge with one end in `ref_ids` and the other in `ref_ids` or `among`, once —
   *  at most `limit` (default `EDGES_AMONG_MAX`), `truncated` past it. */
  edgesAmong(ref_ids: string[], among?: string[], limit?: number): Promise<{ edges: EdgeLink[]; truncated: boolean }>;
  /** The live nodes with an `edge_type` edge INTO each of `ref_ids` (`target`): a node's parents along PARENT_OF. */
  incoming(ref_ids: string[], edge_type: string): Promise<Array<{ target: string; node: NodeEnvelope }>>;
  /** The live nodes each of `ref_ids` (`source`) has an `edge_type` edge INTO, at most `limit` rows: a tree's next level along PARENT_OF. */
  outgoing(ref_ids: string[], edge_type: string, limit?: number): Promise<Array<{ source: string; node: NodeEnvelope }>>;
  /** Hybrid search: keyword + semantic, fused, boosted, paged. */
  search(p: SearchParams): Promise<SearchResult>;
  /** Every schema, split into core keys + attributes, with the edge triples. */
  listSchemas(opts?: { domains?: string[]; includeDeleted?: boolean }): Promise<{ schemas: SchemaEnvelope[]; edges: OntologyEdge[] }>;
  /** One schema by type, case-insensitive; null when unknown. */
  getSchema(type: string): Promise<SchemaEnvelope | null>;
  /** The same reader held to a scope (`ReadScope`). */
  withScope?(scope: ReadScope): GraphReader;
}

/** The names on `:NameSpace` records' `data` lists, every record's. */
function registeredNames(rows: Array<Record<string, unknown>>): Set<string> {
  return new Set(rows.flatMap((r) => (Array.isArray(r["data"]) ? r["data"].map(String) : [])));
}

/** The read surface over bolt: the live `:Schema` meta-graph, domain
 *  routing, Lucene. */
export class Neo4jReader implements GraphReader {
  /** The run's cut, for an edge's alias too (`sc` puts it on a node's). */
  private readonly cut: CutSql;
  constructor(
    private readonly bolt: Bolt,
    private readonly opts: GraphReaderOptions = {},
    private readonly scope?: ReadScope,
  ) {
    this.cut = cutSql("neo4j", scope?.cut, scope?.noTests);
  }

  withScope(scope: ReadScope): Neo4jReader {
    return new Neo4jReader(this.bolt, this.opts, scope);
  }

  /** This reader's scope on one node alias, with its leading AND; empty
   *  when unscoped. A Neo4j edge holds no namespace, so an edge is seen
   *  when both its ends are. A domain is its `Domain_<d>` label. */
  /** A reader's scope on an alias: the default's (every namespace but
   *  `sealed`, an eval's claims), then its list's. */
  private sc(alias: string): string {
    const open = ` AND ${NOT_SEALED_NEO4J(alias)}`;
    if (!this.scope) return open;
    const domains = this.scope.exclude_domains?.length ? ` AND NONE(lbl IN labels(${alias}) WHERE lbl IN $scope_domain_labels)` : "";
    const concepts = this.scope.concepts ? ` AND (${alias}:Concept) = (coalesce(${alias}.namespace, $default_ns) = $scope_concepts)` : "";
    return `${open}${this.scope.namespaces ? ` AND coalesce(${alias}.namespace, $default_ns) IN $scope_ns` : ""}${domains}${concepts}${this.cut.node(alias)}`;
  }

  private get scParams(): Record<string, unknown> {
    if (!this.scope) return {};
    return {
      scope_ns: this.scope.namespaces ?? [],
      scope_domain_labels: (this.scope.exclude_domains ?? []).map((d) => `Domain_${d.toLowerCase()}`),
      ...(this.scope.concepts ? { scope_concepts: this.scope.concepts } : {}),
      ...this.cut.params,
      default_ns: DEFAULT_NAMESPACE,
    };
  }

  // ── domains / namespaces ────────────────────────────────────────────────

  /** Distinct lowercased domains registered by existing Schema nodes. */
  async listDomains(tx?: ManagedTransaction): Promise<string[]> {
    const rows = await this.rows(tx, `MATCH (s:Schema) WHERE s.domain IS NOT NULL RETURN DISTINCT toLower(s.domain) AS d ORDER BY d`);
    return rows.map((r) => String(r["d"]));
  }

  /** `Domain_<d>` for every domain the Schemas name: a neighbor counts
   *  when it carries one. */
  async domainLabels(tx?: ManagedTransaction): Promise<string[]> {
    return (await this.listDomains(tx)).map((d) => `Domain_${d}`);
  }

  /** Registered namespaces: the lowercased names on the `:NameSpace`
   *  record (jarvis keeps one), read across every record — a graph can hold
   *  more than one (`registerNamespace`). `default` is implicit. */
  async listNamespaces(): Promise<string[]> {
    const rows = await this.bolt.run(`MATCH (n:NameSpace) RETURN n.data AS data ORDER BY elementId(n)`);
    return [...registeredNames(rows)].filter((ns) => !isSealedNamespace(ns) && (!this.scope?.namespaces || this.scope.namespaces.includes(ns)));
  }

  /** Idempotent `POST /namespace`: append the lowercased name to the
   *  `:NameSpace` record's `data` list, creating the record on first use.
   *  Every record is write-locked, in one order, before it is read (Neo4j's
   *  `_LOCK_` idiom), so registrations at once wait for each other and none
   *  is lost. Nothing but a uniqueness constraint serializes the creation of
   *  the first record, so registrations at once on a graph with none may
   *  each make one: reads read across them, and a name goes to the first. */
  async registerNamespace(name: string): Promise<{ namespace: string; created: boolean }> {
    const ns = String(name).toLowerCase();
    if (!ns) throw new GraphReadError("INVALID_INPUT", "namespace is required");
    if (isSealedNamespace(ns)) throw new GraphReadError("INVALID_INPUT", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved`);
    if (this.scope?.cut) return refuseInReplay();
    return this.bolt.write(async (tx) => {
      const rows = await txRows(
        tx,
        `MATCH (n:NameSpace) WITH n ORDER BY elementId(n) SET n._LOCK_ = true REMOVE n._LOCK_ RETURN elementId(n) AS id, n.data AS data`,
      );
      if (registeredNames(rows).has(ns)) return { namespace: ns, created: false };
      const first = rows[0];
      if (!first) await tx.run(`CREATE (:NameSpace {ref_id: $ref_id, data: [$ns]})`, { ref_id: randomUUID(), ns });
      else {
        const data = Array.isArray(first["data"]) ? (first["data"] as unknown[]).map(String) : [];
        await tx.run(`MATCH (n:NameSpace) WHERE elementId(n) = $id SET n.data = $data`, { id: first["id"], data: [...data, ns] });
      }
      return { namespace: ns, created: true };
    });
  }

  /** `NameSpaceHelper.get_request_namespace`: `default` always resolves;
   *  anything else must be registered. `SEALED_CLAIMS_NAMESPACE` is always refused. */
  async resolveNamespace(namespace: string | undefined): Promise<string> {
    const ns = namespace ?? this.bolt.namespace;
    if (isSealedNamespace(ns)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    // Lenient on the implicit partition only: agents write "DEFAULT" (jarvis
    // would 400 that); everything else must be registered, exactly as-is.
    if (ns.toLowerCase() === DEFAULT_NAMESPACE) return DEFAULT_NAMESPACE;
    const known = await this.listNamespaces();
    if (!known.includes(ns.toLowerCase())) throw new GraphReadError("INVALID_NAMESPACE", `namespace ${ns} is not registered`);
    return ns;
  }

  // ── nodes ───────────────────────────────────────────────────────────────

  /** GET /v2/nodes/:ref_id — `{name, node_type, ref_id, properties, weight?}`
   *  or null when absent/hidden. */
  async getNode(ref_id: string): Promise<NodeEnvelope | null> {
    const rows = await this.bolt.run(
      `MATCH (n:Data_Bank {ref_id: $ref_id}) WHERE ${visibility("n")}${this.sc("n")} RETURN n LIMIT 1`,
      { ref_id, blocked_statuses: BLOCKED_NODE_STATUSES, ...this.scParams },
    );
    return rows.length === 0 ? null : envelope(rows[0]!["n"] as HitNode);
  }

  /** The node of `type` under this `key` (stored as `node_key`) in a
   *  namespace (default: the backend's) — an exact lookup, never a search.
   *  Same envelope as `getNode`; null when absent/hidden. `type` is a
   *  resolved schema type. */
  async getNodeByKey(type: string, key: string, namespace?: string): Promise<NodeEnvelope | null> {
    if (isSealedNamespace(namespace)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    // On the type's own label, whose node_key index finds it: on
    // `Data_Bank`, which has none, this read every node in the graph.
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(type)) return null;
    const rows = await this.bolt.run(
      `MATCH (n:\`${type}\` {node_key: $node_key})
       WHERE coalesce(n.namespace, $default_ns) = $ns AND ${visibility("n")}${this.sc("n")}
       RETURN n LIMIT 1`,
      { node_key: key, type, ns: branchedNamespace(this.scope, type, namespace, this.bolt.namespace) ?? this.bolt.namespace, blocked_statuses: BLOCKED_NODE_STATUSES, ...this.scParams, default_ns: DEFAULT_NAMESPACE },
    );
    return rows.length === 0 ? null : envelope(rows[0]!["n"] as HitNode);
  }

  /** The nodes of `type` whose NAME contains a typed fragment, case-insensitive
   *  — names starting with it first, then the rest, alphabetical, at most
   *  `limit` (1–50). The Run popover's typeahead for an input a step resolves
   *  by name (`GET /graph/names`; web/src/run-inputs.ts). Not a search: a
   *  fragment is not a word, so the fulltext index (whole words, then fuzzy)
   *  answers "Med" with "Medical" and never "Medicine". An exact lookup is
   *  `getNodeByKey`. Same visibility as every read; the backend's namespace
   *  unless one is given. */
  async namesLike(type: string, q: string, limit = 8, namespace?: string): Promise<NameHit[]> {
    if (isSealedNamespace(namespace)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    const frag = q.trim().toLowerCase();
    if (!frag || !type.trim()) return [];
    const cap = Math.min(50, Math.max(1, Math.floor(Number(limit) || 8)));
    const rows = await this.bolt.run(
      `MATCH (n:Data_Bank)
       WHERE $type IN labels(n) AND n.name IS NOT NULL AND toLower(toString(n.name)) CONTAINS $frag
         AND coalesce(n.namespace, $default_ns) = $ns AND ${visibility("n")}${this.sc("n")}
       RETURN n.ref_id AS ref_id, toString(n.name) AS name, n.description AS description
       ORDER BY CASE WHEN toLower(toString(n.name)) STARTS WITH $frag THEN 0 ELSE 1 END, toLower(toString(n.name))
       LIMIT ${cap}`,
      { type: type.trim(), frag, ns: branchedNamespace(this.scope, type, namespace, this.bolt.namespace) ?? this.bolt.namespace, blocked_statuses: BLOCKED_NODE_STATUSES, ...this.scParams, default_ns: DEFAULT_NAMESPACE },
    );
    return rows.map((r) => ({
      ref_id: String(r["ref_id"]),
      node_type: type.trim(),
      name: String(r["name"]),
      ...(typeof r["description"] === "string" && r["description"] ? { description: r["description"] as string } : {}),
    }));
  }

  /** GET …/connection-counts: `(edge_type, target_type, direction) → count`,
   *  scoped to the node's own namespace unless one is given. Jarvis counts
   *  both directions as one; the direction is ours, so a reader can tell a
   *  node's parent from its children. */
  async connectionCounts(ref_id: string, namespace?: string): Promise<ConnectionCount[]> {
    if (isSealedNamespace(namespace)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    let ns = namespace;
    if (!ns) {
      const r = await this.bolt.run(`MATCH (n:Data_Bank {ref_id: $ref_id}) RETURN n.namespace AS ns LIMIT 1`, { ref_id });
      ns = (r[0]?.["ns"] as string | null | undefined) || DEFAULT_NAMESPACE;
    }
    if (isSealedNamespace(ns)) return [];
    const visible = await this.domainLabels();
    const rows = await this.bolt.run(
      `MATCH (n:Data_Bank {ref_id: $ref_id})-[r]-(m)
       WHERE coalesce(n.namespace, $default_ns) = $namespace AND ${EDGE_LIVE("r")} AND ${NODE_LIVE("m")}
         AND coalesce(m.namespace, $default_ns) = $namespace${this.sc("n")}${this.sc("m")}${this.cut.edge("r")}
         ${visible.length ? "AND ANY(lbl IN labels(m) WHERE lbl IN $visible_labels)" : ""}
       RETURN type(r) AS edge_type, labels(m) AS m_labels, startNode(r) = n AS out, count(*) AS cnt`,
      { ref_id, namespace: ns, visible_labels: visible, ...this.scParams, default_ns: DEFAULT_NAMESPACE },
    );
    const bucket = new Map<string, ConnectionCount>();
    for (const r of rows) {
      const target = typeLabelOf(r["m_labels"] as string[]);
      if (!target) continue;
      const direction = r["out"] ? "out" : "in";
      const key = `${r["edge_type"]}|${target}|${direction}`;
      const cur = bucket.get(key) ?? { edge_type: String(r["edge_type"]), target_type: target, direction, count: 0 };
      cur.count += Number(r["cnt"]);
      bucket.set(key, cur);
    }
    return [...bucket.values()].sort(
      (a, b) => b.count - a.count || cmp(a.edge_type, b.edge_type) || cmp(a.target_type, b.target_type) || cmp(a.direction, b.direction),
    );
  }

  /** `_batch_edge_type_counts`: `{ref_id: {EDGE_TYPE: count}}`. */
  async edgeCounts(ref_ids: string[], namespace: string, pinNamespace = false, tx?: ManagedTransaction): Promise<Record<string, Record<string, number>>> {
    if (ref_ids.length === 0) return {};
    if (isSealedNamespace(namespace)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    const visible = await this.domainLabels(tx);
    const nsCond = pinNamespace
      ? "coalesce(n.namespace, $default_ns) = $namespace AND coalesce(m.namespace, $default_ns) = $namespace"
      : "coalesce(m.namespace, $default_ns) = coalesce(n.namespace, $default_ns)";
    const rows = await this.rows(
      tx,
      `MATCH (n:Data_Bank)-[r]-(m)
       WHERE n.ref_id IN $ref_ids AND ${nsCond} AND ${EDGE_LIVE("r")} AND ${NODE_LIVE("m")}${this.sc("n")}${this.sc("m")}${this.cut.edge("r")}
         ${visible.length ? "AND ANY(lbl IN labels(m) WHERE lbl IN $visible_labels)" : ""}
       RETURN n.ref_id AS ref_id, type(r) AS edge_type, count(*) AS cnt`,
      { ref_ids, namespace, visible_labels: visible, ...this.scParams, default_ns: DEFAULT_NAMESPACE },
    );
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) (out[String(r["ref_id"])] ??= {})[String(r["edge_type"])] = Number(r["cnt"]);
    return out;
  }

  /**
   * GET /v2/nodes/:ref_id?expand=edges&sort_by=importance&limit=…
   * (`node_helper_v2.get_node_edges`, importance branch): 1-hop, ordered by
   * `r.importance` desc before LIMIT, filtered by edge/node type, excluding
   * node types case-insensitively. Returns `{nodes, edges}` with the source
   * node included in `nodes`, like jarvis.
   */
  async neighbors(ref_id: string, p: NeighborsParams = {}): Promise<{ nodes: NodeEnvelope[]; edges: EdgeEnvelope[] }> {
    if (isSealedNamespace(p.namespace)) throw new GraphReadError("INVALID_NAMESPACE", `namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    // A deleted source shows nothing, though its soft delete may have kept its edges.
    const where = [NODE_LIVE("source"), visibility("node"), EDGE_LIVE("r") + this.sc("source") + this.sc("node") + this.cut.edge("r")];
    const params: Record<string, unknown> = { ref_id, blocked_statuses: BLOCKED_NODE_STATUSES, ...this.scParams };
    if (p.node_types?.length) {
      params["imp_node_types"] = (await this.canonicalTypes(p.node_types)).map((n) => n.replace(/[-+/>]/g, ""));
      where.push("any(lbl IN labels(node) WHERE lbl IN $imp_node_types)");
    }
    if (p.exclude_node_types?.length) {
      params["exclude_node_types"] = p.exclude_node_types.map((n) => n.toLowerCase());
      where.push("NONE(lbl IN labels(node) WHERE toLower(lbl) IN $exclude_node_types)");
    }
    if (p.edge_types?.length) {
      params["imp_edge_types"] = p.edge_types.map((e) => e.replace(/[<>]/g, ""));
      where.push("type(r) IN $imp_edge_types");
    }
    if (p.direction) where.push(`${p.direction === "forward" ? "startNode(r)" : "endNode(r)"} = source`);
    const limit = p.limit && p.limit > 0 ? `LIMIT $imp_limit` : "";
    if (limit) params["imp_limit"] = int(p.limit!);
    const rows = await this.bolt.run(
      `MATCH (source:Data_Bank {ref_id: $ref_id})-[r]-(node)
       WHERE ${where.join(" AND ")}
       WITH source, r, node
       ORDER BY coalesce(toFloat(r.importance), 0) DESC
       ${limit}
       WITH source, collect(DISTINCT node) AS endNodes,
            collect({type: type(r), props: properties(r), src: startNode(r).ref_id, tgt: endNode(r).ref_id}) AS rels
       RETURN endNodes + [source] AS nodes, rels`,
      params,
    );
    if (rows.length === 0) return { nodes: [], edges: [] };
    const nodes: NodeEnvelope[] = [];
    const seen = new Set<string>();
    for (const n of rows[0]!["nodes"] as HitNode[]) {
      const id = refIdOf(n);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      nodes.push(serializeNode(n));
    }
    const edges: EdgeEnvelope[] = [];
    const seenEdges = new Set<string>();
    for (const e of rows[0]!["rels"] as Array<{ type: string; props: Record<string, unknown>; src: string; tgt: string }>) {
      const id = String(e.props["ref_id"] ?? `${e.src}|${e.type}|${e.tgt}`);
      if (seenEdges.has(id)) continue;
      seenEdges.add(id);
      edges.push(serializeEdge(e.type, e.props, e.src, e.tgt));
    }
    if (p.include_edge_counts && nodes.length) {
      const ns = p.namespace ?? this.bolt.namespace;
      const counts = await this.edgeCounts(nodes.map((n) => n.ref_id), ns, Boolean(p.namespace));
      for (const n of nodes) n.edges = counts[n.ref_id] ?? {};
    }
    return { nodes, edges };
  }

  /**
   * `GraphReader.edgesAmong`: anchored on `ref_ids`, so a hub costs its own
   * degree and nothing more; an edge between two of them is found from both
   * ends and kept once.
   */
  async edgesAmong(ref_ids: string[], among: string[] = [], limit = EDGES_AMONG_MAX): Promise<{ edges: EdgeLink[]; truncated: boolean }> {
    if (ref_ids.length === 0) return { edges: [], truncated: false };
    const rows = await this.bolt.run(
      `MATCH (a:Data_Bank) WHERE a.ref_id IN $ids AND ${NODE_LIVE("a")}${this.sc("a")}
       MATCH (a)-[r]-(b:Data_Bank) WHERE b.ref_id IN $within AND a <> b AND ${EDGE_LIVE("r")} AND ${NODE_LIVE("b")}${this.sc("b")}${this.cut.edge("r")}
       WITH DISTINCT startNode(r).ref_id AS source, type(r) AS edge_type, endNode(r).ref_id AS target
       RETURN source, edge_type, target LIMIT $cap`,
      { ids: ref_ids, within: [...new Set([...ref_ids, ...among])], cap: int(limit + 1), ...this.scParams },
    );
    const edges = rows.slice(0, limit).map((r) => ({ source: String(r["source"]), target: String(r["target"]), edge_type: String(r["edge_type"]) }));
    return { edges, truncated: rows.length > limit };
  }

  /** `GraphReader.incoming`. */
  async incoming(ref_ids: string[], edge_type: string): Promise<Array<{ target: string; node: NodeEnvelope }>> {
    if (ref_ids.length === 0 || !EDGE_TYPE_NAME.test(edge_type)) return [];
    const rows = await this.bolt.run(
      `MATCH (c:Data_Bank) WHERE c.ref_id IN $ids${this.sc("c")}
       MATCH (p:Data_Bank)-[r:\`${edge_type}\`]->(c) WHERE ${EDGE_LIVE("r")} AND ${NODE_LIVE("p")}${this.sc("p")}${this.cut.edge("r")}
       RETURN c.ref_id AS target, p AS node`,
      { ids: ref_ids, ...this.scParams },
    );
    return rows.map((r) => ({ target: String(r["target"]), node: serializeNode(r["node"] as HitNode) }));
  }

  /** `GraphReader.outgoing`. */
  async outgoing(ref_ids: string[], edge_type: string, limit = EDGES_AMONG_MAX): Promise<Array<{ source: string; node: NodeEnvelope }>> {
    if (ref_ids.length === 0 || !EDGE_TYPE_NAME.test(edge_type)) return [];
    const rows = await this.bolt.run(
      `MATCH (p:Data_Bank) WHERE p.ref_id IN $ids AND ${NODE_LIVE("p")}${this.sc("p")}
       MATCH (p)-[r:\`${edge_type}\`]->(c:Data_Bank) WHERE ${EDGE_LIVE("r")} AND ${NODE_LIVE("c")}${this.sc("c")}${this.cut.edge("r")}
       RETURN p.ref_id AS source, c AS node LIMIT $cap`,
      { ids: ref_ids, cap: int(limit), ...this.scParams },
    );
    return rows.map((r) => ({ source: String(r["source"]), node: serializeNode(r["node"] as HitNode) }));
  }

  // ── search ──────────────────────────────────────────────────────────────

  /** GET /v2/nodes?q&input_q&output_q… — hybrid search, ported faithfully. */
  async search(p: SearchParams): Promise<SearchResult> {
    const q = (p.q ?? "").trim();
    const vectorQueries: Record<string, string> = {};
    if (p.input_q?.trim()) vectorQueries["input"] = p.input_q.trim();
    if (p.output_q?.trim()) vectorQueries["output"] = p.output_q.trim();
    if (!q && Object.keys(vectorQueries).length === 0) return { nodes: [], total: 0, truncated: false };

    const namespace = await this.resolveNamespace(p.namespace);
    const limit = p.limit ?? 10;
    const skip = p.skip ?? 0;
    const domains = (p.domains ?? []).map((d) => d.toLowerCase()).filter(Boolean);

    const excluded = (p.exclude_types ?? []).map((t) => t.toLowerCase()).filter(Boolean);
    const asked = p.types?.length ? await this.canonicalTypes(p.types) : undefined;
    const types = asked?.filter((t) => !excluded.includes(t.toLowerCase()));
    if (asked && !types!.length) return { nodes: [], total: 0, truncated: false };
    const links = parseLinks(p.linked ?? []);
    for (const l of links) l.type = (await this.canonicalTypes([l.type]))[0] ?? l.type;
    // Each retriever runs as its own auto-commit statement (like jarvis's
    // per-query sessions): a failing layer must not poison the others, which
    // it would inside one managed transaction.
    const tx: ManagedTransaction | undefined = undefined;
    {
      const allDomains = await this.listDomains(tx);
      for (const d of domains) if (!allDomains.includes(d)) throw new GraphReadError("INVALID_DOMAIN", `unknown domain ${d}`);

      // Index existence is read once, up front. The keyword half reads ONE
      // index, over every node's search text (`SEARCH_TEXT_INDEX`,
      // schema-seed.ts).
      const indexRows = await this.rows(tx, `SHOW INDEXES YIELD name, state RETURN name, state`);
      const existing = new Set(indexRows.map((r) => String(r["name"])));
      const online = new Set(indexRows.filter((r) => r["state"] === "ONLINE").map((r) => String(r["name"])));

      // Filter: namespace + visibility + optional type list.
      // On a branch its Concepts are in the branch's namespace (`sc` keeps
      // only those, and only Concepts there).
      const clauses = [this.scope?.concepts ? `n.namespace IN [$namespace, $scope_concepts]` : `n.namespace = $namespace`, visibility("n") + this.sc("n")];
      const base: Record<string, unknown> = { namespace, blocked_statuses: BLOCKED_NODE_STATUSES, ...this.scParams };
      if (types?.length) {
        clauses.push(`ANY(t IN $node_types WHERE t IN labels(n))`);
        base["node_types"] = types;
      }
      // An untyped search leaves out the types that say `untyped_search:
      // false` (`untypedOut`). The global indexes hold their nodes too, so
      // when a domain all of whose types are left out can be skipped, it
      // reads each other domain's index instead, as when the global index is
      // absent. Where their nodes are read anyway (a domain that mixes them
      // with types that stay, or the global index, read when no domain can
      // be skipped, a domain the search needs has no index online yet, or a
      // type that stays has no domain), they are dropped after the read
      // (`leaveOut`), and the read widens only when they took places on the
      // page (`readPast`).
      const out = !types?.length && !domains.length ? untypedOut(await this.schemaRows(tx), excluded) : null;
      const outRoute = (name: (d: string) => string): { indexes: string[]; dropped: boolean } | null => {
        if (!out?.closed.length) return null;
        const closed = new Set(out.closed);
        const indexes = allDomains.filter((d) => !closed.has(d)).map(name);
        return !out.undomained && indexes.every((i) => online.has(i)) ? { indexes, dropped: out.mixed.length > 0 } : null;
      };
      if (out) base["untyped_out"] = out.types;
      const leaveOut = out ? `CASE WHEN ANY(t IN $untyped_out WHERE t IN labels(n)) THEN null ELSE n END` : "n";
      // `exclude`: one regex over `file` and `path`, on the rows an index
      // call returned (never a scan); a node with neither stays.
      const excludeRe = excludeRegex(p.exclude ?? []);
      if (excludeRe) {
        clauses.push(excludeClause("n")!);
        base["exclude_re"] = excludeRe;
      }
      // `linked`: an EXISTS per entry, on the same rows.
      const linked = linkedClause(links, this.cut);
      if (linked) clauses.push(linked);
      // In a domain asked for, `exclude_types` is a WHERE on the same rows.
      const excludedIn = excluded.length > 0 && domains.length > 0;
      if (excludedIn) {
        clauses.push(`NONE(l IN labels(n) WHERE toLower(l) IN $exclude_types)`);
        base["exclude_types"] = excluded;
      }
      // A scope is a WHERE on the index's rows too.
      const postFilter = Boolean(excludeRe || linked || this.scope || excludedIn);
      const ftReach = excluded.length ? EXCLUDED_OVERFETCH : TYPED_OVERFETCH;
      const cap = fetchLimit(limit, skip);

      // An explicit `domains` filter is a WHERE on the domain labels.
      if (domains.length) {
        clauses.push(`ANY(l IN labels(n) WHERE l IN $domain_labels)`);
        base["domain_labels"] = domains.map((d) => `Domain_${d}`);
      }
      const filter = clauses.join(" AND ");

      // Index routing — `routeIndexes` above; a typed search routes through
      // the types' domain vector indexes. The keyword half reads the
      // search-text index (none on a graph never seeded), its type and domain
      // filters a WHERE after the index's limit, like the vector half's.
      const typeDomains = types?.length ? await this.typeDomains(types) : undefined;
      const ftOut = outRoute(domainSearchTextIndex);
      const ftIndexes = ftOut ? ftOut.indexes : existing.has(SEARCH_TEXT_INDEX) ? [SEARCH_TEXT_INDEX] : [];
      const ftFiltered = postFilter || Boolean(types?.length || domains.length);
      const ftLeaves = Boolean(out && (!ftOut || ftOut.dropped));
      const vecOut = outRoute((d) => `domain_${d}_vector_index`);
      const vecIndexes = vecOut ? vecOut.indexes : routeIndexes({ domains, typeDomains, allDomains, existing });
      const vecLeaves = Boolean(out && (!vecOut || vecOut.dropped));

      let fulltext: Hit[] = [];
      let semantic: Hit[] = [];
      let ftTruncated = false;
      let semTruncated = false;
      const warnings: string[] = [];
      const layer = retrieverLayer(warnings);

      /** Each index's rows, the left-out nodes (null `n`) dropped and counted. */
      const read = async (indexes: string[], k: number, cypher: (index: string) => [string, Record<string, unknown>]): Promise<PastRead<Hit>> => {
        const all: Hit[] = [];
        let leftOut = 0;
        let full = false;
        for (const index of indexes) {
          const rows = await this.rows(tx, ...cypher(index));
          if (rows.length >= k) full = true;
          for (const r of rows) {
            if (r["n"] == null) leftOut++;
            else all.push(asHit(r));
          }
        }
        return { hits: indexes.length > 1 ? rankHits(all) : all, leftOut, full };
      };
      const runFulltext = (indexes: string[], lucene: string, k: number): Promise<PastRead<Hit>> =>
        read(indexes, k, (index) => [
          `CALL db.index.fulltext.queryNodes($index, $q_lucene, $fulltext_options) YIELD node AS n, score WHERE ${filter} RETURN ${leaveOut} AS n, score`,
          { ...base, index, q_lucene: lucene, fulltext_options: { limit: int(k) } },
        ]);

      if (q && ftIndexes.length) {
        fulltext = await layer("fulltext", async () => {
          // `exclude` and `linked` (and over the search-text index, `type`
          // and `domains`) are a WHERE after the index's limit, so they widen
          // the limit the way a typed vector query widens k.
          const query = (lucene: string) =>
            ftFiltered
              ? overfetch(cap, async (k) => (await runFulltext(ftIndexes, lucene, k)).hits, ftReach)
              : ftLeaves
                ? readPast(cap, (k) => runFulltext(ftIndexes, lucene, k), ftReach)
                : runFulltext(ftIndexes, lucene, cap).then((r) => r.hits);
          let hits = await query(buildFulltextQuery(q));
          // Fuzzy fallback on zero hits (no gs operators → always eligible),
          // except for an exact query: its fragments ORed back together are
          // the noise the phrase left out.
          if (hits.length === 0 && !isExactQuery(q)) hits = await query(`${q}~`);
          return hits;
        }, []);
        if (fulltext.length >= cap) ftTruncated = true;
      }

      const runVector = (indexes: string[], k: number, embedding: number[]): Promise<PastRead<Hit>> =>
        read(indexes, k, (index) => [
          `CALL db.index.vector.queryNodes($index, $k, $embedding) YIELD node AS n, score WHERE ${filter} RETURN ${leaveOut} AS n, score`,
          { ...base, index, k: int(k), embedding },
        ]);

      if (q && this.opts.embedder && vecIndexes.length) {
        semantic = await layer("semantic", async () => {
          const [embedding] = await this.opts.embedder!.embed([q]);
          // `type`, `exclude` and `linked` are a WHERE after the nearest-k
          // cut (the database cannot filter a vector query), so a filtered
          // search asks for more and widens until `cap` survive — the
          // query embedded once.
          if (types?.length || postFilter) return overfetch(cap, async (k) => (await runVector(vecIndexes, k, embedding!)).hits);
          if (vecLeaves) return readPast(cap, (k) => runVector(vecIndexes, k, embedding!));
          return (await runVector(vecIndexes, cap, embedding!)).hits;
        }, []);
        if (semantic.length >= cap) semTruncated = true;
      }

      // Schema-driven `?<stem>_q=` retrievers: per-label index, k=50, floor 0.4.
      const buckets: Record<string, Hit[]> = {};
      if (Object.keys(vectorQueries).length && this.opts.embedder) {
        const stemLabels = new Map<string, string[]>();
        for (const { type, prop } of await this.vectorIndexedPairsLive(tx)) {
          const s = vectorStem(prop);
          stemLabels.set(s, [...(stemLabels.get(s) ?? []), type]);
        }
        for (const [stem, text] of Object.entries(vectorQueries)) {
          const labels = stemLabels.get(stem) ?? [];
          if (labels.length === 0) continue;
          buckets[stem] = await layer(`${stem}_q`, async () => {
            const [emb] = await this.opts.embedder!.embed([text]);
            const all: Hit[] = [];
            for (const lbl of labels) {
              const idx = `${lbl.toLowerCase()}_${stem}_vector_index`;
              if (!existing.has(idx)) continue; // migration may not have run yet
              for (const h of (await runVector([idx], VECTOR_Q_K, emb!)).hits) {
                if (h.raw_score >= VECTOR_Q_SIM_FLOOR) all.push(h);
              }
            }
            return rankHits(all);
          }, []);
        }
      }

      let ranked = fuseHits(fulltext, semantic, buckets, fusionWeights(q));
      const titleKeys = new Map<string, string>();
      const titleKeyFor = (t: string | undefined) => (t ? titleKeys.get(t) ?? "name" : "name");
      for (const t of new Set(ranked.map((e) => typeLabelOf(e.node.labels)).filter((t): t is string => !!t))) {
        const strut = getStrutSchema(t);
        if (strut) titleKeys.set(t, strut.title_key);
        else {
          const r = await this.rows(tx, `MATCH (s:Schema) WHERE toLower(s.type) = toLower($t) RETURN s.title_key AS k LIMIT 1`, { t });
          if (typeof r[0]?.["k"] === "string") titleKeys.set(t, r[0]["k"] as string);
        }
      }
      ranked = applyTitleBoost(ranked, q, titleKeyFor);
      ranked = applyUsageTiebreak(ranked);

      const total = ranked.length;
      const page = ranked.slice(skip, skip + limit);
      const nodes = page.map((e) => serializeNode(e.node, { score: e.extra.score, match_type: e.extra.match_type }));
      if (p.include_edge_counts && nodes.length) {
        const counts = await this.edgeCounts(nodes.map((n) => n.ref_id), namespace, Boolean(p.namespace), tx);
        for (const n of nodes) n.edges = counts[n.ref_id] ?? {};
      }
      return { nodes, total, truncated: ftTruncated || semTruncated, ...(warnings.length ? { warnings } : {}) };
    }
  }

  /** `(label, property)` pairs declaring `vector_index`, from live Schema
   *  nodes (jarvis's discovery) — falls back to the Strut registry so a
   *  strut-only DB needs no extra read. */
  private async vectorIndexedPairsLive(tx?: ManagedTransaction): Promise<Array<{ type: string; prop: string }>> {
    const rows = await this.rows(tx, `MATCH (s:Schema) WHERE s.vector_index IS NOT NULL AND (s.is_deleted IS NULL OR s.is_deleted = false) RETURN s.type AS t, s.vector_index AS v`);
    const out: Array<{ type: string; prop: string }> = [];
    for (const r of rows) for (const prop of (r["v"] as string[]) ?? []) out.push({ type: String(r["t"]), prop });
    return out.length ? out : vectorIndexedPairs();
  }

  // ── ontology ────────────────────────────────────────────────────────────

  /**
   * GET /v2/schema (`get_all_schemas`, non-concise): every live schema with
   * ancestor-merged properties split into core keys + `attributes`, parent
   * attributes moved to `inherited_attributes`; plus `edges` (all Schema→
   * Schema relationships, CHILD_OF included) as concise triples. Optional
   * `domains` filter keeps wildcard endpoints.
   */
  async listSchemas(opts: { domains?: string[]; includeDeleted?: boolean } = {}): Promise<{ schemas: SchemaEnvelope[]; edges: OntologyEdge[] }> {
    const rows = await this.bolt.run(
      `MATCH (n:Schema) ${opts.includeDeleted ? "" : `WHERE ${SCHEMA_LIVE("n")}`}
       OPTIONAL MATCH path = (n)-[:CHILD_OF*1..]->(ancestor:Schema)
       OPTIONAL MATCH (n)-[r]->(m:Schema)
       ${opts.includeDeleted ? "" : "WHERE r IS NULL OR (r.is_deleted IS NULL OR r.is_deleted = false)"}
       RETURN n, [node IN nodes(path) WHERE node <> n | node] AS ancestors, r, m`,
    );
    const byRef = new Map<string, Record<string, unknown>>();
    const edges: OntologyEdge[] = [];
    const seenEdges = new Set<string>();
    for (const r of rows) {
      const n = r["n"] as HitNode;
      const ref = String(n.properties["ref_id"]);
      if (!byRef.has(ref)) {
        const merged: Record<string, unknown> = { ...n.properties };
        for (const a of (r["ancestors"] as HitNode[] | null) ?? []) {
          for (const [k, v] of Object.entries(a.properties)) {
            if (k in merged || SCHEMA_PARENT_PROPERTIES_TO_IGNORE.has(k)) continue;
            merged[k] = v;
          }
        }
        byRef.set(ref, merged);
      }
      const rel = r["r"] as { type: string; properties: Record<string, unknown> } | null;
      const m = r["m"] as HitNode | null;
      if (rel && m) {
        const id = String(rel.properties["ref_id"] ?? `${ref}|${rel.type}|${m.properties["ref_id"]}`);
        if (!seenEdges.has(id)) {
          seenEdges.add(id);
          edges.push({ edge_type: rel.type, source_type: String(n.properties["type"]), target_type: String(m.properties["type"]) });
        }
      }
    }
    let schemas: SchemaEnvelope[] = [];
    for (const merged of byRef.values()) {
      if (merged["type"] === "*") continue;
      schemas.push(splitSchema(merged));
    }
    schemas = inheritedAttributes(schemas);
    let outEdges = edges;
    if (opts.domains) {
      const wanted = new Set(opts.domains.map((d) => d.toLowerCase()));
      schemas = schemas.filter((s) => wanted.has(String(s["domain"] ?? "").toLowerCase()));
      const surviving = new Set(schemas.map((s) => s.type));
      const ok = (t: string) => t === "*" || surviving.has(t);
      outEdges = edges.filter((e) => ok(e.source_type) && ok(e.target_type));
    }
    return { schemas, edges: outEdges };
  }

  /** GET /v2/schema/:type (`format_single_schema`): ancestor-merged
   *  `attributes` (own + inherited) plus an `inherited_attributes` view.
   *  Case-insensitive except `Thing`. */
  async getSchema(type: string): Promise<SchemaEnvelope | null> {
    const rows = await this.bolt.run(
      `MATCH (n:Schema) WHERE ${type === "Thing" ? "n.type = $t" : "toLower(n.type) = toLower($t)"}
       OPTIONAL MATCH path = (n)-[:CHILD_OF*1..]->(ancestor:Schema)
       RETURN n, [node IN nodes(path) WHERE node <> n | node] AS ancestors LIMIT 1`,
      { t: type },
    );
    if (rows.length === 0) return null;
    const n = rows[0]!["n"] as HitNode;
    const merged: Record<string, unknown> = { ...n.properties };
    for (const a of (rows[0]!["ancestors"] as HitNode[] | null) ?? []) {
      for (const [k, v] of Object.entries(a.properties)) {
        if (k in merged || SCHEMA_PARENT_PROPERTIES_TO_IGNORE.has(k)) continue;
        merged[k] = v;
      }
    }
    const split = splitSchema(merged);
    const own = new Set(Object.keys(n.properties).filter((k) => !SCHEMA_CORE_PROPERTIES.has(k)));
    const inherited: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(split.attributes)) if (!own.has(k)) inherited[k] = v;
    split.inherited_attributes = inherited;
    return split;
  }

  /** Every live Schema's type, parent, domain and `untyped_search`. */
  private async schemaRows(tx?: ManagedTransaction): Promise<UntypedRow[]> {
    const rows = await this.rows(tx,
      `MATCH (s:Schema) WHERE s.type IS NOT NULL AND (s.is_deleted IS NULL OR s.is_deleted = false)
       RETURN s.type AS type, s.parent AS parent, s.domain AS domain, s.untyped_search AS untyped_search`,
    );
    return rows.map((r) => ({ type: String(r["type"]), parent: r["parent"], domain: r["domain"], untyped_search: r["untyped_search"] }));
  }

  /** Each canonical type → the lowercased domain its Schema's label names
   *  (the resolver's: null for no domain; null for every type without a
   *  resolver). */
  private async typeDomains(types: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    for (const t of types) {
      const label = this.opts.resolver ? (await this.opts.resolver.schema(t))?.domainLabels[0] : undefined;
      out.set(t, label ? label.slice("Domain_".length) : null);
    }
    return out;
  }

  /** Resolve each type name to its canonical label; unresolved kept as-is. */
  private async canonicalTypes(raw: string[]): Promise<string[]> {
    if (!this.opts.resolver) return raw;
    const out: string[] = [];
    for (const t of raw) out.push((await this.opts.resolver.resolveType(t)) ?? t);
    return out;
  }

  private rows(tx: ManagedTransaction | undefined, cypher: string, params: Record<string, unknown> = {}): Promise<Row[]> {
    return tx ? txRows(tx, cypher, params, this.bolt) : this.bolt.run(cypher, params);
  }
}

/** `_split_schema_properties`. */
export function splitSchema(merged: Record<string, unknown>): SchemaEnvelope {
  const core: Record<string, unknown> = {};
  const attributes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(merged)) if (k !== PACKAGE_STAMPS) (SCHEMA_CORE_PROPERTIES.has(k) ? core : attributes)[k] = v;
  return { ...core, type: String(merged["type"]), attributes, inherited_attributes: {} };
}

/** `_get_inherited_attributes`: keys the parent also declares move from
 *  `attributes` to `inherited_attributes`. */
export function inheritedAttributes(schemas: SchemaEnvelope[]): SchemaEnvelope[] {
  const byType = new Map(schemas.map((s) => [s.type, s]));
  return schemas.map((s) => {
    const parent = typeof s["parent"] === "string" ? byType.get(s["parent"] as string) : undefined;
    if (!parent) return { ...s, inherited_attributes: {} };
    const attrs = { ...s.attributes };
    const inherited: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parent.attributes)) {
      if (k in attrs) {
        inherited[k] = v;
        delete attrs[k];
      }
    }
    return { ...s, attributes: attrs, inherited_attributes: inherited };
  });
}
