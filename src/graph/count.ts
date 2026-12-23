/**
 * `countGraph` — how many nodes of each type and edges of each type the
 * graph holds in one namespace, with the totals: what an agent otherwise
 * writes raw Cypher for, a different statement on each engine. The
 * `graph/count` step is thin over it.
 *
 * Two grouped statements, written with the dialect helpers, the same on
 * both engines but for the pattern over every data node (`(n:Data_Bank)`
 * vs `(n:Node)`). A node counts as `graph/find` reads one: live (not
 * soft-deleted, on Neo4j not muted), in the namespace, of a type the
 * ontology knows and the caller's reader list does not hide. An edge
 * counts when it is live and both its ends count; on a LadybugDB file a
 * fact counts while it is current, as graph/graph-get's edge counts have it.
 * On a Concept branch the Concepts counted are the branch's.
 */
import type { GraphBackend } from "./backend.js";
import { NO_CUT } from "./cut.js";
import type { Params, Row } from "./engine.js";
import { DEFAULT_NAMESPACE } from "./bolt.js";
import { isSealedNamespace, SEALED_CLAIMS_NAMESPACE } from "./claims.js";
import { namespaceName } from "./ladybug/namespaces.js";
import { timeClause } from "./ladybug/reader.js";
import { HIDDEN_TYPES } from "./ladybug/registry.js";
import { temporalEdgeTypes } from "./ladybug/temporal.js";
import { boundsOf, branchedNamespaceOf, hidesType, onBranchSide, readsNamespace } from "./scope.js";
import { typeValue } from "./strut-schemas.js";

export interface CountInput {
  namespace?: string;
}

export interface Counts {
  total: number;
  /** Count per type, largest first. */
  by_type: Record<string, number>;
}

export interface CountResult {
  namespace: string;
  nodes: Counts;
  edges: Counts;
}

/** A count the caller got wrong — what `graph/count` says back. */
export class CountError extends Error {
  override name = "CountError";
}

/** Totals and a by-type map, largest first, then by name. */
function tally(counts: Map<string, number>): Counts {
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { total: sorted.reduce((s, [, c]) => s + c, 0), by_type: Object.fromEntries(sorted) };
}

export async function countGraph(b: GraphBackend, input: CountInput = {}): Promise<CountResult> {
  // On a ladybug file `default` is the backend's own namespace.
  const ns = b.kind === "ladybug" ? namespaceName(input.namespace, b.namespace) : input.namespace ?? b.namespace ?? DEFAULT_NAMESPACE;
  if (ns === null) throw new CountError(`namespace ${String(input.namespace)} is not a namespace name`);
  if (isSealedNamespace(input.namespace) || isSealedNamespace(ns)) throw new CountError(`namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be queried`);
  const empty: CountResult = { namespace: ns, nodes: tally(new Map()), edges: tally(new Map()) };

  // A reader's list (scope.ts) applies here as on graph/find: a hidden
  // namespace holds nothing, a hidden type is not there. So does a run's cut.
  const bounds = boundsOf(b);
  if (bounds && !readsNamespace(bounds.list, ns, b.namespace)) return empty;
  const query = bounds?.query ?? b.query.bind(b);
  const cut = bounds?.cut ?? NO_CUT;

  // Whether a node of `type` in `at` is one this caller reads: a type the
  // ontology knows and the list does not hide, from the namespace a read of
  // that type reads (a Concept's on a branch is the branch's).
  const seen = new Map<string, Promise<boolean>>();
  const typeVisible = (type: string): Promise<boolean> => {
    let v = seen.get(type);
    if (!v) {
      v = (async () => {
        if (HIDDEN_TYPES.includes(type)) return false;
        const schema = await b.schemas.schema(type).catch(() => null);
        return !!schema && !(bounds && hidesType(bounds.list, schema.domainLabels));
      })();
      seen.set(type, v);
    }
    return v;
  };
  const visible = async (type: string | undefined, at: unknown): Promise<boolean> =>
    !!type && typeof at === "string" && (at === cut.own || (at === branchedNamespaceOf(b, type, ns) && onBranchSide(b, type, at))) && (await typeVisible(type));

  const d = b.dialect;
  const any = (alias: string) => (b.kind === "neo4j" ? `(${alias}:Data_Bank)` : `(${alias}:Node)`);
  // The namespaces a node may be read from: the one asked, on a branch the
  // branch's, for its Concepts, and with a cut the run's own.
  const namespaces = [...new Set([ns, branchedNamespaceOf(b, "Concept", ns), ...(cut.own ? [cut.own] : [])])];
  const params: Params = { nss: namespaces, default_ns: DEFAULT_NAMESPACE, ...cut.params };
  const nodeOk = (a: string) =>
    [d.live(a), `coalesce(${a}.namespace, $default_ns) IN $nss`, ...(b.kind === "neo4j" ? [`(${a}.is_muted IS NULL OR ${a}.is_muted <> true)`] : [])].join(" AND ") + cut.node(a);

  const nodeRows = await query(
    `MATCH ${any("n")} WHERE ${nodeOk("n")}
     RETURN ${d.typeOf("n")} AS type, coalesce(n.namespace, $default_ns) AS ns, count(*) AS c`,
    params,
  );
  const nodes = new Map<string, number>();
  for (const r of nodeRows) {
    const type = typeValue(r["type"]);
    if (type && (await visible(type, r["ns"]))) nodes.set(type, (nodes.get(type) ?? 0) + Number(r["c"]));
  }

  const edgeParams: Params = { ...params };
  const edgeRows = await query(
    `MATCH ${any("a")}-[r]->${any("z")}
     WHERE ${d.edgeLive("r")} AND ${await currentFacts(b, bounds?.whole ?? query, edgeParams)} AND ${nodeOk("a")} AND ${nodeOk("z")}${cut.edge("r")}
     RETURN ${d.edgeType("r")} AS edge, ${d.typeOf("a")} AS a_type, coalesce(a.namespace, $default_ns) AS a_ns,
            ${d.typeOf("z")} AS z_type, coalesce(z.namespace, $default_ns) AS z_ns, count(*) AS c`,
    edgeParams,
  );
  const edges = new Map<string, number>();
  for (const r of edgeRows) {
    const edge = String(r["edge"]);
    if ((await visible(typeValue(r["a_type"]), r["a_ns"])) && (await visible(typeValue(r["z_type"]), r["z_ns"]))) edges.set(edge, (edges.get(edge) ?? 0) + Number(r["c"]));
  }

  return { namespace: ns, nodes: tally(nodes), edges: tally(edges) };
}

/** On a LadybugDB file that holds temporal edges, a fact counts while it is
 *  current (`timeClause`); a Neo4j graph holds none. Only once a temporal
 *  edge's table exists: before that no edge has the clocks to read. */
async function currentFacts(b: GraphBackend, query: (cypher: string, params?: Params) => Promise<Row[]>, params: Params): Promise<string> {
  if (b.kind !== "ladybug") return "true";
  const temporal = await temporalEdgeTypes(query);
  if (!temporal.length) return "true";
  const tables = new Set((await query(`CALL show_tables() RETURN name, type`)).filter((t) => t["type"] === "REL").map((t) => String(t["name"])));
  return temporal.some((t) => tables.has(t)) ? timeClause("r", {}, params) : "true";
}
