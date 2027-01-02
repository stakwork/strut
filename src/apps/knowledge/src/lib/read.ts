// What the page reads, on the app's grants (app.yaml). The whole Concept
// tree in a few calls, on the app's grants (app.yaml):
// `graph/find` pages every Concept with its properties, then
// `graph/graph-edges` reads the edges among them, 1,000 at a time with
// every Concept as `among`. The same steps on a Neo4j and a Ladybug file.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { conceptPagePath, useStrutClient, type StrutClient } from "@strut/kit";
import { getEdges, getNeighbors, readLog, type GraphHit } from "strut/views";
import { buildTree, conceptOf, TREE_TYPE, type Concept, type ConceptTree } from "./tree";
import { groupEdgeTypes, groupLinks, orderTypes, typeDescription, type OntologyEdgeType, type OntologyType } from "./ontology";
import { countDerivedClaims, extractCollectorWorkflows, summarizeTemplateRuns, type TemplateRunSummary } from "./claim-template";
import { buildRawOntology, type GetOntologyRawPayload, type RawOntologyData } from "./raw-ontology";
import type { DeleteSchemaMode, DeleteSchemaResult, SchemaImpact } from "./schema-delete";
import type { EditPayload, TypeSchema } from "./attributes";
import { DREAM, type ClaimedConcept, type PendingChange } from "./learning";
import { CYCLES_STEP, cycleSpan, runsOf, type DreamCycle } from "./cycles";
import type { ChecksView } from "./checks";
import { QUERY_STEP, type QueryRequest, type QueryResult } from "./query";

export const FIND = "graph/find";
/** A page of Concepts: docs run to ~6k chars, so 200 stays far under step_run's 5 MB. */
const PAGE = 200;
/** graph-edges' `ref_ids` per call, and the most `among` may hold. */
const EDGES_IDS = 1000;
export const MAX_CONCEPTS = 5000;

interface FindPage {
  nodes: Array<{ ref_id: string; name?: string; properties?: Record<string, unknown>; seeded?: boolean; seededRepo?: string }>;
  cursor?: string;
}

export async function readTree(client: StrutClient): Promise<{ tree: ConceptTree; truncated: boolean }> {
  const concepts: Concept[] = [];
  let cursor: string | undefined;
  let truncated = false;
  do {
    const r = await client.run(FIND, { node_type: TREE_TYPE, orderBy: "name", limit: PAGE, ...(cursor ? { cursor } : {}) });
    // A graph step answers a problem (no graph here, a bad argument) as a string.
    if (typeof r === "string") throw new Error(r);
    const page = r as FindPage;
    for (const n of page.nodes ?? []) concepts.push(conceptOf(n));
    cursor = page.cursor;
    if (cursor && concepts.length >= MAX_CONCEPTS) {
      truncated = true;
      break;
    }
  } while (cursor);
  const ids = concepts.map((c) => c.id);
  const edges: Array<{ source: string; target: string; edge_type: string }> = [];
  for (let i = 0; i < ids.length; i += EDGES_IDS) {
    const r = await getEdges(client, ids.slice(i, i + EDGES_IDS), { among: ids });
    edges.push(...r.edges);
    if (r.truncated) truncated = true;
  }
  return { tree: buildTree(concepts, edges), truncated };
}

export function useConceptTree() {
  const client = useStrutClient();
  return useQuery({ queryKey: ["knowledge", "tree"], queryFn: () => readTree(client), staleTime: 5 * 60_000 });
}

/** A graph step answers a problem (no graph here, a bad argument) as a string: make it a throw. */
function answer<T>(step: string, r: unknown): T {
  if (typeof r === "string") throw new Error(`${step}: ${r}`);
  return r as T;
}

export interface OntologyData {
  /** Every type in the ontology (including built-in and empty types), ordered for the sidebar and Types menu. */
  types: OntologyType[];
  /** Every unique edge type in the ontology with its source -> target triples, sorted alphabetically. */
  edgeTypes: OntologyEdgeType[];
  /** Every type in the ontology with its attribute schema. */
  schemas: TypeSchema[];
}

