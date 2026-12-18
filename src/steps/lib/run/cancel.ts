import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { isAdmin } from "../../../proposals.js";
import { requireRuns, inFrame, callerOf } from "./_shared.js";

export default defineStep({
  type: "run/cancel",
  description:
    "Cancel a run that is LIVE in this process (POST …/runs/:runId/cancel): cooperative — it stops at its next step boundary and finalizes as cancelled — unless `force` is true, which also abandons any step still executing (for a run stuck `cancelling` on a step that never returns; the step's code is not killed). Returns { ok: true, runId, state }; a run that already finished, or is not live, is an error naming its status. A robot's run (launched by a paired device) is cancelled only by that robot, an admin, or the server's key.",
  input: z.object({
    workflow: z.string().describe("The workflow name."),
    runId: z.string().describe("The run id."),
    force: z.boolean().optional().describe("Abandon in-flight steps too, for a stuck run. Default false."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    // An admin may stop a robot's run; a member who drives the robot may not.
    const by = { ...callerOf(ctx), ...((await isAdmin(ctx)) === true ? { admin: true } : {}) };
    const r = await requireRuns(ctx.services).cancel(await inFrame(cfg, ctx), by);
    if (!r.ok) throw new Error(r.error);
    return r;
  },
});
