import { hostConcepts, MEMORY_ROOTS } from "../concept-seed.js";

/** A stand-in for a server that keeps a memory: its wired backend, Concepts
 *  by name, each with the names under it, and where each page comes from.
 *  `at` is when a page was made; `stamp` whose seed it is, none a person's. */
export function memoryStandIn() {
  const own = MEMORY_ROOTS["Organization"]!.prefix;
  const pages: Record<string, { description?: string; docs?: string; under?: string[]; at?: number; stamp?: string }> = {
    Organization: { description: "The root.", docs: "What this organization knows.", under: ["Goals", "Recent Events"], stamp: own },
    Goals: { description: "What the work is for", under: ["Ship the store"] },
    "Recent Events": { description: "What happened" },
    "Ship the store": { description: "Never in the root's list: a level too deep" },
  };
  const state = { failing: false };
  const node = (name: string) => ({ ref_id: name, node_type: "Concept", ...(pages[name]!.at ? { created_at: pages[name]!.at } : {}), properties: { name, description: pages[name]!.description, docs: pages[name]!.docs } });
  const graph = {
    reader: {
      getNodeByKey: async (_type: string, key: string) => {
        if (state.failing) throw new Error("the graph is down");
        const name = Object.keys(pages).find((n) => key === `concept-${n.toLowerCase().replace(/[^a-z0-9]/g, "")}`);
        return name ? node(name) : null;
      },
      connectionCounts: async () => [],
      neighbors: async (ref: string, o: { direction: string; limit?: number }) => ({
        nodes: (o.direction === "forward" ? (pages[ref]!.under ?? []) : Object.keys(pages).filter((n) => pages[n]!.under?.includes(ref))).slice(0, o.limit).map(node),
      }),
      outgoing: async (refs: string[], _edge: string, limit?: number) => {
        if (state.failing) throw new Error("the graph is down");
        return refs.flatMap((source) => (pages[source]?.under ?? []).map((name) => ({ source, node: node(name) }))).slice(0, limit);
      },
    },
    schemas: { schema: async (t: string) => (t === "Concept" ? { type: "Concept", key_spec: "concept-name" } : null) },
  };
  const from = (names: Iterable<string>) => new Map([...names].flatMap((name) => (pages[name]?.stamp ? [[name, { name, set: pages[name]!.stamp!, file: `${name}.md` }] as const] : [])));
  const conceptSources = { fromGit: async (names: Iterable<string>) => from(names), fromGitByRefs: async (refs: Iterable<string>) => from(refs) };
  return { pages, state, graph, conceptSources, sets: hostConcepts({ organization: true }).sets };
}
