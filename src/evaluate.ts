// ── evaluate: typed questions against one state ─────────────────────────────
//
// The decider behind the `decide` step and `graph/walk`: NAMED questions —
// choice / score / boolean — answered INDEPENDENTLY against one shared state,
// returning typed values with probabilities. No text is generated; the
// caller does the control flow.
//
// This is the AI SDK's `experimental_decide` (ai@7.1) behind a narrow,
// injectable function type, so the walker can be tested with a scripted
// decider and never touches a model. Two kinds of model sit behind it
// (resolved by `resolveEvaluationModel` in llm.ts):
//
// - a DECISION model, non-generative, output free, calibrated probabilities
//   (choice answers carry `probabilities`, Gemini's score answers too),
//   questions evaluated in parallel: Google's Gemini Decision (`google/gemini-decision-2`, ~150 ms,
//   $0.10/MTok input) or TypeSafe's `jev` (`@ai-sdk/typesafe-ai`, 70–500 ms,
//   $0.042/MTok input);
// - any aieo-resolved LANGUAGE model wrapped in the SDK's
//   `DecisionLanguageModel` (structured output at the model's own
//   estimate — fine for ranking and thresholding, which is all the walker
//   does; no choice `probabilities`).
//
// See plans/graph-walk.md.
import type { TokenUsage } from "./pricing.js";
import { ATTACHMENT_PREFIX, fileText, type Attachment } from "./ai/attachments.js";

/** What a question (or the state) can be made of: text or JSON. */
export type EvalInput = string | Readonly<Record<string, unknown>> | readonly unknown[];

export type EvalQuestion =
  | {
      type: "choice";
      instructions: EvalInput;
      /** option key → description (null: no description). */
      criteria: Readonly<Record<string, EvalInput | null>>;
    }
  | {
      type: "score";
      instructions: EvalInput;
      /** Ordered level descriptions; the answer is a number in [0, length-1]. */
      criteria: readonly (EvalInput | null)[];
    }
  | {
      type: "boolean";
      instructions: EvalInput;
      criteria?: { true?: EvalInput | null; false?: EvalInput | null };
    };

export type EvalAnswer =
  | { type: "choice"; choice: string; probabilities?: Record<string, number> }
  | { type: "score"; score: number; probabilities?: Record<string, number> }
  | { type: "boolean"; probability: number };

type AnswerFor<Q extends EvalQuestion> = Extract<EvalAnswer, { type: Q["type"] }>;

export interface EvaluateResult<Q extends Record<string, EvalQuestion>> {
  answers: { [K in keyof Q]: AnswerFor<Q[K]> };
  usage: TokenUsage;
}

/** One call answering every question against the state. Injectable: the
 *  walker takes any `Evaluate`, so tests script one. */
export type Evaluate = <Q extends Record<string, EvalQuestion>>(args: {
  state: EvalInput;
  questions: Q;
}) => Promise<EvaluateResult<Q>>;

// ── files: what a decision model is shown besides the state ─────────────────

/** A part after the state: a file the model takes, or a file's text. */
export type EvalPart = { type: "text"; text: string } | { type: "file"; data: Uint8Array; mediaType: string; filename?: string };

/** Whether `mediaType` is one of `media`: a type ("image/png") or a whole
 *  family ("image/*"). */
export function takesMedia(media: readonly string[], mediaType: string): boolean {
  return media.some((m) => m === mediaType || (m.endsWith("/*") && mediaType.startsWith(m.slice(0, -1))));
}

/**
 * Files as a decision model is shown them, in order, each named first: the
 * file itself when the model takes its type (`media`, the resolved model's),
 * else its text when it is text or a Word document. Anything else (a PDF to
 * a model that takes images only, other bytes) is left out and named in
 * `unseen`: a file the model cannot take never fails the decision.
 */
export async function decisionParts(
  files: readonly Attachment[],
  media: readonly string[],
): Promise<{ parts: EvalPart[]; unseen: Array<{ name: string; mediaType: string }> }> {
  const parts: EvalPart[] = [];
  const unseen: Array<{ name: string; mediaType: string }> = [];
  for (const f of files) {
    const header = `${ATTACHMENT_PREFIX} ${f.name} (${f.mediaType})`;
    if (takesMedia(media, f.mediaType)) {
      parts.push({ type: "text", text: header }, { type: "file", data: f.bytes, mediaType: f.mediaType, filename: f.name });
      continue;
    }
    const text = await fileText(f).catch(() => undefined); // a Word file that does not read
    if (text !== undefined) parts.push({ type: "text", text: `${header}\n\n${text}` });
    else unseen.push({ name: f.name, mediaType: f.mediaType });
  }
  return { parts, unseen };
}

/** The state as `experimental_decide` reads it: text or an object as it is,
 *  a list as ONE JSON value (the SDK reads a bare array as parts), and with
 *  `parts`, the state first, then them. */
export function decisionState(state: EvalInput, parts: readonly EvalPart[] = []): unknown {
  if (!parts.length && !Array.isArray(state)) return state;
  return [typeof state === "string" ? { type: "text", text: state } : { type: "json", value: state }, ...parts];
}

// ── the backend: experimental_decide ──────────────────────────────────────

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Evaluation usage (flat input/output counts) as strut's TokenUsage. */
export function usageFromEvaluation(u: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined): TokenUsage {
  const inputTokens = num(u?.inputTokens);
  const outputTokens = num(u?.outputTokens);
  return { inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens, totalTokens: num(u?.totalTokens) || inputTokens + outputTokens };
}

/** An `Evaluate` over an AI SDK decision model (`resolveEvaluationModel().model`),
 *  via `experimental_decide`; every call shows it `parts` after its state
 *  (`decisionParts`: the files the step was given). `ai` stays lazy-loaded. */
export function modelEvaluate(model: unknown, opts: { abortSignal?: AbortSignal; parts?: readonly EvalPart[] } = {}): Evaluate {
  return async <Q extends Record<string, EvalQuestion>>({ state, questions }: { state: EvalInput; questions: Q }): Promise<EvaluateResult<Q>> => {
    if (Object.keys(questions).length === 0) return { answers: {} as EvaluateResult<Q>["answers"], usage: usageFromEvaluation(undefined) };
    const { experimental_decide, InvalidResponseDataError } = await import("ai");
    try {
      const result = await experimental_decide({
        model: model as any,
        state: decisionState(state, opts.parts) as any,
        questions: questions as any,
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      });
      return { answers: result.answers as EvaluateResult<Q>["answers"], usage: usageFromEvaluation(result.usage) };
    } catch (e) {
      // jev's choice is not always the argmax of its (rounded) probabilities
      // on near-ties across many options (seen live: choice f2 @0.12 beside
      // f3 @0.13), and the SDK rejects the whole answer set. Every answer is
      // otherwise valid, so keep them and the model's own choice. Usage is
      // not on the error, so this call counts as zero.
      if (InvalidResponseDataError.isInstance(e) && /did not select a highest-probability option/.test(e.message) && e.data && typeof e.data === "object") {
        return { answers: e.data as EvaluateResult<Q>["answers"], usage: usageFromEvaluation(undefined) };
      }
      throw e;
    }
  };
}
