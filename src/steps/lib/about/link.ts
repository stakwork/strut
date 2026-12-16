import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ABOUT_NODE_MAX, ABOUT_WHY_MAX } from "../../../about.js";
import { changeAbout } from "./_shared.js";

/**
 * Link a chat or a job to a graph node (plans/work-about-a-node.md): the
 * link is kept on the chat's or the job's record, and conversation/get and
 * job/get name the node and the app that opens it. In a page's own call it
 * is the viewer's, on a chat they may read; in a workflow's run it is the
 * workflow's, on any chat or job, and it may not bring back a link a person
 * removed.
 */
export default defineStep({
  type: "about/link",
  effect: "write",
  description:
    "Link a chat (`chat`: its session id) or a job (`job`) to a graph node (`node`: its ref_id), with `why` in a few words. " +
    "The chat and the job then show the node, and conversation/list { about } and job/list { about } find them by it. " +
    "A link that is there changes nothing. A link a person removed is linked again only by a person, never by a workflow's run. " +
    "Returns { about }: the chat's or job's links.",
  input: z.object({
    node: z.string().min(1).max(ABOUT_NODE_MAX).describe("The node's ref_id."),
    chat: z.string().min(1).optional().describe("The chat's session id. One of chat or job."),
    job: z.string().min(1).optional().describe("The job's id. One of chat or job."),
    why: z.string().max(ABOUT_WHY_MAX).optional().describe("Why it is about the node, in a few words: shown beside the link."),
  }),
  output: z.object({ about: z.array(z.any()) }),
  run: (cfg, ctx: StepContext) => changeAbout(cfg, ctx, false),
});
