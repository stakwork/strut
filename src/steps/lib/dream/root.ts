import { z } from "zod";
import { MEMORY_ROOTS, type ConceptFiles } from "../../../concept-seed.js";
import { defineStep, type StepContext } from "../../../core.js";

/** What the dream tended before a server could seed another root, and still
 *  asks for where none was seeded: dream/turns then says there is none. */
const DEFAULT_ROOT = "Personal";

/**
 * Which tree a dream tends: the one it was given, else the root this server
 * seeded (`createStrut`'s `concepts`). A server's schedule for the dream is
 * installed once, with no input, so the answer is worked out as it runs.
 */
export default defineStep({
  type: "dream/root",
  effect: "read",
  // The dream's own, beside dream/turns.
  sealed: true,
  description: "The tree a dream tends: { name }, its root Concept's name. `root` when it is given, else the root this server seeded (`Personal`, `Organization`).",
  input: z.object({ root: z.string().optional().describe("The root Concept's name, when the dream was given one.") }),
  output: z.object({ name: z.string() }),
  async run(cfg, ctx: StepContext) {
    const given = cfg.root?.trim();
    if (given) return { name: given };
    const files = (ctx?.services as { conceptFiles?: ConceptFiles } | undefined)?.conceptFiles;
    for (const name of Object.keys(MEMORY_ROOTS)) if (await files?.get(name)) return { name };
    return { name: DEFAULT_ROOT };
  },
});
