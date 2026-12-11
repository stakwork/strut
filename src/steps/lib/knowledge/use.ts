import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import editNode from "../graph/edit-node.js";
import { graphCtx } from "../graph/_shared.js";
import { proposerOf, requireAdminPage, requireTree, requireTrials } from "./_shared.js";

/**
 * A wording put on a page by a person, from strut's own page shown to an
 * admin. Either a test's other wording (plans/claim-trials.md §5), what a
 * person does when the change did better — the test stays, and reads from
 * the page's new wording from then on — or the page's text as the person
 * wrote it in place (`ref_id` with `docs` and/or `description`), which is
 * `graph/edit-node`'s change, so its rules hold. Either way an ordinary
 * page is written at once, and the history keeps it. A page whose text
 * comes from git is never changed in the graph (src/concept-sources.ts):
 * where strut can write its file the change becomes a proposal, and
 * elsewhere it is refused (or, for a person's text, skipped), saying why.
 */
export default defineStep({
  type: "knowledge/use",
  effect: "write",
  description:
    "Put a wording on a page. `test`: a test's other wording (knowledge/test made the test): { ok, landed } or, for a page from git, { ok, proposed }. " +
    "`ref_id` with `docs` and/or `description`: the page's text as a person wrote it, whole, in place — graph/edit-node's change and answer (a page from git becomes a proposal, or is skipped, and the answer's note says so). " +
    "Only strut's own page shown to an admin may call it.",
  input: z.object({
    test: z.string().optional().describe("The test, by id."),
    ref_id: z.string().optional().describe("Instead of a test: the page to write, by ref_id."),
    docs: z.string().optional().describe("With ref_id: the page's whole text as it is to read."),
    description: z.string().optional().describe("With ref_id: its one line."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    requireAdminPage(ctx, "knowledge/use");
    if (cfg.ref_id) return writePage({ ref_id: cfg.ref_id, docs: cfg.docs, description: cfg.description }, ctx as StepContext<StrutCapabilities>);
    if (!cfg.test) throw new Error("knowledge/use: name a `test`, or a page's `ref_id` with its `docs` or `description`");
    const r = await requireTrials(ctx, "knowledge/use").use({ test: cfg.test, ...(ctx.actor ? { by: ctx.actor } : {}), proposer: proposerOf(ctx) });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});

/** The page's text as a person wrote it, as one graph/edit-node change: the
 *  docs it had replaced whole (an `edits` entry, as a page with docs takes
 *  them), new docs set on a page with none, the description set. */
async function writePage(page: { ref_id: string; docs?: string | undefined; description?: string | undefined }, ctx: StepContext<StrutCapabilities>) {
  requireTree(ctx, "knowledge/use");
  const b = await graphCtx(ctx);
  const node = await b.reader.getNode(page.ref_id);
  if (!node || node.node_type !== "Concept") throw new Error(`knowledge/use: no Concept ${page.ref_id}`);
  const had = typeof node.properties["docs"] === "string" ? (node.properties["docs"] as string) : "";
  const node_data: Record<string, unknown> = {};
  const edits: Array<{ property: string; old: string; new: string }> = [];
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
