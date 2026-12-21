import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { messageDoor } from "./_shared.js";

export default defineStep({
  type: "message/get",
  effect: "read",
  description: "Read one inbox message (`StrutMessage` node) by its id for the current actor: `{ message }` (or `null` when not found).",
  input: z.object({
    id: z.string().trim().min(1).describe("Message id (StrutMessage ref_id)."),
  }),
  output: z.object({
    message: z.any().nullable(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const { inbox, actor } = messageDoor("message/get", ctx);
    const message = await inbox.get(actor, cfg.id);
    return { message };
  },
});
