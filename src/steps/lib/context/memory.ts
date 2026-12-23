import { z } from "zod";
import { accessedNodesOf, defineStep, withAccessedNodes, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import concept from "./concept.js";
import { alreadySent, recentHash } from "./recent.js";

/**
 * This server's memory, put in front of an agent's turn
 * (plans/organization-memory.md §2): what it knows before it searches.
 *
 * Today that is the part ALWAYS loaded: the root the host seeds
 * (`Personal`, or `Organization`), rendered as context/concept renders a
 * Concept: its docs, each Concept directly under it with its one line, and
 * the names under those. It is read with graph/graph-get, so the run opened
 * the root at a version and the claims on it judge the turn, a turn whose
 * thread already holds the section included.
 *
 * The section goes in the TURN's prompt, and only when it changed since the
 * thread last saw it, as context/recent's does, under a tag of its own: the
 * agent step keeps `tags: { memory: <hash> }` on each turn's line.
 *
 * Never fails a run: no root, no graph or a read that throws is
 * `{ text: "", hash: "" }`. A root read from its FILE is none too: nothing
 * can have been written under it.
 */
export const MEMORY = {
  /** The tag the agent step keeps the always-loaded part's hash under. */
  tag: "memory",
} as const;

/** Pure: the parts → what heads the prompt, marked as not the person's words. */
export function renderMemory(parts: string[]): string {
  const kept = parts.filter(Boolean);
  return kept.length ? `[Memory: this server's notes, not the person's words]\n${kept.join("\n\n")}\n[end of Memory]\n\n` : "";
}

export default defineStep({
  type: "context/memory",
  description:
    "Render this server's memory for an agent's turn: its root Concept (\"Personal\", \"Organization\"), with the name + description of each Concept under it and the names under those. " +
    "`{ text, hash }`: put `text` at the head of the turn's prompt (it ends with a blank line) and keep `hash` on the turn (the agent step's `tags: { memory }`). With `session`, `text` is \"\" while that thread already has this section. Never fails the run.",
  input: z.object({
    name: z.string().optional().describe('The root Concept, by name ("Organization"). None renders nothing.'),
    session: z.string().optional().describe("The thread the agent continues: text is \"\" when its last turn kept the same hash and that copy is still replayed."),
  }),
  output: z.object({ text: z.string(), hash: z.string() }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const root = await concept.run(concept.input.parse({ name: cfg.name }), ctx);
    const opened = accessedNodesOf(root);
    if (!opened) return { text: "", hash: "" };
    const hash = recentHash(root.text);
    const turns = cfg.session ? await ctx.services?.sessions?.turns(cfg.session).catch(() => []) : [];
    const always = turns && alreadySent(turns, hash, MEMORY.tag) ? "" : root.text;
    // The part PICKED for this message goes here, after the root (plan §2, "The picked part").
    return withAccessedNodes({ text: renderMemory([always]), hash }, opened);
  },
});
