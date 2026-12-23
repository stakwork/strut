/**
 * Who may read what (plans/graph-memory-plan.md step 6): one check under
 * every read tool. Each reader has a list, set by the host — the
 * namespaces it may read and the domains it never sees — and the backend
 * a reader is handed carries a `GraphReader` held to that list
 * (`withScope`, both readers), so a tool built on it cannot skip the check.
 *
 * The readers (`ReaderKind`):
 *   - `assistant` — the person's assistant: an agent's tool call, not
 *     AI-authored, whose run's workflow and frame's workflow are both in
 *     `assistant.workflows`, the frame sealed (B's rule, strut#385);
 *   - `builder` — the chat builder's `graph_query`, `graph_get`, `graph_walk`;
 *   - `jobs` — every other step, and `ctx.services.graph` itself;
 *   - `apps` — an app's calls (`ctx.app`), but for the own call of a page
 *     strut ships shown to a person (`AppRef.firstParty`): that page acts as
 *     its viewer, so it reads as `ui`. A run the page launched does not;
 *   - `peers` — another strut on `/graph/*`;
 *   - `ui` — a person's credential on `/graph/*`.
 *
 * Opt-in: a host that sets no `graphReaders` runs as before, every reader
 * reading everything, on both engines. Once it sets them, a reader it
 * leaves out reads nothing. A raw query (graph/query, the builder's
 * `graph_query`, `services.graph.query`) is refused unless the reader can
 * read every namespace the graph holds and has no domain filter: its rows
 * carry nothing to filter by.
 *
 * Neo4j edges hold no namespace, so there an edge is seen when both its
 * ends are; on Ladybug its own namespace must be in the list too.
 *
 * No runtime imports: the steps and the runner load this beside `graphCtx`.
 */
import type { GraphBackend } from "./backend.js";
import type { GraphTx, Params, Row } from "./engine.js";
import { CUT_PARAM, cutSql, graphCutOf, type CutSql, type GraphCut } from "./cut.js";
import { branchedNamespace, isBranchNamespace, type GraphReader, type ReadScope } from "./search.js";

/** The namespace an eval's sealed claims are kept in (src/graph/claims.ts
 *  `SEALED_CLAIMS_NAMESPACE`), kept here as text as `PAGE_CALL` is: no
 *  reader's list reads it. sealed-claims.test.ts holds the two equal. */
export const SEALED_NAMESPACE = "sealed";
const isSealedNamespace = (ns: string) => ns.trim().toLowerCase() === SEALED_NAMESPACE;

export const READER_KINDS = ["assistant", "builder", "jobs", "apps", "peers", "ui"] as const;
export type ReaderKind = (typeof READER_KINDS)[number];

/** Every namespace, in a list. */
export const ALL_NAMESPACES = "*";

/** One reader's list. `namespaces` may hold `"*"`; `default` means the
 *  backend's own namespace. */
export interface ReaderList {
  namespaces: string[];
  exclude_domains?: string[];
  /** The domains other packages keep to themselves (`PrivateDomains`,
   *  below): hidden from this reader as `exclude_domains` are. Set by the
   *  views here, never by a host, and they never turn raw queries off. */
  private_domains?: string[];
  /** Other packages' private domains this reader SEES but may not write:
   *  Knowledge's admin page (`readsPrivate`). Set by the views here alone. */
  read_only_domains?: string[];
}

/**
 * PRIVATE DOMAINS: graph domains a package keeps to itself (`private.domains`
 * in its `strut.yaml`, src/packages/format.ts). The nodes of their types are
 * read and written through strut's graph doors — the `graph/*` steps, the
 * `/graph` routes, the builder's and an app's graph tools — only by that
 * package: a step of its own (the fence hands it a view that is the
 * package's, `ownedBy`), and a step run in a workflow or an app of the
 * package (`ctx.package`). To anyone else the types are not there: every
 * typed read leaves them out, as a host's `exclude_domains` does, and a
 * write that names one, or a node of one, is refused.
 *
 * One reader sees them, read-only: strut's own Knowledge page shown to an
 * admin, in its own calls (`readsPrivate`). Its writes are refused as
 * anyone else's are.
 *
 * What it does not hold: a raw read-only query (`graph/query`), whose rows
 * carry nothing to filter by, still reads them (ruled 2026-12-10: raw
 * queries stay open). Step code strut does not ship gets a graph whose
 * typed writers are guarded the same way and whose raw writes name their
 * types (./raw-writes.ts `checkedGraph`).
 *
 * `all()` is the box's map as the last package write left it: lowercase
 * domain → the package that keeps it.
 */
export interface PrivateDomains {
  all(): ReadonlyMap<string, string>;
}

/** `StrutOptions.graphReaders` / `STRUT_HOST_CONFIG.graphReaders`. */
export type GraphReaders = Partial<Record<Exclude<ReaderKind, "assistant">, ReaderList>> & {
  assistant?: ReaderList & { workflows: string[] };
};

/** Reads nothing: a reader the host left out. */
const NOTHING: ReaderList = { namespaces: [] };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** Validate `graphReaders`. A malformed one throws (it fails the boot): read
 *  as "no lists" it would open everything it was written to close. */
