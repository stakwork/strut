import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { pathSegs, seg, staffCall } from "./_door.js";

/** `staff/tutorial-file`: Upload (PUT) or read (GET) a skill's tutorial image file. */
export default defineStep({
  type: "staff/tutorial-file",
  effect: "write",
  description:
    "Upload or read a skill's tutorial image file (PUT / GET /tasks/skills/:slug/files/<path>). " +
    "With `base64`, uploads the bytes and answers { ok: true, skill, path, bytes, mediaType }; without `base64`, reads it and answers { mediaType, data } (base64). " +
    "Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    skill: z.string().min(1),
    path: z.string().min(1),
    base64: z.string().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const url = `/tasks/skills/${seg(cfg.skill)}/files/${pathSegs(cfg.path)}`;
    if (cfg.base64 !== undefined) {
      return staffCall(ctx, "staff/tutorial-file", "PUT", url, new Uint8Array(Buffer.from(cfg.base64, "base64")));
    }
    return staffCall(ctx, "staff/tutorial-file", "GET", url);
  },
});
