import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { ANSWER_TOOL, generateObjectText, OBJECT_BY_TOOL } from "./structured.js";

// OFFLINE: a mock model. What reaches the provider is what each mode asks
// for: a JSON output mode for most providers, one required tool for a
// provider whose server ignores that mode (Tinker Serving answered prose to
// json_schema and json_object alike, 2026-12-29).

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const schema = jsonSchema<{ steps: string[] }>({
  type: "object",
  properties: { steps: { type: "array", items: { type: "string" } } },
  required: ["steps"],
  additionalProperties: false,
});

function model(content: unknown[], finish: string) {
  const calls: any[] = [];
  const m = new MockLanguageModelV4({
    doGenerate: async (options: any) => {
      calls.push(options);
      return { content, finishReason: { unified: finish, raw: finish }, usage, warnings: [] } as any;
    },
  });
  return { m, calls };
}

describe("generateObjectText: an object from any provider", () => {
  it("asks most providers for JSON output and reads the text as the object", async () => {
    const { m, calls } = model([{ type: "text", text: '{"steps":["fetch","summarize"]}' }], "stop");
    const { object, result } = await generateObjectText<{ steps: string[] }>({ model: m, provider: "anthropic", schema, prompt: "three steps" });
    assert.deepEqual(object, { steps: ["fetch", "summarize"] });
    assert.equal(calls[0].responseFormat?.type, "json");
    assert.equal(calls[0].tools, undefined);
    assert.equal(result.usage.inputTokens, 10);
  });

  it("asks Tinker through one required tool and reads its input as the object", async () => {
    assert.ok(OBJECT_BY_TOOL.has("tinker"));
    const { m, calls } = model([{ type: "tool-call", toolCallId: "c1", toolName: ANSWER_TOOL, input: '{"steps":["fetch","summarize"]}' }], "tool-calls");
    const { object, result } = await generateObjectText<{ steps: string[] }>({ model: m, provider: "tinker", schema, prompt: "three steps" });
    assert.deepEqual(object, { steps: ["fetch", "summarize"] });
    assert.notEqual(calls[0].responseFormat?.type, "json");
    assert.deepEqual(calls[0].tools.map((t: { name: string }) => t.name), [ANSWER_TOOL]);
    assert.deepEqual(calls[0].toolChoice, { type: "required" });
    // The schema is the tool's input schema, as the model reads it.
    assert.deepEqual(calls[0].tools[0].inputSchema.required, ["steps"]);
    assert.equal(result.steps.length, 1);
  });

  it("fails plainly when the model answers Tinker's tool request with prose", async () => {
    const { m } = model([{ type: "text", text: "Three steps: fetch, clean, summarize." }], "stop");
    await assert.rejects(
      generateObjectText({ model: m, provider: "tinker", schema, prompt: "three steps" }),
      // The SDK refuses a missing required call itself; our own check is the backstop.
      /did not contain a tool call|did not call answer/,
    );
  });
});
