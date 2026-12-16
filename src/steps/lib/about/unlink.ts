import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ABOUT_NODE_MAX } from "../../../about.js";
import { changeAbout } from "./_shared.js";

/**
 * Unlink a chat or a job from a graph node (plans/work-about-a-node.md).
 * The removal is kept, so a workflow's run never links it again; a person
 * may (about/link in a page).
 */
export default defineStep({
  type: "about/unlink",
  effect: "write",
  description:
    "Unlink a chat (`chat`: its session id) or a job (`job`) from a graph node (`node`: its ref_id). " +
    "The removal is kept: a workflow's run never links it again, a person may. Unlinking what was never linked keeps the removal too. " +
    "Returns { about }: the chat's or job's links.",
  input: z.object({
    node: z.string().min(1).max(ABOUT_NODE_MAX).describe("The node's ref_id."),
    chat: z.string().min(1).optional().describe("The chat's session id. One of chat or job."),
    job: z.string().min(1).optional().describe("The job's id. One of chat or job."),
  }),
  output: z.object({ about: z.array(z.any()) }),
  run: (cfg, ctx: StepContext) => changeAbout(cfg, ctx, true),
});
