import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { briefPackagePage } from "../../../packages/indexes.js";

/**
 * One package's PAGE from the store (plans/marketplace.md §7, the store
 * front; §8 on who installs): what `GET /index/packages/:publisher/:name`
 * serves on the index that lists its publisher, read through
 * `ctx.services.packages.get` (src/packages/indexes.ts). A read: the step
 * installs nothing, and its description says so to the model.
 */
export default defineStep({
  type: "package/get",
  effect: "read",
  description:
    "Read one package's page from the store, to see what it holds and does before recommending it or building the same thing. " +
    "`detail` lists its apps, workflows, steps, Concepts, README and the secrets it needs; `can` says whether running it spends money, acts on the world or runs code (a reading of its files, not a check). " +
    "Installing is a person's decision, never yours: propose it with package/install if you have that tool, else give the person its name (publisher/name) to install.",
  input: z.object({
    package: z.string().describe("publisher/name, as package/search gave it"),
    index: z.string().optional().describe("only this followed index (its id)"),
    full: z.boolean().default(false).describe("the whole README and every Concept's docs, not the brief page"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx.services?.packages;
    if (!cap?.get) throw new Error("package/get needs strut's package indexes (ctx.services.packages); the standard strut server provides them.");
    const page = await cap.get(cfg.package, cfg.index ? { index: cfg.index } : {});
    return cfg.full ? page : briefPackagePage(page);
  },
});
