import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";

/**
 * LOCK an edit of a team's package here, or unlock it (plans/
 * private-registry.md §3). A team's package is one followed from a peer's
 * `main`, which the people linked to that box push to. When a teammate's
 * push changes an item that is edited here, the team's version wins: it
 * becomes active and the edit is set aside in the item's history. A locked
 * edit stays active instead, and a later push of it replaces the team's
 * change, which its card says.
 *
 * Nothing leaves this server, so it asks nothing (as package/commit-message).
 */
export default defineStep({
  type: "package/lock",
  effect: "write",
  description:
    "Lock an edit of a team's package here (one followed from the box this server is linked to), or unlock it. " +
    "When a teammate's push changes an item edited here, the team's version becomes active and the edit is set aside in the item's version history. A locked edit stays active instead; a later package/push of it replaces the team's change, and its card says so. " +
    "Only when the person asks to keep theirs. An edit that was already set aside is not brought back by a lock: make its version active again first (its history), then lock it. Nothing leaves this server.",
  input: z.object({
    package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The team's package, `publisher/name`."),
    name: z.string().min(1).describe("The edited item: a workflow's, step's or app's full name (acme/tool/report), or a Concept page's name."),
    kind: z.enum(["workflow", "step", "app", "concept"]).optional().describe("Only when two edited items share the name."),
    locked: z.boolean().optional().describe("false unlocks it. Left out: lock."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const door = ctx.services?.packages?.lock;
    if (!door) throw new Error("package/lock needs strut's package door (ctx.services.packages.lock); the standard strut server provides it.");
    return door(cfg.package, { name: cfg.name, ...(cfg.kind ? { kind: cfg.kind } : {}) }, cfg.locked !== false);
  },
});
