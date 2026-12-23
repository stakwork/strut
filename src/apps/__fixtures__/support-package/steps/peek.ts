import { z, defineStep } from "strut";

/** Whether this call's bag holds Support. */
export default defineStep({
  type: "acme/desk/peek",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return { app: ctx.app?.name ?? null, sphinx: !!(ctx.services as Record<string, unknown>)["sphinx"], staff: !!(ctx.services as Record<string, unknown>)["staffAdmin"] };
  },
});