/** Node counts by type in one call (`graph/count`); null if unavailable so callers can fall back. */
async function readNodeCounts(client: StrutClient): Promise<Map<string, number> | null> {
  try {
    const r = await client.run("graph/count", {});
    if (typeof r === "string" || !r || typeof r !== "object") return null;
    const byType = (r as { nodes?: { by_type?: Record<string, number> } }).nodes?.by_type;
    if (!byType || typeof byType !== "object") return null;
    return new Map(Object.entries(byType).map(([k, v]) => [k, Number(v) || 0]));
  } catch {
    return null;
  }
}

/** The ontology: every type `graph/get-ontology` names (with attributes and edges), counted in one `graph/count` call. */
export async function readOntology(client: StrutClient): Promise<OntologyData> {
  const [rawOntology, counts] = await Promise.all([
    client.run("graph/get-ontology", { include_attributes: true, include_edges: true }),
    readNodeCounts(client),
  ]);
  const o = answer<{
    node_types?: Record<string, Array<{ type: string; description?: string; attributes?: Record<string, string>; inherited_attributes?: Record<string, string>; kept_by?: string }>>;
    edges?: Array<{ edge_type: string; source_type: string; target_type: string }>;
  }>("graph/get-ontology", rawOntology);
  const seen = new Set<string>();
  const raw = Object.values(o.node_types ?? {})
    .flat()
    .filter((t) => {
      if (!t?.type || seen.has(t.type)) return false;
      seen.add(t.type);
      return true;
    });
  const schemas: TypeSchema[] = raw
    .map((t) => {
      const attrs = { ...(t.attributes ?? {}) };
      const rawDesc = (t.description ?? "").trim();
      if (/^\??(string|boolean|int|float|datetime|list|complex)$/.test(rawDesc) && !("description" in attrs) && !("description" in (t.inherited_attributes ?? {}))) {
        attrs["description"] = rawDesc;
      }
      return {
        type: t.type,
        description: typeDescription(t.description),
        attributes: attrs,
        ...(t.inherited_attributes ? { inherited_attributes: t.inherited_attributes } : {}),
        ...(t.kept_by ? { keptBy: t.kept_by } : {}),
      };
    })
    .sort((a, b) => (a.type === TREE_TYPE ? -1 : b.type === TREE_TYPE ? 1 : a.type.localeCompare(b.type)));
  const counted = counts
    ? raw.map((t) => ({ type: t.type, description: typeDescription(t.description), count: counts.get(t.type) ?? 0 }))
    : await Promise.all(
        raw.map(async (t) => {
          try {
            const r = await client.run(FIND, { node_type: t.type, limit: 1, count: true });
            return { type: t.type, description: typeDescription(t.description), count: typeof r === "string" ? 0 : ((r as { total?: number }).total ?? 0) };
          } catch {
            return { type: t.type, description: typeDescription(t.description), count: 0 };
          }
        }),
      );
  return { types: orderTypes(counted), edgeTypes: groupEdgeTypes(o.edges ?? []), schemas };
}

export function useOntology() {
  const client = useStrutClient();
  return useQuery({ queryKey: ["knowledge", "ontology"], queryFn: () => readOntology(client), staleTime: 5 * 60_000 });
}

