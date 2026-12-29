import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/set-active-version",
  description:
    "Roll back: make an earlier version of a workflow or custom step the active one. Publishes nothing and keeps every version. Use it instead of republishing old source.",
  input: z.object({
    kind: z.enum(["workflow", "step"]).describe("A workflow or a custom step"),
    name: z.string().describe("Workflow name or custom step type"),
    version: z.string().describe("Version label, e.g. 'v2'"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).setActiveVersion(cfg.kind, cfg.name, cfg.version);
  },
});