export function parseGraphReaders(raw: unknown, where = "graphReaders"): GraphReaders {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where} must be an object of reader lists`);
  const out: GraphReaders = {};
  for (const [kind, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(READER_KINDS as readonly string[]).includes(kind)) throw new Error(`${where}: unknown reader "${kind}" (one of ${READER_KINDS.join(", ")})`);
    const l = v as Record<string, unknown> | null;
    const shape = kind === "assistant" ? "{ workflows: string[], namespaces: string[], exclude_domains?: string[] }" : "{ namespaces: string[], exclude_domains?: string[] }";
    if (
      !l || typeof l !== "object" || !isStrings(l["namespaces"]) ||
      (l["exclude_domains"] !== undefined && !isStrings(l["exclude_domains"])) ||
      (kind === "assistant" && !isStrings(l["workflows"]))
    ) {
      throw new Error(`${where}.${kind} must be ${shape}`);
    }
    const list: ReaderList = {
      namespaces: (l["namespaces"] as string[]).map((n) => n.trim().toLowerCase()),
      ...(l["exclude_domains"] ? { exclude_domains: (l["exclude_domains"] as string[]).map((d) => d.trim().toLowerCase()) } : {}),
    };
    if (kind === "assistant") out.assistant = { ...list, workflows: l["workflows"] as string[] };
    else out[kind as Exclude<ReaderKind, "assistant">] = list;
  }
  return out;
}

/** The list a reader gets; undefined when the host set no `graphReaders`. */
export function listFor(readers: GraphReaders | undefined, kind: ReaderKind): ReaderList | undefined {
  if (!readers) return undefined;
  return readers[kind] ?? NOTHING;
}

/** What a step context is, as a reader. */
export interface ReaderCtx {
  agentTool?: boolean;
  aiAuthored?: boolean;
  app?: { firstParty?: true; name?: string; admin?: true };
  /** Started from inside another run (`StepContext.nested`): never a page's own call. */
  nested?: true;
  workflow?: string;
  path?: string;
  frame?: { workflow: string; sealed?: boolean };
  /** The package of the frame the step runs in (`StepContext.package`): a
   *  package's workflow or app reads and writes its own private domains. */
  package?: string;
  /** The past-job case the run replays (`StepContext.trial`): its cut
   *  (./cut.ts) holds whichever graph the step opens. */
  trial?: { cut?: string; pages?: string[] };
}

/** The workflow name of one step run on its own, a page's call among them: `RUN_STEP_FLOW` (src/run-step.ts), kept
 *  here as text since this file imports nothing at runtime; scope.test.ts holds the two equal. A page's own
 *  call is that run with an app, never one started from inside another (`nested`, src/run-step.ts `pageCall`). */
export const PAGE_CALL = "__run_step__";

/** Strut's own Knowledge page (`KNOWLEDGE_APP`, src/apps/knowledge-seed.ts), as text for the same reason. */
export const KNOWLEDGE_PAGE = "strut/knowledge";

/** Knowledge's page shown to an admin, in a call of its own (as
 *  src/apps/tools.ts `knowledgeAdminPage` reads the page): it reads every
 *  package's private domains, and writes none of them. Never a run the page
 *  launches. */
export function readsPrivate(ctx: ReaderCtx | undefined): boolean {
  const run = ctx?.workflow ?? ctx?.path?.split("/")[0];
  return ctx?.app?.name === KNOWLEDGE_PAGE && ctx.app.firstParty === true && ctx.app.admin === true && run === PAGE_CALL && !ctx.nested;
}

export function readerKindOf(ctx: ReaderCtx | undefined, readers: GraphReaders | undefined): ReaderKind {
  const run = ctx?.workflow ?? ctx?.path?.split("/")[0];
  if (ctx?.app) return ctx.app.firstParty === true && run === PAGE_CALL && !ctx.nested ? "ui" : "apps";
  const listed = readers?.assistant?.workflows ?? [];
  if (
    ctx?.agentTool && !ctx.aiAuthored && run && listed.includes(run) &&
    ctx.frame?.sealed && listed.includes(ctx.frame.workflow)
  ) {
    return "assistant";
  }
  return "jobs";
}

/** What one call asks for on top of its reader's list (plans step 4): it
 *  can only narrow the list, never widen it. */
export interface Narrowing {
  exclude_domains?: string[];
  /** One namespace (a walk's): on Ladybug only, so Neo4j walks as before. */
  namespace?: string;
}

export function narrowed(list: ReaderList | undefined, n: Narrowing = {}): ReaderList | undefined {
  if (!n.exclude_domains?.length && n.namespace === undefined) return list;
  const base = list ?? { namespaces: [ALL_NAMESPACES] };
  const out: ReaderList = { ...base };
  if (n.exclude_domains?.length) out.exclude_domains = [...new Set([...(base.exclude_domains ?? []), ...n.exclude_domains.map((d) => d.trim().toLowerCase())])];
  if (n.namespace !== undefined) {
    const ns = n.namespace.trim().toLowerCase();
    out.namespaces = !isSealedNamespace(ns) && (base.namespaces.includes(ALL_NAMESPACES) || base.namespaces.includes(ns)) ? [ns] : [];
  }
  return out;
}

/** Every domain a list hides: the host's, and the packages' own. */
const hiddenDomains = (list: ReaderList): string[] => [...new Set([...(list.exclude_domains ?? []), ...(list.private_domains ?? [])])];

/** A list as the reader applies it: `default` as the backend's own
 *  namespace, `"*"` as no namespace filter. Undefined reads everything. On
 *  a Concept branch (`branch`, its namespace) the Concepts are its: a list
 *  that reads the backend's own namespace reads the branch too. In a run
 *  with a cut, nothing made after it (`cut`), whatever the list.
 *  `SEALED_NAMESPACE` is never included in any reader's list. */
function readScope(list: ReaderList | undefined, own: string, branch?: string, cut?: GraphCut): ReadScope | undefined {
  const run = { ...(branch ? { concepts: branch } : {}), ...(cut ? { cut } : {}) };
  if (!list) return branch || cut ? run : undefined;
  const all = list.namespaces.includes(ALL_NAMESPACES);
  const hide = hiddenDomains(list);
  if (all && !hide.length && !branch && !cut) return undefined;
  const namespaces = all ? undefined : [...new Set(list.namespaces.map((n) => (n === "default" ? own : n)).filter((n) => !isSealedNamespace(n)))];
  if (branch && namespaces?.includes(own)) namespaces.push(branch);
  return {
    ...(namespaces ? { namespaces } : {}),
    ...(hide.length ? { exclude_domains: hide } : {}),
    ...run,
  };
}

/** What a view and a scoped backend carry, under a symbol so the spreads
 *  that wrap a backend (`graph-writes.ts` `reportingGraph`) keep it. */
const SCOPE = Symbol.for("strut.graph.scope");
interface ScopeInfo {
  readers: GraphReaders | undefined;
  /** The backend's own reader and query, unscoped. */
  reader: GraphReader;
  query: GraphBackend["query"];
  /** The reader this view is for, when it is pinned to one (the builder). */
  kind?: ReaderKind;
  /** The list this backend is held to (a scoped backend). */
  list?: ReaderList;
  /** A run on a Concept branch (src/branches.ts): its namespace. */
  branch?: string;
  /** Whether the run is part of an eval now (`withEval`): raw queries off. */
  evalRun?: () => boolean;
  /** A run that replays a past job (`withCut`): nothing made after its cut. */
  cut?: GraphCut;
  /** The box's private domains, as its packages name them. */
  privates?: PrivateDomains;
  /** The package this view is (`ownedBy`): its own private domains are its. */
  owner?: string;
}
const infoOf = (g: unknown): ScopeInfo | undefined => (g && typeof g === "object" ? ((g as Record<symbol, unknown>)[SCOPE] as ScopeInfo | undefined) : undefined);

/** The unscoped reader behind a view, for strut's own bookkeeping (the
 *  change feed's types), never for a caller's reads. */
export function fullReaderOf(g: unknown): GraphReader | undefined {
  return infoOf(g)?.reader;
}

/** `target` carrying `from`'s reader lists, its unscoped raw query replaced
 *  by `query`: a view that keeps every list `from` is held to while it
 *  reads through a query of its own (a public tool's read-only one,
 *  src/public-tools.ts). `target` as it is when `from` carries none. */
export function carryScope<T extends object>(from: object, target: T, query: GraphBackend["query"]): T {
  const info = infoOf(from);
  return info ? ({ ...target, [SCOPE]: { ...info, query } } as T) : target;
}

/** Reads everything: the list of a branch's or a cut's view when the host set none. */
const EVERYTHING: ReaderList = { namespaces: [ALL_NAMESPACES] };

/** What a read past a scoped backend's reader holds itself to. */
export interface Bounds {
  list: ReaderList;
  /** The unscoped query, for a read that applies `list` and `cut` itself. In
   *  a run with a cut it refuses a statement that does not name the cut, so a
   *  read that forgets it is refused, never answered. */
  query: GraphBackend["query"];
  /** The cut to write into that read's statements; empty with none. */
  cut: CutSql;
  /** The unscoped query, held to nothing: what strut must know of the graph
   *  as it is (a node's type, a page's version, the ontology's rows). Its
   *  rows are never a caller's answer. */
  whole: GraphBackend["query"];
}

/** A scoped backend's bounds, for a read that applies them itself
 *  (graph/find: one type, one namespace). A branch's or a cut's view with no
 *  list is held to reading everything, and to its branch
 *  (`branchedNamespaceOf`) and its cut. */
export function boundsOf(b: object): Bounds | undefined {
  const info = infoOf(b);
  if (!info || !(info.list || info.branch || info.evalRun || info.cut)) return undefined;
  const whole = info.query;
  const query: GraphBackend["query"] = info.cut
    ? async (cypher, params) => {
        if (!cypher.includes(CUT_PARAM)) throw new CutRawQueryRefused();
        return whole(cypher, params);
      }
    : whole;
  return { list: info.list ?? EVERYTHING, query, cut: cutSql((b as GraphBackend).kind, info.cut), whole };
}

/** The cut a view is held to (`withCut`), if any. */
export const cutOf = (b: unknown): GraphCut | undefined => infoOf(b)?.cut;

/** The Concept branch a view reads and writes the Concepts of (its
 *  namespace), when it is a run's on one (`withBranch`). */
export function branchOf(b: unknown): string | undefined {
  return infoOf(b)?.branch;
}

/** The namespace a read of ONE type reads through `b` (graph/find,
 *  resolve): on a branch, a Concept asked in the backend's own namespace is
 *  the branch's (`branchedNamespace`). As asked off a branch. */
export function branchedNamespaceOf(b: object, type: string, ns: string): string {
  const branch = infoOf(b)?.branch;
  return branch ? (branchedNamespace({ concepts: branch }, type, ns, (b as { namespace: string }).namespace) ?? ns) : ns;
}

/** Whether a node of `type` in `ns` is one `b` reads, as its reader's
 *  branch rule has it: on a branch, a node is a Concept exactly when it is
 *  in the branch's namespace. Always true off a branch. */
export function onBranchSide(b: object, type: string, ns: string): boolean {
  const branch = infoOf(b)?.branch;
  return !branch || (type.trim().toLowerCase() === "concept") === (ns === branch);
}

/** Whether a list reads a namespace (`own`: the backend's, for `default`).
 *  `SEALED_NAMESPACE` is never readable by any reader list. */
export function readsNamespace(list: ReaderList, ns: string, own: string): boolean {
  if (isSealedNamespace(ns)) return false;
  return list.namespaces.some((n) => n === ALL_NAMESPACES || (n === "default" ? own : n) === ns);
}

/** Whether a list hides a type, by its schema's `Domain_<d>` labels. */
export function hidesType(list: ReaderList, domainLabels: readonly string[]): boolean {
  const hidden = new Set(hiddenDomains(list).map((d) => `domain_${d}`));
  return domainLabels.some((l) => hidden.has(l.toLowerCase()));
}

/** A refusal, as a `GraphReadError` with code `REFUSED` reads (duck-typed
 *  on `name`, as `graphErrorCode` does), with no runtime import of it. */
export class ScopeRefused extends Error {
  readonly code = "REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "GraphReadError";
  }
}

export class RawQueryRefused extends ScopeRefused {
  constructor() {
    super("raw graph queries are off for this reader: it may not read every namespace in the graph — use the typed reads (graph/graph-search, graph/graph-get, graph/graph-neighbors, graph/find)");
  }
}

/** Every namespace the graph holds: the backend's own, and the rest. */
async function graphNamespaces(reader: GraphReader, own: string): Promise<string[]> {
  return [...new Set([own, ...(await reader.listNamespaces())])];
}

/** Whether a list may run a raw query on this graph. A Concept branch's
 *  namespace (src/branches.ts) holds copies of the graph's own pages: it
 *  counts as read by a list that reads the own namespace, and against one
 *  that does not. */
export async function mayQueryRaw(list: ReaderList | undefined, reader: GraphReader, own: string, sealedHeld?: () => Promise<boolean>): Promise<boolean> {
  if (!list) return true;
  if (list.exclude_domains?.length) return false;
  if (list.namespaces.includes(ALL_NAMESPACES)) return true;
  const mine = new Set(list.namespaces.map((n) => (n === "default" ? own : n)));
  const held = await graphNamespaces(reader, own);
  if (!held.every((ns) => mine.has(ns) || (isBranchNamespace(ns) && mine.has(own)))) return false;
  // An eval's sealed claims are written, never registered: a list that does
  // not name their namespace does not cover a graph that holds them.
  return mine.has(SEALED_NAMESPACE) || held.includes(SEALED_NAMESPACE) || !(await sealedHeld?.());
}

/** Does the graph hold an eval's sealed claims? Asked only of a raw query by
 *  a reader held to a list (`mayQueryRaw`), never of anyone else's. */
export const sealedHeldBy = (b: { kind?: string }, query: GraphBackend["query"]) => async (): Promise<boolean> =>
  (await query(b.kind === "ladybug" ? `MATCH (c:Node {node_type: 'Claim', namespace: $ns}) RETURN 1 AS one LIMIT 1` : `MATCH (c:Claim {namespace: $ns}) RETURN 1 AS one LIMIT 1`, { ns: SEALED_NAMESPACE })).length > 0;

/** A run on a Concept branch reads the Concepts of its branch alone: raw
 *  rows carry nothing to hold to that. */
export class BranchRawQueryRefused extends ScopeRefused {
  constructor() {
    super("raw graph queries are off in a run on a Concept branch: its Concepts are the branch's, and a raw query would read the live tree — use the typed reads (graph/graph-search, graph/graph-get, graph/graph-neighbors, graph/find)");
  }
}

/** A run that is part of an eval (`withEval`): raw rows carry nothing to
 *  hold back an eval's sealed claims by, so it reads through typed reads. */
export class EvalRawQueryRefused extends ScopeRefused {
  constructor() {
    super("raw graph queries are off in an eval's runs (a trial, or a job that runs trials): use the typed reads (graph/graph-search, graph/graph-get, graph/graph-neighbors, graph/find)");
  }
}

/** A run that replays a past job (`withCut`): raw rows carry nothing to tell
 *  what was made after it. */
export class CutRawQueryRefused extends ScopeRefused {
  constructor() {
    super("raw graph queries are off in a test on a past job: it reads the graph as it was when that job began, and a raw query would read what was made since — use the typed reads (graph/graph-search, graph/graph-get, graph/graph-neighbors, graph/find)");
  }
}

export class CutAssertRefused extends ScopeRefused {
  constructor() {
    super("asserting a fact is off in a test on a past job: a fact is weighed against those held now, so its answer would tell what was learned since that job began, and it could end one of them. Say in your reply what you would have asserted");
  }
}

/** Throw `RawQueryRefused` when the backend's list may not run raw queries
 *  (`readQuery` and every view's `query` call it), in a run with a cut
 *  (`withCut`), on a branch, or in an eval's run (`withEval`). */
export async function assertRawQuery(b: object): Promise<void> {
  const info = infoOf(b);
  if (info?.cut) throw new CutRawQueryRefused();
  if (info?.branch) throw new BranchRawQueryRefused();
  if (info?.evalRun?.()) throw new EvalRawQueryRefused();
  if (!info?.list) return;
  const own = (b as { namespace: string }).namespace;
  if (!(await mayQueryRaw(info.list, info.reader, own, sealedHeldBy(b as GraphBackend, info.query)))) throw new RawQueryRefused();
}

/** What every view made from one keeps: the private domains, and the cut. */
const carried = (info: ScopeInfo | undefined): Pick<ScopeInfo, "privates" | "owner" | "cut"> => ({ ...(info?.privates ? { privates: info.privates } : {}), ...(info?.owner ? { owner: info.owner } : {}), ...(info?.cut ? { cut: info.cut } : {}) });

/** The private domains a caller may not see: every one but its own package's. */
function hiddenFrom(privates: PrivateDomains | undefined, owner: string | undefined): string[] {
  if (!privates) return [];
  const out: string[] = [];
  for (const [domain, pkg] of privates.all()) if (pkg !== owner) out.push(domain);
  return out.sort();
}

/** A list with the private domains its reader may not see, or (`readOnly`)
 *  may see and not write. */
function withHidden(list: ReaderList | undefined, hidden: string[], readOnly = false): ReaderList | undefined {
  return hidden.length ? { ...(list ?? { namespaces: [ALL_NAMESPACES] }), [readOnly ? "read_only_domains" : "private_domains"]: hidden } : list;
}

/** Every domain a list may not write: the hidden and the read-only. */
const unwritable = (list: ReaderList | undefined): string[] => [...(list?.private_domains ?? []), ...(list?.read_only_domains ?? [])];

/** The writer under a guard, so a view made from a guarded one wraps the
 *  writer itself and never another reader's guard. */
const UNGUARDED = Symbol.for("strut.graph.unguarded");
const unguarded = <W extends object>(w: W): W => ((w as Record<symbol, unknown>)[UNGUARDED] as W | undefined) ?? w;

/** The node writer's calls that name a type, and the ones that name a node. */
const NODE_BY_TYPE = new Set(["prepare", "prepareMany", "write", "writeMany"]);
const NODE_BY_REF = new Set(["update", "softDelete", "deleteNode", "restoreNode", "retirePlannedEvidence"]);

/**
 * `b`'s writers as a reader that may not see `hidden` holds them: a node
 * write that names a type of a hidden domain, a write to a node of one, and
 * an edge to or from one are refused before anything is written. A node is
 * read with the unscoped reader (one read per write by ref_id, and only on
 * a box that has a private domain). An edge found by its own ref_id alone
 * is not looked up: no typed read hands one out to a reader who cannot see
 * both its ends.
 */
function guardedWriters<B extends GraphBackend>(b: B, reader: GraphReader, hidden: readonly string[], privates: PrivateDomains | undefined): Partial<Pick<B, "nodes" | "edges">> {
  const hasNodes = Boolean(b.nodes && typeof b.nodes === "object");
  const hasEdges = Boolean(b.edges && typeof b.edges === "object");
  if (!hasNodes && !hasEdges) return {};
  const labels = new Set(hidden.map((d) => `domain_${d}`));
  const domainOf = async (type: string | undefined): Promise<string | undefined> => {
    if (!type) return undefined;
    const schema = await b.schemas.schema(type);
    const label = schema?.domainLabels.find((l) => labels.has(l.toLowerCase()));
    return label?.toLowerCase().slice("domain_".length);
  };
  const refuse = (domain: string, what: string): never => {
    const pkg = privates?.all().get(domain);
    throw new ScopeRefused(`${what} is ${pkg ? `${pkg}'s` : "a package's"} own (its private domain "${domain}"): only that package's steps, workflows and apps write it`);
  };
  const byType = async (type: string | undefined) => {
    const d = await domainOf(type);
    if (d) refuse(d, `the node type ${type}`);
  };
  const byRef = async (ref_id: unknown) => {
    if (typeof ref_id !== "string" || !ref_id) return;
    const node = await reader.getNode(ref_id, { include_deleted: true });
    const d = await domainOf(node?.node_type);
    if (d) refuse(d, `the node ${ref_id} (${node!.node_type})`);
  };
  const guard = <W extends object>(inner: W, check: (method: string, args: unknown[]) => Promise<void> | undefined): W =>
    new Proxy(inner, {
      get(target, prop) {
        if (prop === UNGUARDED) return target;
        const v = Reflect.get(target, prop, target) as unknown;
        if (typeof v !== "function" || typeof prop !== "string") return v;
        const fn = v as (...a: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const pending = check(prop, args);
          return pending ? pending.then(() => fn.apply(target, args)) : fn.apply(target, args);
        };
      },
    });
  const nodes = hasNodes
    ? guard(unguarded(b.nodes), (method, args) => {
        if (NODE_BY_TYPE.has(method)) {
          const inputs = (Array.isArray(args[0]) ? args[0] : [args[0]]) as Array<{ type?: string } | undefined>;
          return (async () => {
            for (const type of new Set(inputs.map((i) => i?.type))) await byType(type);
          })();
        }
        return NODE_BY_REF.has(method) ? byRef(args[0]) : undefined;
      })
    : undefined;
  const edges = hasEdges
    ? guard(unguarded(b.edges), (method, args) => {
        const ends = (x: unknown): unknown[] => {
          const e = (x ?? {}) as Record<string, unknown>;
          return [e["source_ref_id"], e["target_ref_id"], e["ref_id"], e["from_ref_id"], e["to_ref_id"]];
        };
        // `update` and `delete` by an edge's own ref_id name no node: see above.
        const named = method === "write" || method === "move" ? ends(args[0]) : method === "writeMany" ? ((args[0] as unknown[]) ?? []).flatMap(ends) : method === "update" || method === "delete" ? (typeof args[0] === "object" && args[0] && "source_ref_id" in args[0] ? ends(args[0]).slice(0, 2) : []) : undefined;
        if (!named) return undefined;
        return (async () => {
          for (const ref of new Set(named)) await byRef(ref);
        })();
      })
    : undefined;
  return { ...(nodes ? { nodes } : {}), ...(edges ? { edges } : {}) } as Partial<Pick<B, "nodes" | "edges">>;
}

