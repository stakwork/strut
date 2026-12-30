import { generateText, Output, tool } from "ai";
import type { Provider } from "./provider.js";

/**
 * Providers whose server ignores `response_format`, so an object is asked
 * for as the input of one tool the model must call. Tinker Serving answers
 * prose to `json_schema` and `json_object` alike (2026-12-29, Inkling 2 Small
 * and Mini), and honors a required tool call.
 */
export const OBJECT_BY_TOOL: ReadonlySet<string> = new Set<Provider>(["tinker"]);

/** The one tool such a provider is given, by the name the model reads. */
export const ANSWER_TOOL = "answer";

type GenerateArgs = Parameters<typeof generateText>[0];
type GenerateResult = Awaited<ReturnType<typeof generateText>>;

/**
 * `generateText` for an object matching `schema` (an SDK schema: zod, or
 * `jsonSchema(...)`). Through the provider's JSON output mode, or, on a
 * provider in OBJECT_BY_TOOL, through one required tool whose input is the
 * answer. Returns the object and the call's result (usage, steps, provider
 * metadata) as `generateText` gives them.
 */
export async function generateObjectText<T = unknown>(
  args: Omit<GenerateArgs, "output" | "tools" | "toolChoice"> & { provider: string; schema: unknown },
): Promise<{ object: T; result: GenerateResult }> {
  const { provider, schema, ...rest } = args;
  if (!OBJECT_BY_TOOL.has(provider)) {
    const result = await generateText({ ...rest, output: Output.object({ schema: schema as never }) } as GenerateArgs);
    return { object: result.output as T, result };
  }
  // `required` with a single tool, not the tool by name: Inkling 2 Mini
  // once answered a named tool choice with no call at all.
  const result = await generateText({
    ...rest,
    tools: { [ANSWER_TOOL]: tool({ description: "Give your answer.", inputSchema: schema as never }) },
    toolChoice: "required",
  } as GenerateArgs);
  const call = result.toolCalls.find((c) => c.toolName === ANSWER_TOOL);
  if (!call) throw new Error(`No object generated: the model did not call ${ANSWER_TOOL}.`);
  return { object: call.input as T, result };
}
