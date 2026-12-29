import { z } from "zod";
import type { ConceptFiles } from "../../../concept-seed.js";
import type { ConceptSources } from "../../../concept-sources.js";
import { defineStep, type StepContext } from "../../../core.js";
import { notInReplay } from "./_state.js";

/**
 * Which tree a dream tends: the one it was given, else the root this server
 * seeded (`createStrut`'s `concepts`). A server's schedule for the dream is
 * installed once, with no input, so the answer is worked out as it runs. A
 * Concept somebody made here under a root's name is theirs: it is tended only
 * by a dream that was given it.
 */
export default defineStep({
  type: "dream/root",
  effect: "read",
  // The dream's own, beside dream/turns.
  sealed: true,
  description: "The tree a dream tends: { name }, its root Concept's name. `root` when it is given, else the root this server seeded (`Personal`, `Organization`). It refuses when there is neither: a Concept made here under a root's name is not one.",
  input: z.object({ root: z.string().optional().describe("The root Concept's name, when the dream was given one.") }),
  output: z.object({ name: z.string() }),
  async run(cfg, ctx: StepContext) {
    notInReplay(ctx, "dream/root");
    const given = cfg.root?.trim();
    if (given) return { name: given };
    const { MEMORY_ROOTS } = await import("../../../concept-seed.js");
    const { isStrutsRoot } = await import("../context/_root.js");
    const { conceptFiles, conceptSources } = (ctx?.services ?? {}) as { conceptFiles?: ConceptFiles; conceptSources?: ConceptSources };
    for (const name of Object.keys(MEMORY_ROOTS)) if ((await conceptFiles?.get(name)) && (await isStrutsRoot(name, conceptSources))) return { name };
    throw new Error("dream/root: there is no tree to tend: this server seeded no root of its own (createStrut's `concepts`), and the dream was given none (`root`)");
  },
});