/** The unfiltered ontology: every Schema node and edge stored in the graph (including system, empty, deleted, Thing), with raw properties and node counts. */
export async function readRawOntology(client: StrutClient): Promise<RawOntologyData> {
  const [rawOntology, counted] = await Promise.all([
    client.run("graph/get-ontology", { include_edges: true, include_attributes: true, include_raw: true }),
    readNodeCounts(client),
  ]);
  const o = answer<GetOntologyRawPayload>("graph/get-ontology", rawOntology);
  const allTypes = Object.values(o.node_types ?? {})
    .flat()
    .filter((t) => t?.type && !t.is_deleted);
  const counts = counted ?? new Map<string, number>();
  if (!counted) {
    await Promise.all(
      allTypes.map(async (t) => {
        try {
          const r = await client.run(FIND, { node_type: t.type, limit: 1, count: true });
          if (typeof r !== "string" && typeof (r as { total?: number }).total === "number") {
            counts.set(t.type, (r as { total: number }).total);
          }
        } catch {
          // A schema like Thing or an unindexed system type may not be findable; keep 0.
        }
      }),
    );
  }
  return buildRawOntology(o, counts);
}

export function useRawOntology(enabled = true) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "raw-ontology"],
    enabled,
    queryFn: () => readRawOntology(client),
    staleTime: 5 * 60_000,
  });
}

export interface CreateNodeResult {
  status: string;
  ref_id: string;
  node_type: string;
  messages?: string[];
}

export interface EditNodeResult {
  status: string;
  ref_id?: string;
  updated?: string[];
  deleted?: string[];
  note?: string;
  proposal?: string;
  url?: string;
}

export interface DeleteNodeResult {
  status: string;
  ref_id: string;
  node_type: string;
  name: string;
}

function invalidateGraph(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: ["knowledge"] });
  void qc.invalidateQueries({ queryKey: ["strut"] });
}

export function useCreateNode() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { node_type: string; node_data: Record<string, unknown> }) => {
      const r = answer<CreateNodeResult>("graph/create-node", await client.run("graph/create-node", input));
      if (!r?.ref_id) throw new Error("graph/create-node did not return a node id");
      return r;
    },
    onSuccess: () => invalidateGraph(qc),
  });
}

export function useEditNode() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { ref_id: string } & EditPayload) => {
      return answer<EditNodeResult>("graph/edit-node", await client.run("graph/edit-node", input));
    },
    onSuccess: () => invalidateGraph(qc),
  });
}

export function useDeleteNode() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { ref_id: string }) => {
      return answer<DeleteNodeResult>("graph/delete-node", await client.run("graph/delete-node", input));
    },
    onSuccess: () => invalidateGraph(qc),
  });
}

/** Admin-only impact preview for deleting a node type (`knowledge/schema-impact`). */
export function useSchemaImpact(type: string | null, enabled = true) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "schema-impact", type],
    enabled: enabled && !!type,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => answer<SchemaImpact>("knowledge/schema-impact", await client.run("knowledge/schema-impact", { type: type! })),
  });
}

/** Admin-only soft-delete or permanent purge of a node type (`knowledge/delete-schema`). */
export function useDeleteSchema() {
  const client = useStrutClient();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { type: string; mode: DeleteSchemaMode; confirm_permanent?: boolean }) => {
      return answer<DeleteSchemaResult>("knowledge/delete-schema", await client.run("knowledge/delete-schema", input));
    },
    onSuccess: () => invalidateGraph(qc),
  });
}

/** Search every type at once, or one (`type`). */
export function useSearch(q: string, opts: { type?: string; limit?: number } = {}) {
  const client = useStrutClient();
  const text = q.trim();
  return useQuery({
    queryKey: ["knowledge", "search", text, opts.type ?? "", opts.limit ?? 40],
    enabled: text.length > 1,
    staleTime: 30_000,
    queryFn: async () => {
      const hits = answer<GraphHit[]>(
        "graph/graph-search",
        await client.run("graph/graph-search", { q: text, limit: opts.limit ?? 40, ...(opts.type ? { type: opts.type } : {}) }),
      );
      return hits ?? [];
    },
  });
}

export interface ListedNode {
  ref_id: string;
  node_type: string;
  name: string;
  description?: string;
  seeded?: boolean;
  seededRepo?: string;
}

