import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { INVITE_CHANNELS } from "../../../payments/invites.js";
import { query, staffCall } from "./_door.js";

/** `staff/invites` (plans/human-steps.md §5.8): Strut-native PWA invites and Sphinx daemon invites. */
export default defineStep({
  type: "staff/invites",
  effect: "read",
  description:
    "Worker invites (GET /tasks/invites): { invites, sats, why? } — newest first, combining Strut-native PWA invites (channel: \"pwa\", status: unused|used|expired|revoked, maxUses, useCount, usedBy, usedAt, revokedAt) and Sphinx daemon invites (channel: \"sphinx\", status: sending|ready|failed|used|cancelled). Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    channel: z.enum(INVITE_CHANNELS).optional().describe("Optional channel filter (\"pwa\" or \"sphinx\")."),
    status: z.string().min(1).optional().describe("Optional status filter."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/invites", "GET", `/tasks/invites${query({ channel: cfg.channel, status: cfg.status })}`);
  },
});
