import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import editNode from "../graph/edit-node.js";
import { graphCtx } from "../graph/_shared.js";
import { isAdminPage, proposerOf, requireAdminPage, requireTree, requireTrials } from "./_shared.js";

/**
 * A wording put on main by a person. Either a test's other side
 * (plans/claim-trials.md §5; Contract §2), what a person does when the change
 * did better — for a multi-Concept test, the graph's Concepts change in one
 * transaction (all or none), and a Concept from git becomes a proposal into
 * its checkout (the call refused before any write when one has no writable
 * checkout) — or a Concept's text as an admin wrote it in place in the
 * Knowledge app (`ref_id` with `name`, `docs` and/or `description`), which is
 * `graph/edit-node`'s change, so its rules hold: the docs replaced through
 * `edits`, the history keeping it, a page from git a proposal into its file
 * (or skipped, saying why). Restricted to an admin's Knowledge screen or an
 * accepted admin proposal (`ctx.proposal`); never called directly by a job
 * or inside a trial.
 */
export default defineStep({
  type: "knowledge/use",
  effect: "write",
  approver: "admin",
  description:
    "Put a wording on main. `test`: apply a test's other wording (or all multi-Concept changes) (knowledge/test made the test). Ordinary Concepts land at once: { ok, landed }. Concepts whose text comes from git become proposals into their writable checkouts ({ ok, proposed }), or the whole call is refused before any write where any git-sourced Concept lacks one. " +
    "`ref_id` with `name`, `docs` and/or `description`: a Concept's name and text as a person wrote them, whole, in place — graph/edit-node's change and answer (a page from git becomes a proposal, or is skipped, and the answer's note says so). " +
    "Only strut's own admin page or an accepted admin proposal may call it.",
  input: z.object({
    test: z.string().optional().describe("The test, by id."),
    ref_id: z.string().optional().describe("Instead of a test: the Concept to write, by ref_id."),
    name: z.string().optional().describe("With ref_id: its name."),
    docs: z.string().optional().describe("With ref_id: the Concept's whole text as it is to read."),
    description: z.string().optional().describe("With ref_id: its one line."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/use is refused inside a trial");
    if (!isAdminPage(ctx) && !ctx?.proposal) requireAdminPage(ctx, "knowledge/use");
    if (cfg.ref_id) return writePage({ ref_id: cfg.ref_id, name: cfg.name, docs: cfg.docs, description: cfg.description }, ctx as StepContext<StrutCapabilities>);
    if (!cfg.test) throw new Error("knowledge/use: name a `test`, or a Concept's `ref_id` with its `name`, `docs` or `description`");
    const r = await requireTrials(ctx, "knowledge/use").use({ test: cfg.test, ...(ctx.actor ? { by: ctx.actor } : {}), proposer: proposerOf(ctx) });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});

/** The page's name and text as a person wrote them, as one graph/edit-node
 *  change: the docs it had replaced whole (an `edits` entry, as a page with
 *  docs takes them), new docs set on a page with none, the name and
 *  description set. */
async function writePage(page: { ref_id: string; name?: string | undefined; docs?: string | undefined; description?: string | undefined }, ctx: StepContext<StrutCapabilities>) {
  requireTree(ctx, "knowledge/use");
  const b = await graphCtx(ctx);
  const node = await b.reader.getNode(page.ref_id);
  if (!node || node.node_type !== "Concept") throw new Error(`knowledge/use: no Concept ${page.ref_id}`);
  const had = typeof node.properties["docs"] === "string" ? (node.properties["docs"] as string) : "";
  const node_data: Record<string, unknown> = {};
  const edits: Array<{ property: string; old: string; new: string }> = [];
  if (page.name !== undefined) {
    const trimmed = page.name.trim();
    if (!trimmed) throw new Error("knowledge/use: Concept name cannot be empty");
    const hadName = typeof node.properties["name"] === "string" ? (node.properties["name"] as string) : (node.name ?? "");
    if (trimmed !== hadName) node_data["name"] = trimmed;
  }
  if (page.docs !== undefined && page.docs.trim() !== had.trim()) {
    if (had.trim()) edits.push({ property: "docs", old: had, new: page.docs });
    else node_data["docs"] = page.docs;
  }
  const line = typeof node.properties["description"] === "string" ? (node.properties["description"] as string) : "";
  if (page.description !== undefined && page.description.trim() !== line.trim()) node_data["description"] = page.description;
  if (!edits.length && !Object.keys(node_data).length) return { status: "unchanged", ref_id: page.ref_id };
  const r = await editNode.run({ ref_id: page.ref_id, ...(Object.keys(node_data).length ? { node_data } : {}), ...(edits.length ? { edits } : {}) }, ctx);
  if (typeof r === "string") throw new Error(r);
  return r;
}
