import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { getStrutSchema } from "../../../graph/strut-schemas.js";
import { nodeTitle } from "../../../graph/title.js";
import type { FactEnvelope } from "../../../graph/search.js";
import { graphCtx, errText, excludeDomainsInput, isoDates, timeInputs, deletedOut, trustOut, checkRunner, ownAgentRead, seededMapFor, TRUST_NOTE } from "./_shared.js";
const splitList = (s?: string) => s?.split(",").map((x) => x.trim()).filter(Boolean);

/** A node's human label: its title (the Strut schema's title_key when it is
 *  a Strut type, else `name`, else the stored one), else the same candidate chain the
 *  jarvis/* step uses. */
function nameOf(nodeType: string | undefined, p: Record<string, any>): string | undefined {
  const strut = nodeType ? getStrutSchema(nodeType) : undefined;
  return nodeTitle(p, strut?.title_key) || (p.name ?? p.workflow_name ?? p.episode_title ?? p.entity);
}

function descriptionOf(nodeType: string | undefined, p: Record<string, any>): string {
  const strut = nodeType ? getStrutSchema(nodeType) : undefined;
  if (strut && typeof p[strut.description_key] === "string" && strut.description_key !== strut.title_key) return p[strut.description_key];
  return p.description ?? p.summary ?? p.text ?? "";
}

/** A fact as the caller reads it: its dates as ISO, how far to trust it now, and `deleted_at` when it or an end is deleted. */
function factOut(f: FactEnvelope) {
  const end = ({ deleted_at, ...e }: FactEnvelope["source"]) => ({ ...e, ...deletedOut(deleted_at) });
  return {
    ref_id: f.ref_id,
    edge_type: f.edge_type,
    text: f.text,
    source: end(f.source),
    target: end(f.target),
    ...isoDates({ ...f }),
    ...(f.superseded_by ? { superseded_by: f.superseded_by } : {}),
    sources: f.sources,
    ...trustOut(f.trust),
    ...(f.namespace ? { namespace: f.namespace } : {}),
    ...deletedOut(f.deleted_at),
    score: f.score,
  };
}