/** The backend held to one list: its reader scoped, its raw query gated.
 *  Undefined `list` (no `graphReaders`) is the backend as it is. */
export function scopedBackend<B extends GraphBackend>(b: B, list: ReaderList | undefined): B {
  const info = infoOf(b);
  const reader = info?.reader ?? b.reader;
  const query = info?.query ?? b.query.bind(b);
  const branch = info?.branch;
  const evalRun = info?.evalRun;
  const cut = info?.cut;
  if (!list && !branch && !evalRun && !cut) return b;
  const scope = readScope(list, b.namespace, branch, cut);
  if (scope && !reader.withScope) throw new ScopeRefused("this graph's reader cannot apply reader lists");
  const scoped: ScopeInfo = { readers: info?.readers, reader, query, ...(list ? { list } : {}), ...(info?.kind ? { kind: info.kind } : {}), ...(branch ? { branch } : {}), ...(evalRun ? { evalRun } : {}), ...carried(info) };
  const out = {
    ...b,
    // Another package's private domains: not written through this view.
    ...(unwritable(list).length ? guardedWriters(b, reader, unwritable(list), info?.privates) : {}),
    reader: scope ? reader.withScope!(scope) : reader,
    async query(cypher: string, params?: Params): Promise<Row[]> {
      if (cut) throw new CutRawQueryRefused();
      if (branch) throw new BranchRawQueryRefused();
      if (evalRun?.()) throw new EvalRawQueryRefused();
      if (list && !(await mayQueryRaw(list, reader, b.namespace, sealedHeldBy(b, query)))) throw new RawQueryRefused();
      return query(cypher, params);
    },
    [SCOPE]: scoped,
  };
  return out as B;
}

