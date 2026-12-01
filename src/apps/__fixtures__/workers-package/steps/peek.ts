import { z, defineStep } from "strut";

/** What a package's own step's bag holds: never an admin door. */
export default defineStep({
  type: "acme/staff/peek",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    const s = (ctx.services ?? {}) as Record<string, unknown>;
    return { app: ctx.app?.name ?? null, staff: !!s["staffAdmin"], earnings: !!s["earningsAdmin"], sphinx: !!s["sphinx"] };
  },
});