/** A type's nodes by name, a page at a time (`graph/find`'s cursor). */
export function useTypeNodes(type: string, pageSize: number) {
  const client = useStrutClient();
  return useInfiniteQuery({
    queryKey: ["knowledge", "type", type, pageSize],
    initialPageParam: undefined as string | undefined,
    staleTime: 60_000,
    queryFn: async ({ pageParam }) => {
      const r = answer<FindPage & { total?: number }>(FIND, await client.run(FIND, { node_type: type, orderBy: "name", limit: pageSize, count: true, ...(pageParam ? { cursor: pageParam } : {}) }));
      return {
        total: r.total,
        cursor: r.cursor,
        nodes: (r.nodes ?? []).map((n): ListedNode => {
          const desc = n.properties?.["description"];
          return {
            ref_id: n.ref_id,
            node_type: type,
            name: n.name || String(n.properties?.["name"] ?? n.ref_id.slice(0, 8)),
            ...(typeof desc === "string" && desc ? { description: desc } : {}),
            ...(n.seeded ? { seeded: true } : {}),
            ...(n.seededRepo ? { seededRepo: n.seededRepo } : {}),
          };
        }),
      };
    },
    getNextPageParam: (last) => last.cursor,
  });
}

/** A node's raw neighbours (shared cache for `useLinks` and type-specific panels). */
export function useRawNeighbors(refId: string | null) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "neighbors", refId],
    enabled: !!refId,
    staleTime: 60_000,
    queryFn: () => getNeighbors(client, refId!),
  });
}

/** A node's neighbours, grouped by how they are linked. */
export function useLinks(refId: string | null) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "neighbors", refId],
    enabled: !!refId,
    staleTime: 60_000,
    queryFn: () => getNeighbors(client, refId!),
    select: groupLinks,
  });
}

const TEMPLATE_RUN_FIELDS = [
  "run_id",
  "workflow_name",
  "run_status",
  "started_at",
  "finished_at",
  "duration_ms",
  "cost_usd",
  "error_message",
  "summary",
  "trial",
];

/** Live execution telemetry for a `ClaimTemplate`, derived from its linked `USES_WORKFLOW` collector workflow's `StrutRun` nodes. */
export function useClaimTemplateTelemetry(refId: string | null, enabled: boolean) {
  const client = useStrutClient();
  const neighbors = useRawNeighbors(enabled ? refId : null);
  const workflows = extractCollectorWorkflows(neighbors.data ?? []);
  const derivedClaimsCount = countDerivedClaims(neighbors.data ?? []);
  const workflowNames = workflows.map((w) => w.name).filter(Boolean);
  const runs = useQuery({
    queryKey: ["knowledge", "claim-template-runs", refId, workflowNames],
    enabled: enabled && !!refId && workflowNames.length > 0,
    staleTime: 30_000,
    retry: false,
    queryFn: async (): Promise<TemplateRunSummary> => {
      const where =
        workflowNames.length === 1
          ? { workflow_name: workflowNames[0]! }
          : { workflow_name: { in: workflowNames } };
      const r = await client.run(FIND, {
        node_type: "StrutRun",
        where,
        orderBy: "started_at",
        desc: true,
        limit: 200,
        count: true,
        fields: TEMPLATE_RUN_FIELDS,
      });
      if (typeof r === "string") return summarizeTemplateRuns([], 0);
      const page = r as FindPage & { total?: number };
      return summarizeTemplateRuns(page.nodes ?? [], page.total);
    },
  });
  return {
    workflows,
    derivedClaimsCount,
    neighborsLoading: neighbors.isLoading,
    runs,
  };
}

/** How often the checks are read again while samples are being judged. */
const CHECKS_LIVE_MS = 1_500;

/** A Concept's checks, their verdicts and the tests of its page (`knowledge/checks`), read again while any sample
 *  is still being judged. Null when there is no Concept of that name. Refused where the page may not read the
 *  tree's namespace, or with no claims layer: the error says so at once. */
