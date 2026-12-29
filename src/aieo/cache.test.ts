import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  promptCachePolicy,
  splitCanonicalModel,
  PROMPT_CACHE_TTL_MS,
  OPENAI_TIMED_CACHE_TTL_MS,
} from "./cache.js";
import * as aieo from "./index.js";

describe("aieo: promptCachePolicy", () => {
  it("re-exports promptCachePolicy and constants from src/aieo/index.ts", () => {
    assert.equal(aieo.promptCachePolicy, promptCachePolicy);
    assert.equal(aieo.splitCanonicalModel, splitCanonicalModel);
    assert.equal(aieo.OPENAI_TIMED_CACHE_TTL_MS, 1_800_000);
    assert.deepEqual(aieo.PROMPT_CACHE_TTL_MS, { "5m": 300_000, "1h": 3_600_000 });
  });

  it("splitCanonicalModel splits on the first slash and rejects malformed strings", () => {
    assert.deepEqual(splitCanonicalModel("anthropic/claude-sonnet-5-5"), { provider: "anthropic", modelId: "claude-sonnet-5-5" });
    assert.deepEqual(splitCanonicalModel("openrouter/anthropic/claude-sonnet-5-5"), { provider: "openrouter", modelId: "anthropic/claude-sonnet-5-5" });
    assert.deepEqual(splitCanonicalModel("numes/z-ai/glm-5.3"), { provider: "numes", modelId: "z-ai/glm-5.3" });
    assert.deepEqual(
      splitCanonicalModel("tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex"),
      {
        provider: "tinker",
        modelId: "Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex",
      },
    );
    assert.equal(splitCanonicalModel(""), undefined);
    assert.equal(splitCanonicalModel("sonnet"), undefined);
    assert.equal(splitCanonicalModel("/claude"), undefined);
    assert.equal(splitCanonicalModel("anthropic/"), undefined);
  });

  it("Anthropic: timed with 5m default or requested 1h", () => {
    for (const model of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"]) {
      assert.deepEqual(promptCachePolicy("anthropic", model), { mode: "timed", ttlMs: PROMPT_CACHE_TTL_MS["5m"], effortInvalidates: true });
      assert.deepEqual(promptCachePolicy("anthropic", model, "5m"), { mode: "timed", ttlMs: 300_000, effortInvalidates: true });
      assert.deepEqual(promptCachePolicy("anthropic", model, "1h"), { mode: "timed", ttlMs: 3_600_000, effortInvalidates: true });
    }
  });

  it("OpenAI GPT-5.6+: timed with built-in 30m default regardless of workflow cacheTtl", () => {
    for (const model of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6", "gpt-5.7-mini", "gpt-5.10", "gpt-6", "gpt-6-astra", "gpt-7"]) {
      assert.deepEqual(promptCachePolicy("openai", model), { mode: "timed", ttlMs: OPENAI_TIMED_CACHE_TTL_MS, effortInvalidates: true }, model);
      assert.deepEqual(promptCachePolicy("openai", model, "1h"), { mode: "timed", ttlMs: 1_800_000, effortInvalidates: true }, `${model} ignores 1h`);
      assert.deepEqual(promptCachePolicy("openai", model, "5m"), { mode: "timed", ttlMs: 1_800_000, effortInvalidates: true }, `${model} ignores 5m`);
    }
  });

  it("OpenAI pre-5.6: best-effort implicit caching with no guaranteed timer", () => {
    for (const model of ["gpt-5.5", "gpt-5", "gpt-5-mini", "gpt-4.1-mini", "gpt-4o", "o3", "o4-mini"]) {
      assert.deepEqual(promptCachePolicy("openai", model, "1h"), { mode: "implicit", effortInvalidates: true }, model);
    }
  });

  it("Google Gemini 4 and older, xAI, Maple, Numes, Token Factory: best-effort implicit, no timer", () => {
    const cases: Array<[string, string]> = [
      ["google", "gemini-4-argon"],
      ["google", "gemini-4-carbon"],
      ["google", "gemini-4-neon"],
      ["google", "gemini-4-hydrogen"],
      ["google", "gemini-2.5-pro"],
      ["google", "gemini-2.0-flash"],
      ["xai", "grok-4.7"],
      ["xai", "grok-4-fast"],
      ["maple", "gemma4-31b"],
      ["maple", "glm-5-3"],
      ["numes", "z-ai/glm-5.3"],
      ["tokenfactory", "glm-5.3"],
      ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving"],
    ];
    for (const [provider, modelId] of cases) {
      assert.deepEqual(promptCachePolicy(provider, modelId, "1h"), { mode: "implicit", effortInvalidates: true }, `${provider}/${modelId}`);
    }
  });

  it("OpenRouter: never timed; anthropic/* caches nothing (none), all others implicit", () => {
    for (const model of ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "~anthropic/claude-sonnet-5-5"]) {
      assert.deepEqual(promptCachePolicy("openrouter", model, "1h"), { mode: "none", effortInvalidates: false }, model);
    }
    for (const model of ["moonshotai/kimi-k3", "~z-ai/glm-flash-latest", "openai/gpt-5.6-luna", "google/gemini-4-neon", "x-ai/grok-4.7"]) {
      assert.deepEqual(promptCachePolicy("openrouter", model, "1h"), { mode: "implicit", effortInvalidates: true }, model);
    }
  });

  it("custom / gateway-only providers and ACP: none", () => {
    for (const [provider, modelId] of [
      ["mistral", "mistral-large-latest"],
      ["acme", "llama-4"],
      ["acp", "claude"],
      ["", "unknown"],
    ] as const) {
      assert.deepEqual(promptCachePolicy(provider, modelId, "1h"), { mode: "none", effortInvalidates: false }, `${provider}/${modelId}`);
    }
  });
});
