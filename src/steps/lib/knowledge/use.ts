import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import editNode from "../graph/edit-node.js";
import { graphCtx } from "../graph/_shared.js";
import { randomUUID } from "node:crypto";
import type { OwnPagesChange, TrialsCapability } from "../../../trials.js";
import { launchOnce, requireJobLaunch } from "../job/_shared.js";
import { isAdminPage, proposerOf, requireAdminPage, requireTree, requireTrials } from "./_shared.js";

/**
 * A wording put on main by a person. Either a test's other side
 * (plans/claim-trials.md §5; Contract §2), what a person does when the change
 * did better — for a multi-Concept test, the graph's Concepts change in one
 * transaction (all or none), and a Concept from git becomes a proposal into
 * its checkout (the call refused before any write when one has no writable
 * checkout) — or a Concept's text as an admin wrote it in place in the
 * Knowledge app (`ref_id` with `docs` and/or `description`), which is
 * `graph/edit-node`'s change, so its rules hold: the docs replaced through
 * `edits`, the history keeping it, a page from git a proposal into its file
 * (or skipped, saying why). Restricted to an admin's Knowledge screen or an
 * accepted admin proposal (`ctx.proposal`); never called directly by a job
 * or inside a trial.
 *
 * A job's call (an `Experiment`, plans/job-evals.md item 6) is the person's
 * Use it card: never offered while the test still runs. A page strut ships,
 * on a server that cannot write it, is changed by a pull request to strut's
 * repository: accepting starts a job that opens it with the files as the
 * test left them.
 */
export default defineStep({
  type: "knowledge/use",
  effect: "write",
  approver: "admin",
  description:
    "Put a wording on main. `test`: apply a test's other wording (or all multi-Concept changes) (knowledge/test made the test). Ordinary Concepts land at once: { ok, landed }. Concepts whose text comes from git become proposals into their writable checkouts ({ ok, proposed }), or the whole call is refused before any write where any git-sourced Concept lacks one. " +
    "`ref_id` with `docs` and/or `description`: a Concept's text as a person wrote it, whole, in place — graph/edit-node's change and answer (a page from git becomes a proposal, or is skipped, and the answer's note says so). " +
    "Strut's own pages, where this server cannot write them, become a job that opens a pull request with the changed files ({ ok, pullRequest: { job } }). " +
    "Only strut's own admin page or an accepted admin proposal may call it; a job's call is a card the person accepts, offered only once every pair of the test is judged.",
  input: z.object({
    test: z.string().optional().describe("The test, by id."),
    ref_id: z.string().optional().describe("Instead of a test: the Concept to write, by ref_id."),
    docs: z.string().optional().describe("With ref_id: the Concept's whole text as it is to read."),
    description: z.string().optional().describe("With ref_id: its one line."),
  }),
  output: z.any(),
  // No card while the test runs: Use it waits for its last pair.
  async answerGated(cfg, ctx: StepContext) {
    const trials = (ctx?.services as { trials?: Pick<TrialsCapability, "running"> } | undefined)?.trials;
    if (cfg.test && trials?.running?.(cfg.test)) return `knowledge/use: test ${cfg.test} is still running; Use it is offered once every pair is judged`;
    return undefined;
  },
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/use is refused inside a trial");
    if (!isAdminPage(ctx) && !ctx?.proposal) requireAdminPage(ctx, "knowledge/use");
    if (cfg.ref_id) return writePage({ ref_id: cfg.ref_id, docs: cfg.docs, description: cfg.description }, ctx as StepContext<StrutCapabilities>);
    if (!cfg.test) throw new Error("knowledge/use: name a `test`, or a Concept's `ref_id` with its `docs` or `description`");
    const r = await requireTrials(ctx, "knowledge/use").use({ test: cfg.test, ...(ctx.actor ? { by: ctx.actor } : {}), proposer: proposerOf(ctx) });
    if (!("ok" in r)) throw new Error(r.error);
    if (!r.pullRequest) return r;
    const { pullRequest, ...rest } = r;
    return { ...rest, pullRequest: await openPullRequest(cfg.test, pullRequest, ctx) };
  },
});

/** Strut's own pages, changed by a job that opens a pull request with their files. */
async function openPullRequest(test: string, change: OwnPagesChange, ctx: StepContext): Promise<{ job: string; repository: string; files: string[] }> {
  const url = /^https?:\/\//.test(change.repository) ? change.repository : `https://${change.repository}`;
  const files = change.files.map((f) => (f.text === null ? `- remove \`${f.path}\`` : `- \`${f.path}\`, whole:\n\n\`\`\`\`markdown\n${f.text.trimEnd()}\n\`\`\`\``)).join("\n\n");
  const prompt =
    `Open a pull request to ${url} against its default branch that changes these files, exactly as given, and nothing else. ` +
    `They are pages of strut's own that won test ${test} on this server; this server cannot write them itself. ` +
    `Title it "Pages from test ${test}" and say in its body that the test chose this wording.\n\n${files}`;
  const job = randomUUID();
  await launchOnce(ctx, requireJobLaunch(ctx.services), { job, title: `Pages from test ${test}`, workflow: "job", input: { prompt, repos: [url] } });
  return { job, repository: url, files: change.files.map((f) => f.path) };
}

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
