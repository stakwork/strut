import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * A job's plan as the graph holds it (plans/plan-nodes.md): the items its
 * `plan.md` lists, as the projector wrote them at the end of the job's last
 * turn, each with the items it comes after and the jobs it was done in, for
 * a card to draw (Jamie's chart on a plan job's card). Null where there is
 * no graph, or it holds no plan of that job.
 */
export default defineStep({
  type: "job/plan",
  effect: "read",
  description:
    "A job's plan, as the graph holds it from its plan.md: { title, items: [{ id, title, state, after, jobs }] } in the plan's order — " +
    "state is planned | later | done | dropped, `after` the ids of the items it comes after, `jobs` the ids of the jobs it was done in (started when it has one). " +
    "Null when the job keeps no plan here.",
  input: z.object({
    job: z.string().describe("The job id, from job/list."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (!ctx?.services?.graph) return null;
    const [{ graphCtx }, { readPlan }] = await Promise.all([import("../graph/_shared.js"), import("../../../graph/plans.js")]);
    return readPlan(await graphCtx(ctx), cfg.job);
  },
});
