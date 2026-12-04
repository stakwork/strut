/**
 * The journey's own MODEL (plans/app-journeys.md: AI lives in exactly two
 * verbs): `judge` reads a screenshot and the page's words against a
 * sentence; `ai` picks which element a step meant. One call each, through
 * the same resolver as the `llm` step (src/llm.ts), billed as the run's.
 */
import type { StepContext } from "../core.js";
import type { SecretsCapability } from "../capabilities.js";
import { loadAieo, resolveModel, stepAuth } from "../llm.js";
import { usageForCost, usageFromResult } from "../pricing.js";
import { bootEnv } from "../env.js";
import type { JourneyModel, Looked, ModelAnswer } from "./play.js";

/** The model a journey asks, unless the step names one. */
export const JOURNEY_MODEL = "sonnet";

export function journeyModel(ctx: StepContext<unknown>, model = JOURNEY_MODEL): JourneyModel {
  const ask = async <T>(instruction: string, looked: Looked, schema: Record<string, unknown>): Promise<ModelAnswer<T>> => {
    const { generateText, Output, jsonSchema } = await import("ai");
    const r = await resolveModel({
      model: model ?? bootEnv()["STRUT_LLM_MODEL"],
      secrets: (ctx.services as { secrets?: SecretsCapability }).secrets,
      ...stepAuth(ctx),
    });
    const result = await generateText({
      model: r.model,
      maxOutputTokens: 1_000,
      output: Output.object({ schema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]) }),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `${instruction}\n\nThe page's words:\n${looked.text.slice(0, 6_000)}` },
            { type: "image", image: looked.png, mediaType: "image/png" },
          ],
        },
      ],
    });
    const { computeSessionCost } = await loadAieo();
    const cost = computeSessionCost(r.provider, usageForCost(usageFromResult(result.usage, result.providerMetadata)), r.modelId) ?? 0;
    return { value: result.output as T, cost };
  };
  return {
    judge: ({ sentence, looked }) =>
      ask(
        `You check one screen of an app for a test. Does this hold of what the screen shows? "${sentence}"\nAnswer holds: true only when the screen plainly shows it. why: one sentence on what you see.`,
        looked,
        { type: "object", properties: { holds: { type: "boolean" }, why: { type: "string" } }, required: ["holds", "why"], additionalProperties: false },
      ),
    pick: ({ meant, options, looked }) =>
      ask(
        `A test step could not find what it meant to tap: ${meant}. The screen may have changed. Which of these elements is the one it meant? Answer its index, or null when none is.\n${options.map((o, i) => `${i}: ${o.label}`).join("\n")}\nwhy: one sentence.`,
        looked,
        { type: "object", properties: { index: { type: ["integer", "null"] }, why: { type: "string" } }, required: ["index", "why"], additionalProperties: false },
      ),
  };
}
