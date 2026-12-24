import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { pullRequestAt } from "../../../git-hosts.js";
import type { PrChecksCapability, PrState } from "../../../pr-checks.js";

/** How each pull request ended, on its artifact's node (`pr_state`), once: a
 *  pass reads it again for a week. One that is open has none, and an artifact
 *  that is another pull request by now is left alone. A graph with no such
 *  node is left as it is, and nothing here fails the pass. */
async function keepStates(graph: GraphBackend, states: readonly PrState[]): Promise<void> {
  const { composeNodeKey } = await import("../../../graph/node-writer.js");
  const { getStrutSchema } = await import("../../../graph/strut-schemas.js");
  const schema = getStrutSchema("StrutArtifact")!;
  for (const { job, artifact, url, state } of states) {
    try {
      const node = await graph.reader.getNodeByKey("StrutArtifact", composeNodeKey(schema, { job_id: job, artifact_id: artifact }));
      const at = typeof node?.properties["url"] === "string" ? pullRequestAt(node.properties["url"]) : null;
      if (!node || (at && at.url !== url) || (node.properties["pr_state"] ?? "open") === state) continue;
      await graph.nodes.update(node.ref_id, state === "open" ? { remove: ["pr_state"] } : { set: { pr_state: state } });
    } catch (err) {
      console.warn(`[pr-checks] job ${job}: ${artifact} is ${state}, not kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Look at the recent jobs' pull requests now (plans/pr-checks.md): a job
 * whose pull request's checks all finished with one failed gets one turn to
 * fix it, as the person who ran the turn that opened it, and its end wakes
 * that turn's conversation. Strut decides who and what (src/pr-checks.ts);
 * this step only says when. It takes no person and no text, so whoever
 * runs it can only make strut look sooner. strut-github's schedule runs it,
 * and later its webhook with the pull request's URL. A pull request it finds
 * merged or closed is kept as such on the job's artifact in the graph.
 */
export default defineStep({
  type: "job/pr-checks",
  effect: "write",
  description:
    `Read the checks on the pull requests recent jobs delivered, and send each job whose checks failed one turn to fix them ` +
    `(once per pull request, as the person who opened it; its end wakes their conversation): { jobs, sent }. ` +
    `With url, that pull request alone. A call while a pass runs gets that pass's result.`,
  input: z.object({
    url: z.string().optional().describe("A pull request's URL (https://github.com/<owner>/<repo>/pull/<n>, or its page on another forge): look at that one alone."),
  }),
  output: z.object({
    jobs: z.number().describe("Jobs whose pull requests were read."),
    sent: z.number().describe("Jobs sent a turn to fix them."),
  }),
  async run(cfg, ctx) {
    const cap = (ctx?.services as { prChecks?: PrChecksCapability } | undefined)?.prChecks;
    if (!cap) throw new Error("job/pr-checks needs the server's pull request checks (ctx.services.prChecks), which the standard strut server provides");
    const { states, ...out } = await cap.check(cfg.url ? { url: cfg.url } : {});
    const graph = (ctx?.services as { graph?: GraphBackend } | undefined)?.graph;
    if (graph && states) await keepStates(graph, states);
    return out;
  },
});