/** The backend as a run on a Concept branch reads it (src/branches.ts):
 *  its reader held to the branch (`ReadScope.concepts`) on top of whatever
 *  list it is held to, raw queries off, the branch carried so every
 *  `graph/*` step's view (`graphFor`) keeps it. The writers are the
 *  caller's to hold (src/graph/branch.ts). A view already on `branch` as
 *  it is; one on another branch is refused. */
export function withBranch<B extends GraphBackend>(b: B, branch: string): B {
  const info = infoOf(b);
  if (info?.branch === branch) return b;
  if (info?.branch) throw new ScopeRefused(`this graph view is on another Concept branch already`);
  const base = { ...b, [SCOPE]: { readers: info?.readers, reader: info?.reader ?? b.reader, query: info?.query ?? b.query.bind(b), ...(info?.kind ? { kind: info.kind } : {}), branch, ...(info?.evalRun ? { evalRun: info.evalRun } : {}), ...carried(info) } };
  return scopedBackend(base as B, info?.list);
}

/** The backend as a run that is part of an eval reads it: a trial's run (the
 *  solver), or a run of a job that runs trials (`evalRun` answers, at each
 *  query). Typed reads never show an eval's sealed claims (the default read
 *  scope); raw rows carry nothing to hold them back by, so raw queries are
 *  off while `evalRun` says so. No other run is touched. */
