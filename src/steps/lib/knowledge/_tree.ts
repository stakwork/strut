import type { StrutCapabilities } from "../../../capabilities.js";
import { workflowOf, type StepContext } from "../../../core.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { graphCtx } from "../graph/_shared.js";

type Graph = Awaited<ReturnType<typeof graphCtx>>;

/** The root of the tree the calling dream tends, as its own run worked it out
 *  (`dream/root`, off the run's log), or null for any other caller. An
 *  accepted proposal is still the dream's that made it. */
export async function tendedRoot(ctx: StepContext<StrutCapabilities>): Promise<string | null> {
  const { workflow, runId } = ctx.proposal?.by ?? { workflow: workflowOf(ctx), runId: ctx.runId };
  return (await ctx.services.knowledge?.tends(workflow, runId)) ?? null;
}

/**
 * Why a dream may not take this Concept, or its text, out of the tree with
 * `root`, or undefined when it may. Its tree is what is under that root by
 * PARENT_OF, however deep: never the root, never a Concept that is listed
 * anywhere else too, never one whose text comes from git or a package, never
 * a node that is no Concept.
 */
export async function takeRefused(ref_id: string, root: string, ctx: StepContext<StrutCapabilities>): Promise<string | undefined> {
  const b = await graphCtx(ctx);
  const node = await b.reader.getNode(ref_id).catch(() => null);
  if (!node) return `no Concept has the ref_id ${ref_id}`;
  const name = node.name ?? ref_id;
  if (node.node_type !== CONCEPT_TYPE) return `${name} is a ${node.node_type}, not a Concept`;
  // A branch's copy carries no stamp: there main's Concept of the name says.
  const sources = ctx.services.conceptSources;
  const source = ctx.branch ? (await sources?.fromGit([name]))?.get(name) : await sources?.fromGitByRef(ref_id);
  if (source || node.properties["unique_source_id"]) return `the text of ${name} comes from git${source ? ` (${source.set}${source.file})` : ""}`;
  const tree = await ctx.services.knowledge?.tree(root);
  const in_ = new Map(tree?.map((c) => [c.ref_id, c]));
  if (!in_.has(ref_id)) return `${name} is not in the tree you tend, the Concepts under ${root}`;
  if (tree![0]!.ref_id === ref_id) return `${name} is the root of the tree you tend`;
  const { edges } = await b.reader.neighbors(ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "reverse", limit: 1000 });
  if (edges.some((e) => !in_.has(e.source))) return `${name} is also listed under a Concept outside the tree you tend`;
  return undefined;
}

/** The Concepts a page lists under it by PARENT_OF, however deep, by ref_id. */
async function below(b: Graph, ref_id: string): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let level = [ref_id]; level.length; ) {
    const next: string[] = [];
    for (const id of level) {
      const { edges } = await b.reader.neighbors(id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "forward", limit: 1000 });
      for (const e of edges) if (!seen.has(e.target)) next.push(e.target), seen.add(e.target);
    }
    level = next;
  }
  return seen;
}

/**
 * Why this Concept may not be MOVED from the parent `from` to `to`
 * (knowledge/add-page's `from`), or undefined when it may. It is listed
 * under `from` now (a root is listed nowhere), and `to` is neither it nor
 * under it. A dream moves only inside the tree it tends: the Concept, never
 * that tree's root, and the parent it leaves are in it, and so is the one it
 * goes to, unless that one lists it already, where only the listing under
 * `from` goes. Whether its text comes from git is add-page's own rule, as for
 * any call that names an existing Concept.
 */
export async function moveRefused(ref_id: string, from: string, to: string, ctx: StepContext<StrutCapabilities>): Promise<string | undefined> {
  const b = await graphCtx(ctx);
  const node = await b.reader.getNode(ref_id).catch(() => null);
  if (!node) return `no Concept has the ref_id ${ref_id}`;
  const name = node.name ?? ref_id;
  const nameOf = async (id: string) => (await b.reader.getNode(id).catch(() => null))?.name ?? id;
  const { edges } = await b.reader.neighbors(ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "reverse", limit: 1000 });
  const parents = new Set(edges.map((e) => e.source));
  if (!parents.size) return `${name} is a root: it is listed under no Concept`;
  if (!parents.has(from)) return `${name} is not listed under ${await nameOf(from)}`;
  const root = await tendedRoot(ctx);
  if (root) {
    const tree = (await ctx.services.knowledge?.tree(root)) ?? [];
    const in_ = new Set(tree.map((c) => c.ref_id));
    if (!in_.has(ref_id)) return `${name} is not in the tree you tend, the Concepts under ${root}`;
    if (tree[0]?.ref_id === ref_id) return `${name} is the root of the tree you tend`;
    if (!in_.has(from)) return `${await nameOf(from)} is not in the tree you tend, the Concepts under ${root}`;
    if (!in_.has(to) && !parents.has(to)) return `${await nameOf(to)} is not in the tree you tend, the Concepts under ${root}`;
  }
  if (to === ref_id) return `${name} is never moved under itself`;
  if ((await below(b, ref_id)).has(to)) return `${await nameOf(to)} is under ${name}: a Concept is never moved under itself`;
  return undefined;
}