export function useChecks(name: string | undefined) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "checks", name],
    enabled: !!name,
    staleTime: 10_000,
    retry: false,
    refetchInterval: (q) => ((q.state.data as ChecksView | null | undefined)?.running.length ? CHECKS_LIVE_MS : false),
    queryFn: async () => {
      const r = await client.run("knowledge/checks", { concept: name });
      return typeof r === "string" ? null : (r as ChecksView);
    },
  });
}

/** Every Concept that carries claims (`knowledge/claims`): what the page scans for the refuted ones. */
export function useClaimed(enabled = true) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "claimed"],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => answer<{ concepts?: ClaimedConcept[] }>("knowledge/claims", await client.run("knowledge/claims", {})).concepts ?? [],
  });
}

export interface ChangesResult {
  proposals: PendingChange[];
  /** True when strut's own page is shown to an admin of this server (`proposal/list` `admin: true`). */
  admin: boolean;
}

/** The changes to the tree the dream proposed that wait on a person — pending, or accepted and failed (accepted
 *  again once the cause is fixed) — each with what it would run with. An admin sees them (and `admin: true`,
 *  independent of the claims layer); anyone else only their own (`proposal/list`). */
export function useChanges() {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "changes"],
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async (): Promise<ChangesResult> => {
      const read = (status: string) => client.run("proposal/list", { workflow: DREAM, status, input: true, limit: 200 });
      const pages = await Promise.all(["pending", "failed"].map(async (s) => answer<{ proposals?: PendingChange[]; admin?: boolean }>("proposal/list", await read(s))));
      return {
        proposals: pages.flatMap((p) => p.proposals ?? []),
        admin: pages.some((p) => p.admin === true),
      };
    },
  });
}

/** The dream's recent cycles, newest first (`knowledge/cycles`): refused to anyone but an admin, since its lessons
 *  quote what people said. */
export function useCycles(enabled = true) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "cycles"],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => answer<{ cycles?: DreamCycle[] }>(CYCLES_STEP, await client.run(CYCLES_STEP, { limit: 30 })).cycles ?? [],
  });
}

/** What one cycle changed in the tree: the commits carrying its run (`history/read log { run }`) and the two moments
 *  that draw them (`cycleSpan`, null when nothing changed under it). Throws where the history is off, saying so. */
export function useCycleChange(run: string | null) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "cycle-change", run],
    enabled: !!run,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { commits } = await readLog(client, { path: "concepts", run: run!, limit: 10 });
      const oldest = commits[commits.length - 1];
      // The commit before the first: the next older one that touched a page (readLog reads one past `limit`).
      const before = oldest ? (await readLog(client, { path: "concepts", to: oldest.id, limit: 1 })).commits[1] : undefined;
      return { commits, span: cycleSpan(commits, before) };
    },
  });
}

/** The runs that changed one Concept's page: the `runs` on its own history. Empty where there is no history. */
export function usePageRuns(name: string | undefined) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["knowledge", "page-runs", name],
    enabled: !!name,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const path = await conceptPagePath(name!);
      if (!path) return new Set<string>();
      return runsOf((await readLog(client, { path, limit: 50 }).catch(() => ({ commits: [] }))).commits);
    },
  });
}

/** Run one read-only Cypher debugging query through `knowledge/query` (admin-only). */
export async function runCypherQuery(client: StrutClient, req: QueryRequest): Promise<QueryResult> {
  const cypher = req.cypher.trim();
  if (!cypher) throw new Error("Enter a Cypher query to run.");
  return answer<QueryResult>(
    QUERY_STEP,
    await client.run(QUERY_STEP, {
      cypher,
      ...(req.params ? { params: req.params } : {}),
      ...(req.maxRows !== undefined ? { maxRows: req.maxRows } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    }),
  );
}

/** Mutation hook for running read-only Cypher queries in the admin Query console. */
export function useCypherQuery() {
  const client = useStrutClient();
  return useMutation({
    mutationFn: (req: QueryRequest) => runCypherQuery(client, req),
  });
}