export function withEval<B extends GraphBackend>(b: B, evalRun: () => boolean): B {
  const info = infoOf(b);
  const base = { ...b, [SCOPE]: { readers: info?.readers, reader: info?.reader ?? b.reader, query: info?.query ?? b.query.bind(b), ...(info?.kind ? { kind: info.kind } : {}), ...(info?.branch ? { branch: info.branch } : {}), evalRun, ...carried(info) } };
  return scopedBackend(base as B, info?.list);
}

/**
 * The node writer of a run with a cut. What it writes is live and dated now,
 * as any test's is, so the run does not read it back. A name, or an
 * identifier, that a node the cut hides holds cannot be given: that node is
 * neither changed nor named, and the answer says why.
 */
function writesPast<B extends GraphBackend>(b: B, cut: CutSql, query: GraphBackend["query"]): GraphBackend["nodes"] {
  const { nodes } = b;
  const label = b.kind === "neo4j" ? "Data_Bank" : "Node";
  const hides = async (run: GraphBackend["query"], refs: string[]): Promise<boolean> => {
    const ids = [...new Set(refs)];
    if (!ids.length) return false;
    const [seen] = await run(`MATCH (n:${label}) WHERE n.ref_id IN $ids${cut.node("n")} RETURN count(n) AS c`, { ids, ...cut.params });
    return Number(seen!["c"]) < ids.length;
  };
  const taken = () =>
    new ScopeRefused(
      "this cannot be made in a test on a past job: something made since that job began has this name or identifier, and the run sees the graph as it was then, without it. If this run made it, go on with the ref_id that write answered",
    );
  /** A write's own refusal, said without the node it names when that one is hidden. */
  const said = async (err: unknown, run: GraphBackend["query"]): Promise<unknown> => {
    const { holder } = err as { holder?: string };
    return holder && (await hides(run, [holder])) ? taken() : err;
  };
  const on = (tx: GraphTx): GraphBackend["query"] => (cypher, params) => tx.run(cypher, params);
  // In a transaction of its own: refused, it is undone. In the caller's, it is
  // when they let the refusal end that; one who catches it there keeps the write.
  const writeMany: GraphBackend["nodes"]["writeMany"] = (inputs, mode, opts = {}) => {
    const go = async (tx: GraphTx) => {
      const out = await nodes.writeMany(inputs, mode, { ...opts, tx }).catch(async (err: unknown) => {
        throw await said(err, on(tx));
      });
      if (await hides(on(tx), out.filter((r) => r.outcome === "existing" || r.outcome === "updated").map((r) => r.ref_id))) throw taken();
      return out;
    };
    return opts.tx ? go(opts.tx) : b.tx(go);
  };
  const mine: Partial<GraphBackend["nodes"]> = {
    writeMany,
    write: async (input, mode, opts) => (await writeMany([input], mode, opts))[0]!,
    update: (ref_id, patch, opts = {}) =>
      nodes.update(ref_id, patch, opts).catch(async (err: unknown) => {
        throw await said(err, opts.tx ? on(opts.tx) : query);
      }),
  };
  return new Proxy(nodes, {
    get(target, prop) {
      if (prop in mine) return mine[prop as keyof typeof mine];
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The backend as a run that replays a past job reads it (./cut.ts): its
 *  reader without what was made after the cut, on top of whatever list and
 *  branch it is held to, raw queries off, the cut carried so every
 *  `graph/*` step's view (`graphFor`) keeps it. A view that has a cut keeps
 *  its own; with no `cut`, the backend as it is. Its writes are live, but
 *  for a name the cut hides (`writesPast`). */
export function withCut<B extends GraphBackend>(b: B, cut: GraphCut | undefined): B {
  const info = infoOf(b);
  if (!cut || info?.cut) return b;
  const query = info?.query ?? b.query.bind(b);
  const base = { ...b, nodes: writesPast(b, cutSql(b.kind, cut), query), [SCOPE]: { ...(info ?? { readers: undefined, reader: b.reader, query }), cut } };
  return scopedBackend(base as B, info?.list);
}

/**
 * `ctx.services.graph`: the backend as a `jobs` reader sees it (or `kind`'s,
 * for a view pinned to one) on a host that set `graphReaders`, carrying the
 * lists so `graphFor` can hold each `graph/*` step to its caller's; and the
 * box's private domains (`privates`), which each door applies for its own
 * caller (`graphFor`). Without either, the backend as it is.
 */
export function graphView<B extends GraphBackend>(b: B, readers: GraphReaders | undefined, kind?: ReaderKind, privates?: PrivateDomains): B {
  const info = infoOf(b);
  const mine = privates ?? info?.privates;
  if (!readers && !mine) return b;
  const base = {
    ...b,
    [SCOPE]: { readers, reader: info?.reader ?? b.reader, query: info?.query ?? b.query.bind(b), ...(kind ? { kind } : {}), ...(info?.branch ? { branch: info.branch } : {}), ...(info?.evalRun ? { evalRun: info.evalRun } : {}), ...carried(info), ...(mine ? { privates: mine } : {}) },
  } as B;
  return readers ? scopedBackend(base, listFor(readers, kind ?? "jobs")) : base;
}

/** The view as a step of `pkg` holds it (src/packages/fence.ts): that
 *  package's own private domains are its to read and write, through every
 *  door the step calls with it. A backend that is no view as it is. */
export function ownedBy<B extends GraphBackend>(g: B, pkg: string): B {
  const info = infoOf(g);
  return info ? ({ ...g, [SCOPE]: { ...info, owner: pkg } } as B) : g;
}

/** The package that keeps `domain` to itself on this view's box, when the
 *  caller (`ctx`, or the view's own package) is not it: who a schema write
 *  into the domain is refused for. Undefined when the domain is nobody's,
 *  or the caller's own. */
export function privateTo(g: unknown, ctx: ReaderCtx | undefined, domain: string | undefined): string | undefined {
  const info = infoOf(g);
  const pkg = domain ? info?.privates?.all().get(domain.trim().toLowerCase()) : undefined;
  return pkg && pkg !== (info?.owner ?? ctx?.package) ? pkg : undefined;
}

/** A schema listing as a view's reader sees it: without the types of the
 *  private domains its list hides, and the edge rules to or from one. The
 *  readers list every Schema, so the doors that show the ontology
 *  (graph/get-ontology, graph/get-ontology-type) drop them here. */
export function withoutPrivate<S extends { type: string; domain?: unknown }, E extends { source_type: string; target_type: string }>(b: unknown, data: { schemas: S[]; edges: E[] }): { schemas: S[]; edges: E[] } {
  const hide = new Set(infoOf(b)?.list?.private_domains ?? []);
  if (!hide.size) return data;
  const gone = new Set(data.schemas.filter((s) => typeof s.domain === "string" && hide.has(s.domain.toLowerCase())).map((s) => s.type));
  return gone.size ? { schemas: data.schemas.filter((s) => !gone.has(s.type)), edges: data.edges.filter((e) => !gone.has(e.source_type) && !gone.has(e.target_type)) } : data;
}

/** The types among `schemas` this view reads but may not write (its
 *  `read_only_domains`: Knowledge's admin page), each with the package that
 *  keeps it. Empty for every other view. */
export function keptTypes(b: unknown, schemas: ReadonlyArray<{ type: string; domain?: unknown }>): Map<string, string> {
  const info = infoOf(b);
  const ro = new Set(info?.list?.read_only_domains ?? []);
  const out = new Map<string, string>();
  if (!ro.size) return out;
  for (const s of schemas) {
    const d = typeof s.domain === "string" ? s.domain.toLowerCase() : undefined;
    if (d && ro.has(d)) out.set(s.type, info?.privates?.all().get(d) ?? d);
  }
  return out;
}

/** A view pinned to one reader (the builder's tools, an app's), from a
 *  wired view, held to what that reader may see, the private domains
 *  among it (`pkg`: the package the reader is, an app's own);
 *  undefined when `g` carries neither lists nor private domains. */
export function pinnedTo<B extends GraphBackend>(g: B | undefined, kind: ReaderKind, pkg?: string): B | undefined {
  const info = infoOf(g);
  return g && (info?.readers || info?.privates) ? graphFor(graphView(g, info.readers, kind), pkg ? { package: pkg } : undefined) : undefined;
}

/** The backend a step reads and writes through: the wired view held to its
 *  caller's list, narrowed by the call's own asks, and without the private
 *  domains of every package but the caller's own. A backend that is no
 *  view (no `graphReaders` and no private domains, or one handed in as it
 *  is) is held only to the asks. In a run with a cut, the cut holds
 *  whichever it is, a graph the step opened itself among them. */
export function graphFor<B extends GraphBackend>(given: B, ctx: ReaderCtx | undefined, ask: Narrowing = {}): B {
  // A step strut ships runs its own Cypher: never held to the raw-write check
  // a package's or a member's step code is (./raw-writes.ts), only to this view.
  const g = withCut(unchecked(given), graphCutOf(ctx?.trial));
  const n: Narrowing = { ...(ask.exclude_domains?.length ? { exclude_domains: ask.exclude_domains } : {}), ...(ask.namespace && g.kind === "ladybug" ? { namespace: ask.namespace } : {}) };
  const info = infoOf(g);
  const base = info?.readers ? listFor(info.readers, info.kind ?? readerKindOf(ctx, info.readers)) : undefined;
  const list = withHidden(narrowed(base, n), hiddenFrom(info?.privates, info?.owner ?? ctx?.package), readsPrivate(ctx));
  return list ? scopedBackend(g, list) : g;
}

/** Where a raw-write-checked graph (./raw-writes.ts `checkedGraph`) keeps
 *  the graph it was made from. Not registered: no step reaches it by name. */
export const UNCHECKED = Symbol("strut.graph.unchecked");

/** The graph a raw-write-checked one was made from; any other as it is. */
export function unchecked<B>(g: B): B {
  return ((g && typeof g === "object" ? (g as Record<symbol, unknown>)[UNCHECKED] : undefined) as B | undefined) ?? g;
}

/** The private domains a step may not write on `g`'s box: every package's
 *  but its own (the view's package, else the frame's). */
export function unwritableFor(g: unknown, ctx: ReaderCtx | undefined): string[] {
  const info = infoOf(g);
  return hiddenFrom(info?.privates, info?.owner ?? ctx?.package);
}

/** The package that keeps `domain` on `g`'s box, if any. */
export function keeperOf(g: unknown, domain: string): string | undefined {
  return infoOf(g)?.privates?.all().get(domain.toLowerCase());
}

/** `g`'s writers refusing any write into `hidden`, as every door's view's
 *  are (`guardedWriters`). */
export function writersGuarded<B extends GraphBackend>(g: B, hidden: readonly string[]): Partial<Pick<B, "nodes" | "edges">> {
  const info = infoOf(g);
  return guardedWriters(g, info?.reader ?? g.reader, hidden, info?.privates);
}

/** The reader for one kind on a host's backend (the `/graph/*` routes). */
export function readerFor(b: GraphBackend, readers: GraphReaders | undefined, kind: ReaderKind, privates?: PrivateDomains): GraphReader {
  return graphFor(graphView(b, readers, kind, privates), undefined).reader;
}
