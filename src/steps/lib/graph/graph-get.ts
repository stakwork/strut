import { z } from "zod";
import { accessedNodesOf, defineStep, type StepContext, withAccessedNodes } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { nodeTitle } from "../../../graph/title.js";
import { graphCtx, errText, deriveNodeName, edgeCountMap, deletedOut, seededMapFor, type GraphBackend } from "./_shared.js";
import { strutRepository } from "../../../packages/origin.js";
import { stepFailed } from "../../../public-call.js";
import { boundsOf } from "../../../graph/scope.js";
import { isSealedNamespace, SEALED_CLAIMS_NAMESPACE } from "../../../graph/claims.js";
import { readConceptTreeVersion, readConceptVersion } from "../../../graph/concept-version.js";

const CHILD_CAP = 50;
const CHILD_DESCRIPTION_MAX = 300;
/** Each child's own children, by name: at most this many. */
const GRANDCHILD_CAP = 10;
/** Where a node sits: a path for at most this many of the nodes pointing to it… */
const PARENT_CAP = 10;
/** …each at most this many names long. */
const PATH_MAX = 10;

export default defineStep({
  type: "graph/graph-get",
  effect: "read",
  description:
    "Resolve a single node in the knowledge graph to its full content by ref_id. " +
    "Use the ref_id from graph_graph_search or graph_graph_neighbors results. " +
    "When you know a node's NAME instead, pass node_type + name (e.g. node_type \"Concept\", " +
    "name \"Janitor\"): an exact lookup by the node's key, never a search — for types keyed by name. " +
    "Returns the node's ref_id, node_type, derived name, properties, and an " +
    "`edges` map ({EDGE_TYPE: count}) showing how connected the node is and " +
    "which relationship types you can traverse next with graph_graph_neighbors: outgoing edges by type, " +
    "incoming ones prefixed `<-` (a node with a parent and two children has { PARENT_OF: 2, \"<-PARENT_OF\": 1 }). " +
    "Pass `children` (an edge type, e.g. \"PARENT_OF\") to also get the nodes this one points to " +
    "along that edge — each { ref_id, node_type, name, description }, sorted by name, with the names of the nodes " +
    "IT points to as its own `children` — and `paths`, where the node sits: for each node pointing to it along the " +
    "edge, the names from the top down to that node ([[\"Job\", \"Workflow Builder\"]] for a page under Workflow Builder). " +
    "A node, where it sits and its table of contents two levels deep, in one call. " +
    "To resolve several ref_ids at once, use graph_graph_get_batched instead. " +
    "A Concept page this server ships is always found by name: where no graph holds it, it is read from its file (`source: \"file\"`).",
  graphNotes: { ladybugInputs: ["include_deleted"], ladybug: "Pass `owner: true` instead of a ref_id to get the user themself: the person this graph belongs to (marked is_owner)." },
  input: z.object({
    ref_id: z.string().optional().describe("The ref_id of the node to resolve. Omit to look the node up by node_type + name."),
    owner: z.boolean().optional().describe("true: the user, the person marked is_owner, instead of a ref_id. A LadybugDB graph only."),
    node_type: z.string().optional().describe('With `name`: the node\'s type, e.g. "Concept".'),
    name: z
      .string()
      .optional()
      .meta({
        description:
          "With `node_type`: the node's name, matched the way its key is composed — exactly for strut's own types (StrutWorkflow, …); " +
          "for a jarvis type (Concept, …) case, spaces and punctuation are ignored.",
        // The Run popover: an input that lands here is a node name, typed by
        // the sibling `node_type` — a typeahead over graph-search (zodToFields).
        lookup: { typeField: "node_type" },
      }),
    namespace: z
      .string()
      .optional()
      .describe(
        "Scope edge-count computation to a namespace (data partition). With node_type + name it is also where the node is looked up (default: the deployment's).",
      ),
    children: z
      .string()
      .optional()
      .describe(
        'An edge type, e.g. "PARENT_OF": also return the nodes this one points to along it (outgoing edges only) as `children`, ' +
          `each { ref_id, node_type, name, description }, sorted by name. At most ${CHILD_CAP}; \`children_truncated: true\` when there are more. ` +
          `Each child lists the names of the nodes it points to along the same edge as its own \`children\` (at most ${GRANDCHILD_CAP}, \`children_truncated\` when more). ` +
          "And `paths`: for each node pointing to this one along the edge, the names from the top down to it.",
      ),
    include_deleted: z
      .boolean()
      .optional()
      .describe("Also resolve a deleted node (and, with `children`, deleted children and links), marked `deleted_at`. Default: a deleted node is not found. A LadybugDB graph only."),
    peer: z
      .string()
      .optional()
      .describe(
        "Read the node from THAT server's graph instead of this one: a peer's id, as strut/list-peers gives it (@acme-web → acme-web). " +
          "With ref_id, or node_type + name, and `children` as here: the same answer, tagged `peer`. Not with owner, namespace or include_deleted.",
      ),
    required: z
      .boolean()
      .default(false)
      .describe(
        "Fail with the message instead of returning it when the node cannot be resolved (not found, an unknown type, a malformed lookup): " +
          "for a workflow that cannot go on without the node. Leave it off when the caller reads the message and carries on.",
      ),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    // Every way this lookup fails is a string: what a model reads as the
    // tool's answer. A workflow step that names a node it cannot do without
    // asks for an error instead, so the run stops there with that message.
    const out = await resolve(cfg, ctx);
    if (cfg.required && typeof out === "string") throw new Error(out);
    return out;
  },
});

/** A Concept was opened: its version (`graph/concept-version.ts`),
 *  reported with the node so the run's log says which one it read — what
 *  claims about the Concept are checked against (`verify.ts`). In a trial's
 *  run its whole-tree version too, which a tree's test compares by; anyone
 *  else's read pays nothing for it (a verify reads it then, if it needs it).
 *  Read past the caller's list (hashes only, and the caller was just allowed
 *  the node). Best effort: no version, no observation. */
export async function conceptVersion(b: GraphBackend, raw: { ref_id: string; node_type?: string }, tree: boolean): Promise<{ version?: string; treeVersion?: string }> {
  if (raw.node_type !== "Concept") return {};
  try {
    const g = { query: boundsOf(b)?.whole ?? b.query.bind(b), dialect: b.dialect };
    const [version, treeVersion] = await Promise.all([readConceptVersion(g, raw.ref_id), tree ? readConceptTreeVersion(g, raw.ref_id) : null]);
    return { ...(version ? { version } : {}), ...(treeVersion ? { treeVersion } : {}) };
  } catch {
    return {};
  }
}

type Lookup = { ref_id?: string; owner?: boolean; node_type?: string; name?: string; namespace?: string; children?: string; include_deleted?: boolean; peer?: string };

const edgeName = (type: string) => type.trim().toUpperCase().replace(/ /g, "_");

/** One hop along the edge `children` names, from a graph or from the files:
 *  the nodes on the other side, sorted by name, at most `cap`; `more` when
 *  there were more. */
type Hop<N = { ref_id: string; name: string }> = (ref_id: string, direction: "forward" | "reverse", cap: number) => Promise<{ nodes: N[]; more: boolean }>;

/** Each listed child with the names of its own children: the second level
 *  of the table of contents. */
async function withGrandchildren<C extends { ref_id: string }>(children: C[], hop: Hop): Promise<C[]> {
  return Promise.all(
    children.map(async (c) => {
      const under = await hop(c.ref_id, "forward", GRANDCHILD_CAP);
      return { ...c, ...(under.nodes.length ? { children: under.nodes.map((n) => n.name) } : {}), ...(under.more ? { children_truncated: true } : {}) };
    }),
  );
}

/** Where a node sits: for each node pointing to it along the edge, the names
 *  from the top down to that node. A path climbs through the first node
 *  above that is not already on it (cycle-safe), and starts with "…" where it
 *  was cut at PATH_MAX. */
async function pathsTo(ref_id: string, hop: Hop): Promise<string[][]> {
  const { nodes } = await hop(ref_id, "reverse", PARENT_CAP);
  return Promise.all(
    nodes.map(async (parent) => {
      const seen = new Set([ref_id, parent.ref_id]);
      const path = [parent.name];
      for (let at = parent; ; ) {
        const next = (await hop(at.ref_id, "reverse", PARENT_CAP)).nodes.find((n) => !seen.has(n.ref_id));
        if (!next) break;
        if (path.length >= PATH_MAX) {
          path.unshift("…");
          break;
        }
        path.unshift(next.name);
        seen.add(next.ref_id);
        at = next;
      }
      return path;
    }),
  );
}

/** Where a node sits, and its table of contents two levels deep; `more`
 *  when it has children past CHILD_CAP. */
export async function contentsOf<N extends { ref_id: string; name: string }>(ref_id: string, hop: Hop<N>): Promise<{ paths: string[][]; children: Array<N & { children?: string[]; children_truncated?: boolean }>; more: boolean }> {
  const [top, paths] = await Promise.all([hop(ref_id, "forward", CHILD_CAP), pathsTo(ref_id, hop)]);
  return { paths, children: await withGrandchildren(top.nodes, hop), more: top.more };
}

export const cutDescription = (d: string) => (d.length > CHILD_DESCRIPTION_MAX ? `${d.slice(0, CHILD_DESCRIPTION_MAX)}…` : d);

/**
 * A Concept page strut ships, from its FILE (`ctx.services.conceptFiles`), in
 * this step's own shape: what a read by name answers where no graph holds
 * the page. So a server with no graph still has the pages its agents'
 * instructions are (`context/concept` reads through here), and the pages
 * under them open with the same call. `ref_id` is the file's (`file:…`),
 * which only this lookup takes. In a test on a past job, a page the graph
 * holds and the job had not is not answered from its file either
 * (`conceptFilesAsOf`, src/job-case.ts).
 */
async function shipped(cfg: Lookup, ctx: StepContext<StrutCapabilities> | undefined): Promise<unknown | undefined> {
  const files = ctx?.services?.conceptFiles;
  if (!files) return undefined;
  const byName = !cfg.ref_id && cfg.name && cfg.node_type?.trim().toLowerCase() === "concept" ? cfg.name : undefined;
  const ask = cfg.ref_id?.startsWith("file:") ? cfg.ref_id : byName;
  const page = ask ? await files.get(ask).catch(() => undefined) : undefined;
  if (!page) return undefined;
  const out = {
    ref_id: page.ref_id,
    node_type: "Concept",
    name: page.name,
    properties: { name: page.name, ...page.attributes, ...(page.docs ? { docs: page.docs } : {}) },
    edges: { ...(page.children.length ? { PARENT_OF: page.children.length } : {}), ...(page.parents.length ? { "<-PARENT_OF": page.parents.length } : {}) },
    source: "file",
  };
  if (!cfg.children || edgeName(cfg.children) !== "PARENT_OF") return out;
  // A parent named in a page's front matter that strut does not ship is
  // still named, by its own name, at the top of the path.
  const hop: Hop = async (ref, direction, cap) => {
    const at = await files.get(ref).catch(() => undefined);
    const all = !at
      ? []
      : direction === "forward"
        ? at.children
        : (
            await Promise.all(
              at.parents.map(async (name) => {
                const p = await files.get(name).catch(() => undefined);
                return { ref_id: p?.ref_id ?? name, name: p?.name ?? name };
              }),
            )
          ).sort((a, b) => a.name.localeCompare(b.name));
    return { nodes: all.slice(0, cap), more: all.length > cap };
  };
  const listed = page.children.slice(0, CHILD_CAP).map((c) => ({
    ref_id: c.ref_id,
    node_type: "Concept",
    name: c.name,
    ...(c.description ? { description: cutDescription(c.description) } : {}),
  }));
  const [paths, children] = await Promise.all([pathsTo(page.ref_id, hop), withGrandchildren(listed, hop)]);
  return { ...out, ...(paths.length ? { paths } : {}), children, ...(page.children.length > CHILD_CAP ? { children_truncated: true } : {}) };
}

/** The node as ANOTHER strut's graph holds it (src/peer-reads.ts): the
 *  peer's own graph/graph-get, run by its `GET /graph/get` under the reader
 *  list it keeps for this strut's credential. Reported as accessed under the
 *  peer, so nothing here resolves the ref against this graph
 *  (`AccessedNode.peer`). */
async function fromPeer(cfg: Lookup, c: StepContext<StrutCapabilities> | undefined): Promise<unknown> {
  const peers = c?.services?.peers;
  if (!peers) return "`peer` needs the peers capability (ctx.services.peers): this server has none.";
  const local = (["owner", "namespace", "include_deleted"] as const).find((k) => cfg[k]);
  if (local) return `\`${local}\` is not read from a peer: with \`peer\`, pass ref_id, or node_type + name, and \`children\` if wanted.`;
  const { readPeerNode } = await import("../../../peer-reads.js");
  const node = await readPeerNode(peers, cfg.peer!, cfg);
  if (typeof node === "string") return node;
  const accessed = accessedNodesOf(node)?.[0];
  return withAccessedNodes(node, [
    {
      ref_id: node.ref_id,
      ...(node.node_type ? { node_type: node.node_type } : {}),
      ...(node.name ? { name: node.name } : {}),
      peer: cfg.peer!,
      ...(accessed?.version ? { version: accessed.version } : {}),
      ...(accessed?.treeVersion ? { treeVersion: accessed.treeVersion } : {}),
    },
  ]);
}

async function resolve(cfg: Lookup, ctx: unknown): Promise<unknown> {
  const c = ctx as StepContext<StrutCapabilities> | undefined;
  if (cfg.peer) return fromPeer(cfg, c);
  // No graph on this server: a page strut ships is its file, with no
  // connection attempt (graphCtx would open one from env).
  if (!c?.services?.graph) {
    const page = await shipped(cfg, c);
    if (page) return page;
  }
  const out = await fromGraph(cfg, ctx);
  // Every way the graph read fails is a string: no such node, no `Concept`
  // type, a read that threw. A page strut ships is still its file.
  if (typeof out === "string") return (await shipped(cfg, c)) ?? out;
  return out;
}

async function fromGraph(cfg: Lookup, ctx: unknown): Promise<unknown> {
  try {
    if (isSealedNamespace(cfg.namespace)) {
      return stepFailed(`graph/graph-get failed — INVALID_NAMESPACE: namespace "${SEALED_CLAIMS_NAMESPACE}" is reserved and cannot be read`);
    }
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    let raw;
    if (cfg.owner) {
      if (b.kind !== "ladybug") return stepFailed("graph/graph-get failed: owner needs a LadybugDB graph, where the user is the Person marked is_owner");
      const { findNodes } = await import("../../../graph/find.js");
      const { PERSON_TYPE } = await import("../../../graph/ladybug/registry.js");
      const [hit] = (await findNodes(b, { node_type: PERSON_TYPE, where: { is_owner: true }, limit: 1, ...(cfg.namespace ? { namespace: cfg.namespace } : {}) })).nodes;
      raw = hit ? await b.reader.getNode(hit.ref_id) : null;
      if (!raw) return stepFailed("node not found: no Person is marked is_owner yet — create the user with graph_create_node (is_owner: true) once you know their name");
    } else if (cfg.ref_id) {
      raw = await b.reader.getNode(cfg.ref_id, cfg.include_deleted ? { include_deleted: true } : undefined);
      if (!raw) return stepFailed(`node not found: ${cfg.ref_id}`);
    } else {
      if (!cfg.node_type || !cfg.name) return stepFailed("graph/graph-get failed: pass ref_id, or node_type + name");
      const schema = await b.schemas.schema(cfg.node_type);
      if (!schema) return stepFailed(`graph/graph-get failed: unknown node type "${cfg.node_type}"`);
      const keyed = schema.key_spec.split("-").slice(1);
      if (keyed.length !== 1 || keyed[0]!.toLowerCase() !== "name") {
        return stepFailed(`graph/graph-get failed: ${schema.type} is keyed by ${keyed.join(" + ") || "nothing"}, not name — pass its ref_id (graph_graph_search finds it)`);
      }
      const { composeNodeKey } = await import("../../../graph/node-writer.js");
      raw = await b.reader.getNodeByKey(schema.type, composeNodeKey(schema, { name: cfg.name }), cfg.namespace);
      if (!raw) return stepFailed(`node not found: ${schema.type} "${cfg.name}"`);
    }
    const properties = (raw.properties ?? {}) as Record<string, any>;
    // Edge-type connectivity. Best effort — never fail the whole call.
    let edges: Record<string, number> = {};
    try {
      edges = edgeCountMap(await b.reader.connectionCounts(raw.ref_id, cfg.namespace));
    } catch {
      // edges stays {}
    }
    const stepCtx = ctx as StepContext<StrutCapabilities> | undefined;
    const seeded = raw.node_type === "Concept" ? (await seededMapFor(stepCtx, [raw.ref_id])).get(raw.ref_id) : undefined;
    const out = {
      ref_id: raw.ref_id,
      node_type: raw.node_type,
      name: deriveNodeName(raw, properties),
      ...(raw.created_at ? { created_at: raw.created_at } : {}),
      ...(raw.updated_at ? { updated_at: raw.updated_at } : {}),
      ...(raw.created_by ? { created_by: raw.created_by } : {}),
      properties: raw.properties,
      edges,
      ...deletedOut((raw.properties ?? {})["deleted_at"]),
      ...(seeded ?? {}),
    };
    // Provenance: the node that was asked for — never its table of contents.
    const read = [{ ref_id: raw.ref_id, node_type: raw.node_type, name: out.name, ...(await conceptVersion(b, raw, !!stepCtx?.trial)), ...(seeded ?? {}) }];
    if (!cfg.children) return withAccessedNodes(out, read);

    // Along one edge type: where this node sits, and its table of contents
    // two levels deep. A node's name and description are its type's title
    // and description fields (a StrutStep's title is its step_type, not its
    // description).
    const keys = new Map<string, { title?: string; description: string }>();
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const hop = async (ref_id: string, direction: "forward" | "reverse", cap: number) => {
      const data = await b.reader.neighbors(ref_id, {
        edge_types: [edgeName(cfg.children!)],
        direction,
        limit: cap + 1,
        namespace: cfg.namespace,
        ...(cfg.include_deleted ? { include_deleted: true } : {}),
      });
      const nodes: Array<{ ref_id: string; node_type: string; name: string; description?: string }> = [];
      for (const n of data.nodes ?? []) {
        if (n.ref_id === ref_id) continue;
        const p = (n.properties ?? {}) as Record<string, any>;
        const type = n.node_type ?? "unknown";
        if (!keys.has(type)) {
          const schema = await b.schemas.schema(type);
          keys.set(type, { title: schema?.title_key, description: schema?.description_key || "description" });
        }
        const k = keys.get(type)!;
        const description = text(p[k.description]);
        nodes.push({ ref_id: n.ref_id, node_type: type, name: nodeTitle(p, k.title) || deriveNodeName(n, p), ...(description ? { description: cutDescription(description) } : {}) });
      }
      nodes.sort((a, c) => a.name.localeCompare(c.name) || a.ref_id.localeCompare(c.ref_id));
      return { nodes: nodes.slice(0, cap), more: nodes.length > cap };
    };
    const { paths, children: top, more } = await contentsOf(raw.ref_id, hop);
    const childSeeded = await seededMapFor(stepCtx, top.filter((n) => n.node_type === "Concept").map((n) => n.ref_id));
    const children = top.map((c) => ({ ...c, ...(childSeeded.get(c.ref_id) ?? {}) }));
    return withAccessedNodes({ ...out, ...(paths.length ? { paths } : {}), children, ...(more ? { children_truncated: true } : {}) }, read);
  } catch (e) {
    return errText("graph/graph-get", e);
  }
}