export default defineStep({
  type: "graph/graph-search",
  effect: "read",
  description:
    "Search the knowledge graph by words or meaning: ingested code (files, functions, endpoints), documents, Concepts, tasks, and strut's own workflows, steps, runs and chats. " +
    "Give at least one of `q`, `input_q`, `output_q`. Narrow with `type` or `domains` (graph_get_ontology lists them); a type marked `untyped_search: false` is found only when named. " +
    "Each result has an `edges` map of counts to traverse with graph_graph_neighbors. " +
    "A code result gives `repo` and `path` with editor line numbers `start`/`end`, or `file` with 0-based `start`/`end` (add 1 for the editor's). " +
    "`facts: true` also finds facts (sentences on edges, \"Tom works at Stakwork\") and returns `{ nodes, facts }`; a search with `type`, `domains` or `linked` finds none.",
  graphNotes: {
    ladybugInputs: ["include_deleted"],
    ladybug:
      "A fact's `sources` say who said it: one that is not the user is someone else's word. " +
      "A name matches only the names a node holds (`name`, `alt_names`): when one finds nothing, try its other forms (Katie → Kate, Bob → Robert). " +
      "Search matches words, not who they mean: for the user (I, me, my) use graph_graph_get `owner: true` and walk their edges; for who is linked to whom, walk graph_graph_neighbors from what you found. " +
      TRUST_NOTE,
  },
  input: z.object({
    q: z
      .string()
      .optional()
      .describe("Search text, matched by meaning; double-quote an exact string (an error message, a key) to match it as written."),
    input_q: z
      .string()
      .optional()
      .describe("Find workflows and steps by what they take as input, e.g. 'a video file url'."),
    output_q: z
      .string()
      .optional()
      .describe("Find workflows and steps by what they produce, e.g. 'transcript with word timestamps'."),
    type: z
      .string()
      .optional()
      .describe("Comma-separated node types, e.g. 'StrutRun,StrutChat'."),
    exclude: z
      .string()
      .optional()
      .describe(
        "Comma-separated path parts to leave out: a directory (`__tests__`) matches whole path segments, a `*` pattern (`*.test.ts`) the file name. " +
          "For how code works, `__tests__,test,tests,spec,*.test.*,*.spec.*` is usually right.",
      ),
    linked: z
      .string()
      .optional()
      .describe("Keep results with such an edge: `EDGE>Type` out of the result (`MODIFIES>File`), `EDGE<Type` into it. Comma-separated, any one passes."),
    limit: z.number().optional().default(10).describe("Max results."),
    domains: z
      .string()
      .optional()
      .describe("Comma-separated domains, e.g. 'strut,entity'."),
    namespace: z
      .string()
      .optional()
      .describe("One namespace to search (`private`, `shared`). Default: all this caller may read."),
    exclude_domains: z.string().optional().describe(excludeDomainsInput),
    facts: z
      .boolean()
      .optional()
      .describe("Also find facts (sentences on edges): for what is true about someone or something."),
    ...timeInputs,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (!cfg.q && !cfg.input_q && !cfg.output_q) {
      return "graph/graph-search requires at least one of: q, input_q, output_q";
    }
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>, { exclude_domains: splitList(cfg.exclude_domains) });
      const res = await b.reader.search({
        q: cfg.q,
        input_q: cfg.input_q,
        output_q: cfg.output_q,
        types: splitList(cfg.type),
        domains: splitList(cfg.domains),
        exclude: splitList(cfg.exclude),
        linked: splitList(cfg.linked),
        namespace: cfg.namespace,
        limit: cfg.limit ?? 10,
        facts: Boolean(cfg.facts),
        trust: Boolean(cfg.facts),
        include_ended: cfg.include_ended,
        as_of: cfg.as_of,
        include_deleted: cfg.include_deleted,
        // Per-node {EDGE_TYPE: count} map inline, so connectivity + hop
        // targets come back in one call.
        include_edge_counts: true,
      });
      const hits = res.nodes.map((n) => {
        const p = (n.properties ?? {}) as Record<string, any>;
        return {
          ref_id: n.ref_id,
          name: nameOf(n.node_type, p),
          node_type: n.node_type,
          description: descriptionOf(n.node_type, p),
          // {EDGE_TYPE: count} map of this node's relationships.
          edges: (n.edges ?? {}) as Record<string, number>,
          // Where a code node lives, as the graph holds it (graph-get returns
          // the same): a hit named `GET` is something a caller can open. A
          // code index over git says `repo` and `path`, its lines as an
          // editor numbers them; an older code graph says `file`, its lines
          // from 0, as stakgraph's standalone server stores them.
          ...(p.repo !== undefined ? { repo: p.repo } : {}),
          ...(p.path !== undefined ? { path: p.path } : {}),
          ...(p.file !== undefined ? { file: p.file } : {}),
          ...(p.start !== undefined ? { start: p.start } : {}),
          ...(p.end !== undefined ? { end: p.end } : {}),
          ...(p.workflow_id !== undefined ? { workflow_id: p.workflow_id } : {}),
          ...(p.skill_id !== undefined ? { skill_id: p.skill_id } : {}),
          ...deletedOut(p.deleted_at),
          // On a Ladybug file the two lists share a scale: a node's score
          // compares with a fact's, so the caller can read them as one list.
          ...(cfg.facts && b.kind === "ladybug" ? { score: n.score } : {}),
        };
      });
      // No provenance marker: a hit is a node the caller was SHOWN, not one
      // it chose to read (`withAccessedNodes`). Facts only when asked, so the
      // shape never depends on the data; a graph holding none (Neo4j) has `[]`.
      const c = ctx as StepContext<StrutCapabilities>;
      const conceptHitRefs = hits.filter((h) => h.node_type === "Concept").map((h) => h.ref_id);
      if (conceptHitRefs.length) {
        const seeded = await seededMapFor(c, conceptHitRefs);
        for (const h of hits) {
          const meta = seeded.get(h.ref_id);
          if (meta) Object.assign(h, meta);
        }
      }
      const runStep = checkRunner(c);
      if (cfg.facts && b.kind === "ladybug" && res.facts?.length && runStep && ownAgentRead(c)) {
        // Checks due on what the user's own agent read run after the answer, never holding it up (plans/memory-checks.md).
        const found = res.facts;
        void import("../../../graph/memory-checks.js").then(({ queueFactChecks }) =>
          queueFactChecks(b as never, found.map((f) => ({
            ref_id: f.ref_id, edge_type: f.edge_type, text: f.text, ...(f.namespace ? { namespace: f.namespace } : {}), ...(f.trust ? { trust: f.trust } : {}),
            subject: { ref_id: f.source.ref_id, ...(f.source.title ? { name: f.source.title } : {}), ...(f.source.node_type ? { type: f.source.node_type } : {}) },
            target: { ref_id: f.target.ref_id, ...(f.target.title ? { name: f.target.title } : {}), ...(f.target.node_type ? { type: f.target.node_type } : {}) },
          })), runStep),
        ).catch(() => {});
      }
      return cfg.facts ? { nodes: hits, facts: (res.facts ?? []).map(factOut) } : hits;
    } catch (e) {
      return errText("graph/graph-search", e);
    }
  },
});
