import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphSaveLingo } from "../dictation/_graph.js";

export default defineStep({
  type: "lingo/save",
  description:
    "Saves a word or short phrase to this server's Lingo vocabulary (any signed-in user). " +
    "Updates an existing live Lingo node with the same name (case-insensitive) in the target namespace — " +
    "updating its description and filling in any absent origin metadata — or creates a new Lingo node " +
    "stamped with created_by (the signed-in user), automatic timestamps, and origin metadata " +
    "(source, source_conversation_id, source_run_id, source_quote). Immediately invalidates the cached Lingo matcher.",
  effect: "write",
  input: z.object({
    name: z.string().trim().min(1).describe("The word or phrase to save as a Lingo term."),
    description: z.string().trim().optional().describe("Optional short description of what the term means."),
    source: z.string().trim().optional().describe("Where the term came from (e.g. 'jamie-chat', 'dictation', 'knowledge')."),
    conversationId: z.string().trim().optional().describe("Conversation/session ID where the term appeared."),
    runId: z.string().trim().optional().describe("Run ID of the turn where the term appeared."),
    quote: z.string().trim().optional().describe("Original message or excerpt where the term appeared."),
  }),
  output: z.object({
    ref_id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    created: z.boolean(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (!ctx) throw new Error("lingo/save requires a step context");
    return graphSaveLingo(ctx, cfg);
  },
});
