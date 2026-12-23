import { z } from "zod";
import { defineStep, withUsage, type StepContext } from "../../core.js";
import type { StrutCapabilities } from "../../capabilities.js";
import { loadAieo, resolveEvaluationModel, stepAuth } from "../../llm.js";
import { decisionParts, modelEvaluate, type EvalQuestion } from "../../evaluate.js";
import { attachedFiles, listedFileSchema } from "../../ai/attachments.js";
import { usageForCost } from "../../pricing.js";
import { bootEnv } from "../../env.js";

const EXAMPLE = `- id: triage
  type: decide
  config:
    state: "{{ input.message }}"
    questions:
      is_bug:
        type: boolean
        instructions: Does the message report a bug?
      area:
        type: choice
        instructions: Which part of the product is it about?
        criteria: { billing: invoices and payments, auth: signing in, other: "" }
      urgency:
        type: score
        instructions: How urgent is it?
        criteria: [can wait, this week, today]
- id: is-bug
  type: if
  config:
    cond: "{{ triage.answers.is_bug.probability > 0.8 }}"`;

/** Text, or JSON a decision model reads as it is. */
const content = z.union([z.string(), z.record(z.string(), z.any()), z.array(z.any())]);

const question = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("boolean"),
    instructions: content,
    criteria: z
      .object({ true: content.nullish(), false: content.nullish() })
      .optional()
      .describe("what true and what false mean, when the instructions leave it open"),
  }),
  z.object({
    type: z.literal("choice"),
    instructions: content,
    criteria: z.record(z.string(), content.nullable()).describe('option → what it means ("" or null: no description); 2 to 255 options'),
  }),
  z.object({
    type: z.literal("score"),
    instructions: content,
    criteria: z.array(content.nullable()).min(2).describe("the levels, lowest first; the score is a number from 0 to levels − 1"),
  }),
]);

export default defineStep({
  type: "decide",
  description:
    `Answer typed questions about one state with a decision model: yes/no (boolean), pick one (choice) or a place on a scale (score), each with probabilities. ` +
    `It writes no text, so it is fast and cheap: the judgment inside a workflow's control flow (route, gate, rank, filter), where an llm step would be one call per question. ` +
    `Questions are answered independently against the same state, and the model also SEES the files the run was launched with (a screenshot a person attached) or the ones \`attachments\` lists. Output: { answers: { <name>: { type: boolean, probability } | { type: choice, choice, probabilities? } | { type: score, score, probabilities? } }, model, usage, cost, unseen? } — branch on a probability with an if step. ` +
    `Models: google/gemini-decision-2 (Gemini's Decisions API, needs GOOGLE_API_KEY or the deployment's LLM gateway), jev (TypeSafe, TYPESAFE_AI_API_KEY), or any language model (one structured-output call; no probabilities for choice or score). ` +
    `No model: google/gemini-decision-2 where Google can answer (its key, or the deployment's LLM gateway), else jev when its key is set, else the deployment's language model.\n\n${EXAMPLE}`,
  input: z.object({
    state: content.describe("what the questions are about: text, or JSON (an object or a list); templates resolve first"),
    questions: z
      .record(z.string(), question)
      .refine((q) => Object.keys(q).length > 0, "at least one question")
      .describe("question name → { type: boolean | choice | score, instructions, criteria }; the answers come back under the same names"),
    attachments: z
      .union([z.boolean(), z.array(listedFileSchema)])
      .default(true)
      .describe(
        "the files the model is shown after the state, as the agent step's: `true` the files the run was launched with (none for a step called as an agent's tool), `false` none, a LIST exactly those files of the run (a path or `{ path, name?, mediaType? }`, what a `human` step's `attachments` hands out). An image is shown as an image (Gemini Decision directly: also PDFs, audio and video), text and Word documents as their text; a file the model cannot take is left out and named in `unseen`",
      ),
    model: z.string().optional().describe("google/gemini-decision-2 (the default), jev, or a language model ('provider/id' or an alias)"),
    provider: z.string().optional().describe("usually omitted (inferred from `model`)"),
  }),
  output: z.object({
    answers: z.record(z.string(), z.any()),
    model: z.string(),
    usage: z.any(),
    cost: z.number(),
    unseen: z.array(z.object({ name: z.string(), mediaType: z.string() })).optional(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    let files: Awaited<ReturnType<typeof attachedFiles>> = [];
    try {
      files = await attachedFiles(ctx?.services?.artifacts, ctx?.runId ?? "", cfg.attachments ?? true, ctx?.agentTool ? [] : ctx?.attachments);
    } catch (err) {
      throw new Error(`decide: attachments: ${err instanceof Error ? err.message : String(err)}`);
    }
    const resolved = await resolveEvaluationModel({
      model: cfg.model,
      provider: cfg.provider,
      secrets: ctx?.services?.secrets,
      fallback: { model: bootEnv()["STRUT_LLM_MODEL"], provider: bootEnv()["STRUT_LLM_PROVIDER"] },
      ...stepAuth(ctx),
    });
    const { parts, unseen } = await decisionParts(files, resolved.media);
    const { answers, usage } = await modelEvaluate(resolved.model, { parts })({
      state: cfg.state,
      questions: cfg.questions as Record<string, EvalQuestion>,
    });
    const { computeSessionCost } = await loadAieo();
    const cost = computeSessionCost(resolved.provider, usageForCost(usage), resolved.modelId);
    const out = { answers, model: resolved.name, usage, cost, ...(unseen.length ? { unseen } : {}) };
    return withUsage(out, { modelCalls: 1, usage, cost });
  },
});
