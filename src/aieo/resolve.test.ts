// resolve.ts: keyless name resolution (the grammar table), the OpenRouter
// no-prefix trap, key precedence, and the one-call resolver. No network —
// getModel only constructs SDK clients.
export {};

// Env must be clean BEFORE provider.ts loads (LLM_GATEWAY_URL is read at
// module load) and stays clean so inference / key lookup are deterministic.
for (const k of [
  "LLM_GATEWAY_URL",
  "LLM_PROVIDER",
  "MAX_OUTPUT_TOKENS",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_WORKSPACE_ID",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "MAPLE_API_KEY",
  "MAPLE_BASE_URL",
  "NUMES_API_KEY",
  "NUMES_BASE_URL",
  "TOKENFACTORY_API_KEY",
  "TOKENFACTORY_BASE_URL",
  "TINKER_API_KEY",
  "TINKER_BASE_URL",
]) {
  delete process.env[k];
}

const {
  listModels,
  parseModelName,
  canonicalModelName,
  maxOutputTokensFor,
  resolveModel,
} = await import("./resolve.js");
const {
  API_KEY_ENV,
  KEY_HEADER_ENV,
  PROVIDERS,
  getModel,
  getModelDetails,
  getProviderOptions,
  computeSessionCost,
  getModelPrice,
  mapleReasoningEffort,
} = await import("./provider.js");
const { generateText, streamText } = await import("ai");
const { createServer } = await import("node:http");

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

async function throwsWith(fn: () => unknown, needle: string, what: string) {
  try {
    await fn();
  } catch (err: any) {
    if (!String(err?.message).includes(needle)) {
      throw new Error(`${what}: error should mention "${needle}", got "${err?.message}"`);
    }
    return;
  }
  throw new Error(`${what}: expected a throw`);
}

async function test(label: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    console.log(`✅ PASS: ${label}`);
    passed++;
  } catch (err: any) {
    console.error(`❌ FAIL: ${label}`);
    console.error(`   ${err.message}`);
    failed++;
  }
}

// ── listModels ──────────────────────────────────────────────────────────

await test("listModels: one entry per alias, PROVIDERS order, defaults flagged", () => {
  const all = listModels();
  eq(all.map((m) => m.alias), ["sonnet", "opus", "haiku", "argon", "carbon", "neon", "hydrogen", "gpt", "kimi", "glm", "grok", "maple", "numes", "tokenfactory", "tinker"], "aliases");
  eq(all.filter((m) => m.default).map((m) => m.provider), PROVIDERS, "exactly one default per provider");
  const sonnet = all.find((m) => m.alias === "sonnet")!;
  eq([sonnet.provider, sonnet.modelId, sonnet.default], ["anthropic", "claude-sonnet-5-5", true], "sonnet");
  eq(all.find((m) => m.alias === "opus")!.default, false, "opus is not the default");
  eq(all.find((m) => m.alias === "kimi")!.modelId, "moonshotai/kimi-k3", "kimi keeps its org/ id");
  eq(all.find((m) => m.alias === "opus")!.modelId, "claude-opus-5-6", "opus");
  eq(all.find((m) => m.alias === "grok")!.modelId, "grok-4.7", "grok");
  eq(all.find((m) => m.alias === "gpt")!.modelId, "gpt-5.6-luna", "gpt");
  eq(all.find((m) => m.alias === "argon")!.modelId, "gemini-4-argon", "argon");
  eq(all.find((m) => m.alias === "argon")!.default, true, "argon is the google default");
  eq(all.find((m) => m.alias === "carbon")!.default, false, "carbon is not");
  eq(all.find((m) => m.alias === "glm")!.modelId, "~z-ai/glm-flash-latest", "glm");
  eq(all.find((m) => m.alias === "glm")!.default, false, "kimi stays the openrouter default");
  eq(all.find((m) => m.alias === "maple")!.modelId, "gemma4-31b", "maple");
  eq(all.find((m) => m.alias === "numes")!.modelId, "z-ai/glm-5.3", "numes");
  eq(all.find((m) => m.alias === "tokenfactory")!.modelId, "glm-5.3", "tokenfactory");
  eq(all.find((m) => m.alias === "tinker")!.modelId, "Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker");
});

await test("API_KEY_ENV covers every provider", () => {
  eq(Object.keys(API_KEY_ENV).sort(), [...PROVIDERS].sort(), "keys");
  eq(API_KEY_ENV.openrouter, "OPENROUTER_API_KEY", "openrouter");
  eq(API_KEY_ENV.tinker, "TINKER_API_KEY", "tinker");
});

// ── parseModelName (pure syntax) ────────────────────────────────────────

const parseCases: [string | undefined, ReturnType<typeof parseModelName>][] = [
  [undefined, {}],
  ["", {}],
  ["sonnet", { modelId: "sonnet" }],
  ["claude-sonnet-5-5", { modelId: "claude-sonnet-5-5" }],
  ["anthropic/claude-sonnet-5-5", { provider: "anthropic", modelId: "claude-sonnet-5-5" }],
  ["openrouter/moonshotai/kimi-k2.6", { provider: "openrouter", modelId: "moonshotai/kimi-k2.6" }],
  ["openrouter/openrouter/auto", { provider: "openrouter", modelId: "openrouter/auto" }],
  ["openai/gpt-5", { provider: "openai", modelId: "gpt-5" }],
  ["moonshotai/kimi-k2.6", { modelId: "moonshotai/kimi-k2.6" }], // not a provider → untouched
  ["openrouter/", { provider: "openrouter" }],                     // bare prefix → default model
];
for (const [name, expected] of parseCases) {
  await test(`parseModelName(${JSON.stringify(name)})`, () => eq(parseModelName(name), expected, "parsed"));
}

// ── canonicalModelName (the grammar table, keyless) ─────────────────────

const canonCases: [string | undefined, string | undefined, [string, string, string]][] = [
  // [model, provider, [provider, modelId, name]]
  ["sonnet", undefined, ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]],
  ["claude-sonnet-5-5", undefined, ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]],
  ["anthropic/claude-sonnet-5-5", undefined, ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]],
  ["anthropic/sonnet", undefined, ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]],
  ["openrouter/moonshotai/kimi-k2.6", undefined, ["openrouter", "moonshotai/kimi-k2.6", "openrouter/moonshotai/kimi-k2.6"]],
  ["openrouter/openrouter/auto", undefined, ["openrouter", "openrouter/auto", "openrouter/openrouter/auto"]],
  ["openrouter/openai/gpt-5", undefined, ["openrouter", "openai/gpt-5", "openrouter/openai/gpt-5"]],
  ["openai/gpt-5", undefined, ["openai", "gpt-5", "openai/gpt-5"]],
  ["kimi", undefined, ["openrouter", "moonshotai/kimi-k3", "openrouter/moonshotai/kimi-k3"]],
  ["opus", undefined, ["anthropic", "claude-opus-5-6", "anthropic/claude-opus-5-6"]],
  ["grok", undefined, ["xai", "grok-4.7", "xai/grok-4.7"]],
  ["claude-opus-5", undefined, ["anthropic", "claude-opus-5", "anthropic/claude-opus-5"]],
  ["claude-opus-5-5", undefined, ["anthropic", "claude-opus-5-5", "anthropic/claude-opus-5-5"]],
  ["grok-4-fast", undefined, ["xai", "grok-4-fast", "xai/grok-4-fast"]],
  ["claude-opus-4-8", undefined, ["anthropic", "claude-opus-4-8", "anthropic/claude-opus-4-8"]], // unknown id passes through
  [undefined, undefined, ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]],       // nothing → anthropic default
  [undefined, "openai", ["openai", "gpt-5.6-luna", "openai/gpt-5.6-luna"]],                        // provider only → its default
  ["gpt", undefined, ["openai", "gpt-5.6-luna", "openai/gpt-5.6-luna"]],
  ["gpt-5.6-sol", undefined, ["openai", "gpt-5.6-sol", "openai/gpt-5.6-sol"]],                   // exact-match list
  ["gpt-5.4-mini", undefined, ["openai", "gpt-5.4-mini", "openai/gpt-5.4-mini"]],                 // vendor-prefix fallback
  ["gemini-2.5-pro", undefined, ["google", "gemini-2.5-pro", "google/gemini-2.5-pro"]],
  ["argon", undefined, ["google", "gemini-4-argon", "google/gemini-4-argon"]],
  ["neon", undefined, ["google", "gemini-4-neon", "google/gemini-4-neon"]],
  ["hydrogen", undefined, ["google", "gemini-4-hydrogen", "google/gemini-4-hydrogen"]],
  ["carbon", undefined, ["google", "gemini-4-carbon", "google/gemini-4-carbon"]],
  ["glm", undefined, ["openrouter", "~z-ai/glm-flash-latest", "openrouter/~z-ai/glm-flash-latest"]],
  ["openrouter/~z-ai/glm-flash-latest", undefined, ["openrouter", "~z-ai/glm-flash-latest", "openrouter/~z-ai/glm-flash-latest"]],
  ["openrouter/", undefined, ["openrouter", "moonshotai/kimi-k3", "openrouter/moonshotai/kimi-k3"]],
  ["moonshotai/kimi-k2.6", "openrouter", ["openrouter", "moonshotai/kimi-k2.6", "openrouter/moonshotai/kimi-k2.6"]], // explicit provider
  ["anthropic/claude-sonnet-5-5", "openai", ["openai", "claude-sonnet-5-5", "openai/claude-sonnet-5-5"]], // explicit provider wins (mirrors getModel)
  ["maple/gemma4-31b", undefined, ["maple", "gemma4-31b", "maple/gemma4-31b"]],
  ["maple/gpt-oss-120b", undefined, ["maple", "gpt-oss-120b", "maple/gpt-oss-120b"]],
  ["maple", undefined, ["maple", "gemma4-31b", "maple/gemma4-31b"]],                              // the provider's own alias
  [undefined, "maple", ["maple", "gemma4-31b", "maple/gemma4-31b"]],
  ["kimi-k3", "maple", ["maple", "kimi-k3", "maple/kimi-k3"]],                                     // explicit provider
  ["numes/z-ai/glm-5.3", undefined, ["numes", "z-ai/glm-5.3", "numes/z-ai/glm-5.3"]],             // three segments, as OpenRouter
  ["numes/anthropic/claude-fable-5", undefined, ["numes", "anthropic/claude-fable-5", "numes/anthropic/claude-fable-5"]],
  ["numes", undefined, ["numes", "z-ai/glm-5.3", "numes/z-ai/glm-5.3"]],                          // the provider's own alias
  [undefined, "numes", ["numes", "z-ai/glm-5.3", "numes/z-ai/glm-5.3"]],
  ["nvidia/nemotron-3-ultra-550b-a55b", "numes", ["numes", "nvidia/nemotron-3-ultra-550b-a55b", "numes/nvidia/nemotron-3-ultra-550b-a55b"]],
  ["tokenfactory/glm-5.3", undefined, ["tokenfactory", "glm-5.3", "tokenfactory/glm-5.3"]],        // two segments, as Maple
  ["tokenfactory/kimi-k3.1-pro", undefined, ["tokenfactory", "kimi-k3.1-pro", "tokenfactory/kimi-k3.1-pro"]],
  ["tokenfactory", undefined, ["tokenfactory", "glm-5.3", "tokenfactory/glm-5.3"]],               // the provider's own alias
  [undefined, "tokenfactory", ["tokenfactory", "glm-5.3", "tokenfactory/glm-5.3"]],
  ["nemotron-3-ultra", "tokenfactory", ["tokenfactory", "nemotron-3-ultra", "tokenfactory/nemotron-3-ultra"]], // explicit provider
  ["tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving", undefined, ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving"]],
  ["tinker/thinkingmachines/Inkling-2-Mini:peft:262144:serving", undefined, ["tinker", "thinkingmachines/Inkling-2-Mini:peft:262144:serving", "tinker/thinkingmachines/Inkling-2-Mini:peft:262144:serving"]],
  ["tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", undefined, ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex"]],
  ["Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", undefined, ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex"]],
  ["tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", undefined, ["tinker", "tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex", "tinker/tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex"]],
  ["tinker", undefined, ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving"]],
  [undefined, "tinker", ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving"]],
  ["Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker", ["tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving", "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving"]],
];
for (const [model, provider, [p, id, name]] of canonCases) {
  await test(`canonicalModelName(${JSON.stringify(model)}, ${JSON.stringify(provider)}) → ${name}`, () => {
    const ref = canonicalModelName(model, provider);
    eq([ref.provider, ref.modelId, ref.name], [p, id, name], "ref");
  });
}

await test("canonicalModelName: unknown provider throws the agent-step message", () =>
  throwsWith(() => canonicalModelName("gpt-5", "foo"), 'Unknown LLM provider: "foo"', "unknown provider"));

await test("canonicalModelName: alias of another provider throws", () =>
  throwsWith(() => canonicalModelName("sonnet", "openai"), 'not available for provider "openai"', "cross-provider alias"));

await test("canonicalModelName: the OpenRouter no-prefix trap throws with the fix", () =>
  throwsWith(
    () => canonicalModelName("moonshotai/kimi-k2.6"),
    'write "openrouter/moonshotai/kimi-k2.6"',
    "trap",
  ));

await test("canonicalModelName: the no-prefix trap names Numes' form too", () =>
  throwsWith(() => canonicalModelName("z-ai/glm-5.3"), 'on Numes "numes/z-ai/glm-5.3"', "trap"));

await test("canonicalModelName: trap also catches org-prefixed grok", () =>
  throwsWith(() => canonicalModelName("x-ai/grok-4"), '"x-ai" is not a provider', "trap"));

await test("canonicalModelName: LLM_PROVIDER outranks the vendor-prefix fallback for bare ids", () => {
  process.env.LLM_PROVIDER = "openrouter";
  try {
    eq(canonicalModelName("gpt-5.4-mini").provider, "openrouter", "bare gpt id under a gateway provider");
  } finally {
    delete process.env.LLM_PROVIDER;
  }
});

await test("canonicalModelName: LLM_PROVIDER env disarms the trap (it names the provider)", () => {
  process.env.LLM_PROVIDER = "openrouter";
  try {
    const ref = canonicalModelName("moonshotai/kimi-k2.6");
    eq(ref.name, "openrouter/moonshotai/kimi-k2.6", "ref");
  } finally {
    delete process.env.LLM_PROVIDER;
  }
});

await test("canonicalModelName: a bare Maple id never picks Maple — it says how to", () =>
  throwsWith(() => canonicalModelName("gemma4-31b"), 'On Maple it is "maple/gemma4-31b"', "bare maple id"));

await test("canonicalModelName: a bare Token Factory id never picks it — it says how to", () =>
  throwsWith(() => canonicalModelName("kimi-k3.1-pro"), 'On Token Factory it is "tokenfactory/kimi-k3.1-pro"', "bare id"));

await test("canonicalModelName: LLM_PROVIDER=maple makes a bare Maple id Maple's", () => {
  process.env.LLM_PROVIDER = "maple";
  try {
    eq(canonicalModelName("gpt-oss-120b").name, "maple/gpt-oss-120b", "ref");
  } finally {
    delete process.env.LLM_PROVIDER;
  }
});

// ── maxOutputTokensFor ───────────────────────────────────────────────────

await test("maxOutputTokensFor: anthropic 128k, others 64k, env override wins", () => {
  eq(maxOutputTokensFor("anthropic"), 128_000, "anthropic");
  eq(maxOutputTokensFor("openai"), 64_000, "openai");
  eq(maxOutputTokensFor(undefined), 64_000, "undefined");
  process.env.MAX_OUTPUT_TOKENS = "9000";
  try {
    eq(maxOutputTokensFor("anthropic"), 9000, "env");
  } finally {
    delete process.env.MAX_OUTPUT_TOKENS;
  }
});

await test("maxOutputTokensFor: an Anthropic model's own limit, less an enabled thinking budget", () => {
  eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5"), 64_000, "haiku-4-5");
  eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5-20251001"), 64_000, "dated id");
  eq(maxOutputTokensFor("anthropic", "claude-sonnet-4-5"), 64_000, "sonnet-4-5");
  eq(maxOutputTokensFor("anthropic", "claude-sonnet-4-6"), 128_000, "sonnet-4-6");
  eq(maxOutputTokensFor("anthropic", "claude-sonnet-5-5"), 128_000, "sonnet-5-5");
  const enabled = { anthropic: { thinking: { type: "enabled", budgetTokens: 24_000 } } };
  const disabled = { anthropic: { thinking: { type: "disabled" } } };
  const adaptive = { anthropic: { thinking: { type: "adaptive" } } };
  eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5", enabled), 40_000, "haiku-4-5 + 24k budget");
  eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5", disabled), 64_000, "haiku-4-5, thinking off");
  eq(maxOutputTokensFor("anthropic", "claude-sonnet-5-5", adaptive), 128_000, "adaptive");
  process.env.MAX_OUTPUT_TOKENS = "200000";
  try {
    eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5"), 64_000, "env within the limit");
    eq(maxOutputTokensFor("anthropic", "claude-haiku-4-5", enabled), 40_000, "env within the limit, with thinking");
    eq(maxOutputTokensFor("openai"), 200_000, "env elsewhere as given");
  } finally {
    delete process.env.MAX_OUTPUT_TOKENS;
  }
});

await test("maxOutputTokensFor: Maple's per model, under a tenth of the window", () => {
  eq(maxOutputTokensFor("maple", "gemma4-31b"), 24_576, "gemma4-31b");
  eq(maxOutputTokensFor("maple", "gpt-oss-120b"), 12_288, "gpt-oss-120b");
  eq(maxOutputTokensFor("maple", "deepseek-v4-1-flash"), 64_000, "deepseek-v4-1-flash");
  eq(maxOutputTokensFor("maple", "something-new"), 12_288, "unlisted");
});

await test("maxOutputTokensFor: Numes' per model, under a tenth of the window and the model's limit", () => {
  eq(maxOutputTokensFor("numes", "z-ai/glm-5.3"), 24_576, "glm-5.3 (262k window)");
  eq(maxOutputTokensFor("numes", "z-ai/glm-5.3-flash"), 64_000, "glm-5.3-flash (1M window, 65,536 limit)");
  eq(maxOutputTokensFor("numes", "anthropic/claude-fable-5"), 12_288, "unlisted");
});

await test("maxOutputTokensFor: Token Factory's per model, under a tenth of the window", () => {
  eq(maxOutputTokensFor("tokenfactory", "glm-5.3"), 64_000, "glm-5.3 (1M window)");
  eq(maxOutputTokensFor("tokenfactory", "qwen3.8-27b"), 24_576, "qwen3.8-27b (262k window)");
  eq(maxOutputTokensFor("tokenfactory", "something-new"), 12_288, "unlisted");
});

await test("maxOutputTokensFor: Tinker's per base model, including LoRA checkpoint suffixes", () => {
  eq(maxOutputTokensFor("tinker", "Qwen/Qwen4-35B-A3B:peft:262144:serving"), 24_576, "base model");
  eq(
    maxOutputTokensFor(
      "tinker",
      "Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex",
    ),
    24_576,
    "checkpoint inherits base model cap",
  );
  eq(maxOutputTokensFor("tinker", "meta-llama/Llama-4-70B:peft:131072:serving"), 12_288, "unlisted");
});

// ── resolveModel ─────────────────────────────────────────────────────────

await test("resolveModel: alias → concrete model, context limit, output cap", async () => {
  const r = await resolveModel({ model: "sonnet", apiKey: "k" });
  eq([r.provider, r.modelId, r.name], ["anthropic", "claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"], "ref");
  eq((r.model as { modelId?: string }).modelId, "claude-sonnet-5-5", "SDK model id");
  eq(r.contextLimit, 1_000_000, "contextLimit");
  eq(r.maxOutputTokens, 128_000, "maxOutputTokens");
  eq(r.apiKey, "k", "apiKey");
});

await test("resolveModel: context limits for the alias targets", async () => {
  const limit = async (model: string) => (await resolveModel({ model, apiKey: "k" })).contextLimit;
  eq(await limit("opus"), 1_000_000, "claude-opus-5-6");
  eq(await limit("gpt"), 1_050_000, "gpt-5.6-luna");
  eq(await limit("grok"), 500_000, "grok-4.7");
  eq(await limit("kimi"), 1_048_576, "moonshotai/kimi-k3");
  eq(await limit("argon"), 1_048_576, "gemini-4-argon");
  eq(await limit("glm"), 1_310_720, "~z-ai/glm-flash-latest");
  eq(await limit("openrouter/anthropic/claude-opus-5"), 1_000_000, "opus via OpenRouter");
  eq(await limit("openrouter/x-ai/grok-4.7"), 500_000, "grok via OpenRouter");
});

await test("resolveModel: the ~rolling-alias id reaches the SDK intact", async () => {
  const r = await resolveModel({ model: "glm", apiKey: "k" });
  eq((r.model as { modelId?: string }).modelId, "~z-ai/glm-flash-latest", "SDK model id");
});

await test("resolveModel: OpenRouter own-namespace id survives the single prefix strip", async () => {
  const r = await resolveModel({ model: "openrouter/openrouter/auto", apiKey: "k" });
  eq((r.model as { modelId?: string }).modelId, "openrouter/auto", "SDK model id");
});

await test("resolveModel: OpenRouter org/model id keeps its org and finds its context limit", async () => {
  const r = await resolveModel({ model: "openrouter/moonshotai/kimi-k2.6", apiKey: "k" });
  eq((r.model as { modelId?: string }).modelId, "moonshotai/kimi-k2.6", "SDK model id");
  eq(r.contextLimit, 262_144, "contextLimit");
  eq(r.maxOutputTokens, 64_000, "maxOutputTokens");
});

await test("resolveModel: getSecret is asked by env-var NAME and beats process.env", async () => {
  const asked: string[] = [];
  process.env.OPENAI_API_KEY = "from-env";
  try {
    const r = await resolveModel({
      model: "gpt",
      getSecret: async (name) => {
        asked.push(name);
        return "from-store";
      },
    });
    eq(asked, ["OPENAI_API_KEY"], "asked");
    eq(r.apiKey, "from-store", "store wins over env");
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});

await test("resolveModel: explicit apiKey skips getSecret; blank apiKey counts as absent", async () => {
  let calls = 0;
  const secret = async () => {
    calls++;
    return "from-store";
  };
  const a = await resolveModel({ model: "gpt", apiKey: "explicit", getSecret: secret });
  eq([a.apiKey, calls], ["explicit", 0], "explicit key, getSecret untouched");
  const b = await resolveModel({ model: "gpt", apiKey: "   ", getSecret: secret });
  eq([b.apiKey, calls], ["from-store", 1], "blank key falls through to getSecret");
});

await test("resolveModel: getSecret miss falls back to process.env", async () => {
  process.env.XAI_API_KEY = "env-xai";
  try {
    const r = await resolveModel({ model: "grok", getSecret: async () => undefined });
    eq([r.provider, r.apiKey], ["xai", "env-xai"], "env fallback");
  } finally {
    delete process.env.XAI_API_KEY;
  }
});

await test("resolveModel: no key anywhere → error names the env var", () =>
  throwsWith(() => resolveModel({ model: "argon" }), "set GOOGLE_API_KEY", "missing key"));

await test("resolveModel: the trap fires before any key lookup", async () => {
  let calls = 0;
  await throwsWith(
    () => resolveModel({ model: "moonshotai/kimi-k2.6", getSecret: async () => (calls++, "k") }),
    'write "openrouter/moonshotai/kimi-k2.6"',
    "trap",
  );
  eq(calls, 0, "getSecret never called");
});

// ── maple ────────────────────────────────────────────────────────────────

await test("resolveModel: maple is a chat-completions model with its window and cap", async () => {
  const r = await resolveModel({ model: "maple/gemma4-31b", apiKey: "k" });
  const m = r.model as { modelId?: string; provider?: string };
  eq([m.provider, m.modelId], ["openai.chat", "gemma4-31b"], "SDK model");
  eq([r.contextLimit, r.maxOutputTokens], [262_144, 24_576], "limits");
  eq((await resolveModel({ model: "maple/gpt-oss-120b", apiKey: "k" })).contextLimit, 131_072, "gpt-oss");
});

await test("mapleReasoningEffort: the nearest effort the model takes, ties to more thinking", () => {
  const cases: [string, string, string][] = [
    ["gemma4-31b", "none", "none"],
    ["gemma4-31b", "medium", "medium"],
    ["gpt-oss-120b", "none", "low"],
    ["gpt-oss-120b", "minimal", "low"],
    ["gpt-oss-120b", "medium", "medium"],
    ["gpt-oss-120b", "xhigh", "high"],
    ["gpt-oss-120b", "max", "high"],
    ["glm-5-3", "none", "low"],
    ["glm-5-3", "medium", "high"],
    ["glm-5-3-flash", "xhigh", "max"],
    ["kimi-k3", "none", "none"],
    ["kimi-k3", "minimal", "low"],
    ["kimi-k3", "medium", "high"],
    ["deepseek-v4-1-flash", "medium", "high"],
    ["deepseek-v4-1-flash", "xhigh", "xhigh"],
    ["llama3-3-70b", "high", "high"],
    ["unlisted", "medium", "medium"],
    ["gpt-oss-120b", "provider-default", "provider-default"],
  ];
  for (const [model, asked, sent] of cases) eq(mapleReasoningEffort(model, asked), sent, `${model} ${asked}`);
});

await test("getProviderOptions(maple): fast is the least thinking the model allows, thinking is high", () => {
  eq(getProviderOptions("maple", "fast", "maple/gemma4-31b"), { openai: { reasoningEffort: "none" } }, "gemma fast");
  eq(getProviderOptions("maple", "fast", "gpt-oss-120b"), { openai: { reasoningEffort: "low" } }, "gpt-oss fast");
  eq(getProviderOptions("maple", "thinking", "maple"), { openai: { reasoningEffort: "high" } }, "default thinking");
  eq(getProviderOptions("maple", undefined, "maple/kimi-k3"), { openai: {} }, "the model's default");
});

await test("computeSessionCost(maple): Maple's own rates, a cached prompt token as input", () => {
  const usage = { input: 600_000, cache_read: 400_000, cache_write: 0, output: 1_000_000 };
  eq(computeSessionCost("maple", usage, "gemma4-31b").toFixed(4), "2.8000", "gemma4-31b: 1M in at 0.80, 1M out at 2.00");
  eq(computeSessionCost("maple", usage, "gpt-oss-120b").toFixed(4), "1.5000", "gpt-oss-120b");
  eq(computeSessionCost("maple", usage, "unlisted").toFixed(4), "33.0000", "unlisted: the dearest listed rate");
});

await test("maple on the wire: MAPLE_BASE_URL via getSecret, /chat/completions, the effort the model takes", async () => {
  const seen: { path?: string; auth?: string; effort?: unknown; model?: unknown }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, effort: json.reasoning_effort, model: json.model });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "391" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = (entries: Record<string, string>) => async (name: string) => entries[name];
  try {
    const asked: string[] = [];
    const gemma = await resolveModel({
      model: "maple/gemma4-31b",
      getSecret: async (name) => (asked.push(name), ({ MAPLE_API_KEY: "mk", MAPLE_BASE_URL: `${root}/v1` } as Record<string, string>)[name]),
    });
    eq(asked, ["MAPLE_API_KEY", "MAPLE_BASE_URL"], "asked by name");
    const r = await generateText({ model: gemma.model, prompt: "hi", reasoning: "none", maxRetries: 0 } as any);
    eq(r.text, "391", "text");
    eq([r.usage.inputTokens, r.usage.outputTokens, r.usage.inputTokenDetails?.cacheReadTokens], [100, 10, 40], "usage");
    // gpt-oss takes low | medium | high: none is sent as low
    const oss = await resolveModel({ model: "maple/gpt-oss-120b", getSecret: store({ MAPLE_API_KEY: "mk", MAPLE_BASE_URL: `${root}/v1` }) });
    await generateText({ model: oss.model, prompt: "hi", reasoning: "none", maxRetries: 0 } as any);
    // providerOptions too, through a gateway (a caller's baseUrl): its
    // OpenAI-compatible route, the id naming Maple, the effort still one the
    // model takes, and MAPLE_BASE_URL not used
    const glm = await resolveModel({ model: "maple/glm-5-3", baseUrl: root, apiKey: "vk", getSecret: store({ MAPLE_BASE_URL: "http://127.0.0.1:1/v1" }) });
    await generateText({ model: glm.model, prompt: "hi", providerOptions: getProviderOptions("maple", undefined, "glm-5-3") as any, reasoning: "medium", maxRetries: 0 } as any);
    eq([glm.provider, glm.modelId, glm.maxOutputTokens], ["maple", "glm-5-3", 24_576], "routed: Maple's own limits");
    // a caller's own endpoint (getModel's `endpoint`; a bare root gets /v1)
    await generateText({ model: getModel("maple", { modelName: "maple/llama3-3-70b", apiKey: "ek", endpoint: root }), prompt: "hi", maxRetries: 0 });
    // the env-only path (getModel)
    process.env.MAPLE_API_KEY = "env-key";
    process.env.MAPLE_BASE_URL = `${root}/v1`;
    await generateText({ model: getModel("maple", { modelName: "maple/kimi-k3" }), prompt: "hi", maxRetries: 0 });
    eq(seen, [
      { path: "/v1/chat/completions", auth: "Bearer mk", effort: "none", model: "gemma4-31b" },
      { path: "/v1/chat/completions", auth: "Bearer mk", effort: "low", model: "gpt-oss-120b" },
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", effort: "high", model: "maple/glm-5-3" },
      { path: "/v1/chat/completions", auth: "Bearer ek", model: "llama3-3-70b" },
      { path: "/v1/chat/completions", auth: "Bearer env-key", model: "kimi-k3" },
    ], "requests");
  } finally {
    server.close();
    delete process.env.MAPLE_API_KEY;
    delete process.env.MAPLE_BASE_URL;
  }
});

await test("maple: no MAPLE_BASE_URL anywhere → the proxy on localhost:8080", async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    urls.push(typeof input === "string" ? input : input.url);
    throw new Error("recorded");
  }) as typeof fetch;
  try {
    const r = await resolveModel({ model: "maple/gemma4-31b", apiKey: "k", getSecret: async () => undefined });
    await throwsWith(() => generateText({ model: r.model, prompt: "hi", maxRetries: 0 }), "recorded", "request");
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(urls, ["http://localhost:8080/v1/chat/completions"], "default url");
});

// ── numes ────────────────────────────────────────────────────────────────

await test("resolveModel: numes is a chat-completions model with its window and cap", async () => {
  const r = await resolveModel({ model: "numes/z-ai/glm-5.3", apiKey: "k" });
  const m = r.model as { modelId?: string; provider?: string };
  eq([m.provider, m.modelId], ["openai.chat", "z-ai/glm-5.3"], "SDK model");
  eq([r.contextLimit, r.maxOutputTokens], [262_144, 24_576], "limits");
  eq((await resolveModel({ model: "numes/z-ai/glm-5.3-flash", apiKey: "k" })).contextLimit, 1_048_576, "flash");
  eq((await resolveModel({ model: "numes/anthropic/claude-fable-5", apiKey: "k" })).contextLimit, 131_072, "unlisted");
});

await test("getProviderOptions(numes): fast is none, thinking is high, else the model's default", () => {
  eq(getProviderOptions("numes", "fast", "numes/z-ai/glm-5.3"), { openai: { reasoningEffort: "none" } }, "fast");
  eq(getProviderOptions("numes", "thinking", "numes"), { openai: { reasoningEffort: "high" } }, "thinking");
  eq(getProviderOptions("numes", undefined, "numes/z-ai/glm-5.3"), { openai: {} }, "the model's default");
});

await test("computeSessionCost(numes): the free models cost nothing, an unlisted one the dearest rate", () => {
  const usage = { input: 600_000, cache_read: 400_000, cache_write: 0, output: 1_000_000 };
  eq(computeSessionCost("numes", usage, "z-ai/glm-5.3"), 0, "glm-5.3");
  eq(computeSessionCost("numes", usage, "nvidia/nemotron-3-ultra-550b-a55b"), 0, "nemotron ultra");
  eq(computeSessionCost("numes", usage, "someone/something-new").toFixed(2), "73.64", "unlisted: 1M in at 12.28, 1M out at 61.36");
});

await test("numes on the wire: NUMES_BASE_URL via getSecret, /api/v1/chat/completions, the effort as asked", async () => {
  const seen: { path?: string; auth?: string; effort?: unknown; model?: unknown }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, effort: json.reasoning_effort, model: json.model });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 17, completion_tokens: 3, cost: 0, prompt_tokens_details: { cached_tokens: 0 } },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = (entries: Record<string, string>) => async (name: string) => entries[name];
  try {
    const asked: string[] = [];
    const glm = await resolveModel({
      model: "numes/z-ai/glm-5.3",
      getSecret: async (name) => (asked.push(name), ({ NUMES_API_KEY: "nk", NUMES_BASE_URL: `${root}/api/v1` } as Record<string, string>)[name]),
    });
    eq(asked, ["NUMES_API_KEY", "NUMES_BASE_URL"], "asked by name");
    const r = await generateText({ model: glm.model, prompt: "hi", reasoning: "medium", maxRetries: 0 } as any);
    eq(r.text, "pong", "text");
    eq([r.usage.inputTokens, r.usage.outputTokens], [17, 3], "usage");
    // providerOptions, through a gateway (a caller's baseUrl): its
    // OpenAI-compatible route, the id naming Numes, NUMES_BASE_URL not used
    const flash = await resolveModel({ model: "numes/z-ai/glm-5.3-flash", baseUrl: root, apiKey: "vk", getSecret: store({ NUMES_BASE_URL: "http://127.0.0.1:1/api/v1" }) });
    await generateText({ model: flash.model, prompt: "hi", providerOptions: getProviderOptions("numes", "fast") as any, maxRetries: 0 } as any);
    // a caller's own endpoint (getModel's `endpoint`; a bare root gets /api/v1)
    await generateText({ model: getModel("numes", { modelName: "numes/z-ai/glm-5.3", apiKey: "ek", endpoint: root }), prompt: "hi", maxRetries: 0 });
    // the env-only path (getModel)
    process.env.NUMES_API_KEY = "env-key";
    process.env.NUMES_BASE_URL = `${root}/api/v1`;
    await generateText({ model: getModel("numes", { modelName: "numes/nvidia/nemotron-3-ultra-550b-a55b" }), prompt: "hi", maxRetries: 0 });
    eq(seen, [
      { path: "/api/v1/chat/completions", auth: "Bearer nk", effort: "medium", model: "z-ai/glm-5.3" },
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", effort: "none", model: "numes/z-ai/glm-5.3-flash" },
      { path: "/api/v1/chat/completions", auth: "Bearer ek", model: "z-ai/glm-5.3" },
      { path: "/api/v1/chat/completions", auth: "Bearer env-key", model: "nvidia/nemotron-3-ultra-550b-a55b" },
    ], "requests");
  } finally {
    server.close();
    delete process.env.NUMES_API_KEY;
    delete process.env.NUMES_BASE_URL;
  }
});

// ── tokenfactory ─────────────────────────────────────────────────────────

await test("resolveModel: tokenfactory is a chat-completions model with the prompt its gateway takes", async () => {
  const r = await resolveModel({ model: "tokenfactory/glm-5.3", apiKey: "k" });
  const m = r.model as { modelId?: string; provider?: string };
  eq([m.provider, m.modelId], ["openai.chat", "glm-5.3"], "SDK model");
  eq([r.contextLimit, r.maxOutputTokens], [917_504, 64_000], "limits: max_input_tokens, a tenth of the window");
  eq((await resolveModel({ model: "tokenfactory/qwen3.8-27b", apiKey: "k" })).contextLimit, 196_608, "qwen");
  eq((await resolveModel({ model: "tokenfactory/something-new", apiKey: "k" })).contextLimit, 196_608, "unlisted: the smallest");
});

await test("getProviderOptions(tokenfactory): fast is none, thinking is high, else the model's default", () => {
  eq(getProviderOptions("tokenfactory", "fast", "tokenfactory/glm-5.3"), { openai: { reasoningEffort: "none" } }, "fast");
  eq(getProviderOptions("tokenfactory", "thinking", "tokenfactory"), { openai: { reasoningEffort: "high" } }, "thinking");
  eq(getProviderOptions("tokenfactory", undefined, "tokenfactory/glm-5.3"), { openai: {} }, "the model's default");
});

await test("computeSessionCost(tokenfactory): each model at what the gateway billed, an unlisted one the dearest rate", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 1_000_000 };
  eq(computeSessionCost("tokenfactory", usage, "glm-5.3"), 0, "glm-5.3 is free");
  eq(computeSessionCost("tokenfactory", usage, "glm-5.3-flash").toFixed(2), "0.65", "glm-5.3-flash: 0.15 + 0.50");
  eq(computeSessionCost("tokenfactory", usage, "nemotron-3-ultra").toFixed(2), "3.00", "nemotron-3-ultra: 0.60 + 2.40");
  eq(computeSessionCost("tokenfactory", usage, "something-new").toFixed(2), "3.00", "unlisted: nemotron-3-ultra's rate");
  eq(getModelPrice("tokenfactory", "something-new"), undefined, "no price of its own for the picker");
});

await test("tokenfactory on the wire: TOKENFACTORY_BASE_URL via getSecret, /v1/chat/completions, the effort as asked", async () => {
  const seen: { path?: string; auth?: string; effort?: unknown; model?: unknown }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, effort: json.reasoning_effort, model: json.model });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 17, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = (entries: Record<string, string>) => async (name: string) => entries[name];
  try {
    const asked: string[] = [];
    const glm = await resolveModel({
      model: "tokenfactory/glm-5.3",
      getSecret: async (name) => (asked.push(name), ({ TOKENFACTORY_API_KEY: "tk", TOKENFACTORY_BASE_URL: `${root}/v1` } as Record<string, string>)[name]),
    });
    eq(asked, ["TOKENFACTORY_API_KEY", "TOKENFACTORY_BASE_URL"], "asked by name");
    const r = await generateText({ model: glm.model, prompt: "hi", reasoning: "medium", maxRetries: 0 } as any);
    eq([r.text, r.usage.inputTokens, r.usage.outputTokens], ["pong", 17, 3], "text and usage");
    // through a gateway (a caller's baseUrl): its OpenAI-compatible route,
    // the id naming Token Factory, TOKENFACTORY_BASE_URL not used
    const flash = await resolveModel({ model: "tokenfactory/glm-5.3-flash", baseUrl: root, apiKey: "vk", getSecret: store({ TOKENFACTORY_BASE_URL: "http://127.0.0.1:1/v1" }) });
    await generateText({ model: flash.model, prompt: "hi", providerOptions: getProviderOptions("tokenfactory", "fast") as any, maxRetries: 0 } as any);
    // a caller's own endpoint (getModel's `endpoint`; a bare root gets /v1)
    await generateText({ model: getModel("tokenfactory", { modelName: "tokenfactory/glm-5.3", apiKey: "ek", endpoint: root }), prompt: "hi", maxRetries: 0 });
    // the env-only path (getModel)
    process.env.TOKENFACTORY_API_KEY = "env-key";
    process.env.TOKENFACTORY_BASE_URL = `${root}/v1`;
    await generateText({ model: getModel("tokenfactory", { modelName: "tokenfactory/kimi-k3.1-pro" }), prompt: "hi", maxRetries: 0 });
    eq(seen, [
      { path: "/v1/chat/completions", auth: "Bearer tk", effort: "medium", model: "glm-5.3" },
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", effort: "none", model: "tokenfactory/glm-5.3-flash" },
      { path: "/v1/chat/completions", auth: "Bearer ek", model: "glm-5.3" },
      { path: "/v1/chat/completions", auth: "Bearer env-key", model: "kimi-k3.1-pro" },
    ], "requests");
  } finally {
    server.close();
    delete process.env.TOKENFACTORY_API_KEY;
    delete process.env.TOKENFACTORY_BASE_URL;
  }
});

await test("tokenfactory: no TOKENFACTORY_BASE_URL anywhere → gateway.trytokenfactory.dev", async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    urls.push(typeof input === "string" ? input : input.url);
    throw new Error("recorded");
  }) as typeof fetch;
  try {
    const r = await resolveModel({ model: "tokenfactory/glm-5.3", apiKey: "k", getSecret: async () => undefined });
    await throwsWith(() => generateText({ model: r.model, prompt: "hi", maxRetries: 0 }), "recorded", "request");
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(urls, ["https://gateway.trytokenfactory.dev/v1/chat/completions"], "default url");
});

// ── tinker ────────────────────────────────────────────────────────────────

const TINKER_CHECKPOINT =
  "Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://a5f411d9-ff9c-5927-b716-cbcba443238d:train:0/sampler_weights/strut-orchestrator-cycle1-50ex";

await test("resolveModel: tinker handles base serving models, LoRA checkpoint ids, and embedded :peft:<ctx>: windows", async () => {
  const base = await resolveModel({ model: "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving", apiKey: "k" });
  const bm = base.model as { modelId?: string; provider?: string };
  eq([bm.provider, bm.modelId], ["tinker.chat", "Qwen/Qwen4-35B-A3B:peft:262144:serving"], "base SDK model");
  eq([base.contextLimit, base.maxOutputTokens], [262_144, 24_576], "base limits");

  const ckpt = await resolveModel({ model: `tinker/${TINKER_CHECKPOINT}`, apiKey: "k" });
  const cm = ckpt.model as { modelId?: string; provider?: string };
  eq([cm.provider, cm.modelId], ["tinker.chat", TINKER_CHECKPOINT], "checkpoint SDK model preserves colons, semicolon, and tinker://");
  eq([ckpt.provider, ckpt.modelId, ckpt.name], ["tinker", TINKER_CHECKPOINT, `tinker/${TINKER_CHECKPOINT}`], "checkpoint ref");
  eq([ckpt.contextLimit, ckpt.maxOutputTokens], [262_144, 24_576], "checkpoint inherits base limits");

  const unprefixed = await resolveModel({ model: TINKER_CHECKPOINT, apiKey: "k" });
  const um = unprefixed.model as { modelId?: string; provider?: string };
  eq([um.provider, um.modelId], ["tinker.chat", TINKER_CHECKPOINT], "unprefixed checkpoint routes to tinker");
  eq([unprefixed.provider, unprefixed.name], ["tinker", `tinker/${TINKER_CHECKPOINT}`], "unprefixed canonicalized");

  const customCtx = await resolveModel({ model: "tinker/meta-llama/Llama-4-70B:peft:131072:serving;tinker://run-1/sampler_weights/w", apiKey: "k" });
  eq([customCtx.contextLimit, customCtx.maxOutputTokens], [131_072, 12_288], "unlisted checkpoint parses :peft:<ctx>:");
});

await test("getProviderOptions(tinker): always high effort regardless of thinkingSpeed", () => {
  eq(getProviderOptions("tinker", "fast", `tinker/${TINKER_CHECKPOINT}`), { tinker: { reasoningEffort: "high" } }, "fast");
  eq(getProviderOptions("tinker", "thinking", "tinker"), { tinker: { reasoningEffort: "high" } }, "thinking");
  eq(getProviderOptions("tinker", undefined, "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving"), { tinker: { reasoningEffort: "high" } }, "default");
});

await test("tinker on the wire: TINKER_API_KEY + TINKER_BASE_URL via getSecret, /prod/oai/api/v1/chat/completions, checkpoint id intact, always high effort", async () => {
  const seen: { path?: string; auth?: string; effort?: unknown; model?: unknown }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, effort: json.reasoning_effort, model: json.model });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 17, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = (entries: Record<string, string>) => async (name: string) => entries[name];
  try {
    const asked: string[] = [];
    const ckpt = await resolveModel({
      model: `tinker/${TINKER_CHECKPOINT}`,
      getSecret: async (name) => (asked.push(name), ({ TINKER_API_KEY: "tinker-secret", TINKER_BASE_URL: `${root}/prod/oai/api/v1` } as Record<string, string>)[name]),
    });
    eq(asked, ["TINKER_API_KEY", "TINKER_BASE_URL"], "asked by name");
    const r = await generateText({ model: ckpt.model, prompt: "hi", reasoning: "medium", maxRetries: 0 } as any);
    eq([r.text, r.usage.inputTokens, r.usage.outputTokens], ["pong", 17, 3], "text and usage");
    // through a gateway (a caller's baseUrl): its OpenAI-compatible route,
    // the id naming Tinker, TINKER_BASE_URL not used, effort forced to high
    const routed = await resolveModel({
      model: `tinker/${TINKER_CHECKPOINT}`,
      baseUrl: root,
      apiKey: "vk",
      getSecret: store({ TINKER_BASE_URL: "http://127.0.0.1:1/prod/oai/api/v1" }),
    });
    await generateText({ model: routed.model, prompt: "hi", reasoning: "low", maxRetries: 0 } as any);
    // a caller's own endpoint (getModel's `endpoint`; a bare root gets /prod/oai/api/v1) with no reasoning passed
    await generateText({ model: getModel("tinker", { modelName: "tinker/thinkingmachines/Inkling-2-Mini:peft:262144:serving", apiKey: "ek", endpoint: root }), prompt: "hi", maxRetries: 0 });
    // the env-only path (getModel) with no reasoning passed
    process.env.TINKER_API_KEY = "env-tinker-key";
    process.env.TINKER_BASE_URL = `${root}/prod/oai/api/v1`;
    await generateText({ model: getModel("tinker", { modelName: TINKER_CHECKPOINT }), prompt: "hi", maxRetries: 0 });
    eq(seen, [
      { path: "/prod/oai/api/v1/chat/completions", auth: "Bearer tinker-secret", effort: "high", model: TINKER_CHECKPOINT },
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", effort: "high", model: `tinker/${TINKER_CHECKPOINT}` },
      { path: "/prod/oai/api/v1/chat/completions", auth: "Bearer ek", effort: "high", model: "thinkingmachines/Inkling-2-Mini:peft:262144:serving" },
      { path: "/prod/oai/api/v1/chat/completions", auth: "Bearer env-tinker-key", effort: "high", model: TINKER_CHECKPOINT },
    ], "requests");
  } finally {
    server.close();
    delete process.env.TINKER_API_KEY;
    delete process.env.TINKER_BASE_URL;
  }
});

await test("tinker: the model's thinking (reasoning_content) is read, streamed or not, and sent back on the next request as it came", async () => {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      bodies.push(json);
      if (json.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: json.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ role: "assistant", reasoning_content: "Plan: " }));
        res.write(chunk({ reasoning_content: "say pong." }));
        res.write(chunk({ content: "pong" }));
        res.write(chunk({}, "stop"));
        res.end(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: json.model, choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } } })}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong", reasoning_content: "Plan: say pong." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { model } = await resolveModel({ model: `tinker/${TINKER_CHECKPOINT}`, getSecret: async (name) => ({ TINKER_API_KEY: "k", TINKER_BASE_URL: `${root}/prod/oai/api/v1` } as Record<string, string>)[name] });
    const first = await generateText({ model, prompt: "ping", maxRetries: 0 });
    eq([first.text, first.reasoningText], ["pong", "Plan: say pong."], "generated");
    const streamed = streamText({ model, prompt: "ping", maxRetries: 0 });
    eq([await streamed.text, await streamed.reasoningText], ["pong", "Plan: say pong."], "streamed");
    await generateText({ model, messages: [{ role: "user", content: "ping" }, ...first.response.messages, { role: "user", content: "again" }], maxRetries: 0 });
    eq(bodies.at(-1).messages, [
      { role: "user", content: "ping" },
      { role: "assistant", content: "pong", reasoning_content: "Plan: say pong." },
      { role: "user", content: "again" },
    ], "history sends the thinking back");
  } finally {
    server.close();
  }
});

await test("tinker: no TINKER_BASE_URL anywhere → serving.thinkingmachines.dev/prod/oai/api/v1", async () => {
  const urls: string[] = [];
  const auths: (string | null)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    urls.push(typeof input === "string" ? input : input.url);
    const h = new Headers(init?.headers);
    auths.push(h.get("authorization"));
    throw new Error("recorded");
  }) as typeof fetch;
  try {
    const r = await resolveModel({ model: `tinker/${TINKER_CHECKPOINT}`, apiKey: "tinker-live-key", getSecret: async () => undefined });
    await throwsWith(() => generateText({ model: r.model, prompt: "hi", maxRetries: 0 }), "recorded", "request");
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(urls, ["https://serving.thinkingmachines.dev/prod/oai/api/v1/chat/completions"], "default url");
  eq(auths, ["Bearer tinker-live-key"], "auth header");
});

// ── a cost the provider reports ──────────────────────────────────────────

await test("a reported cost reaches the call's usage.raw: Numes' usage, Token Factory's stream and header", async () => {
  // Each request names the cost to report in its prompt: "cost=<n>|<how>".
  const leaked: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      leaked.push(req.headers["x-aieo-cost-call"]);
      const json = JSON.parse(body);
      const said = String(json.messages.at(-1).content.at?.(-1)?.text ?? json.messages.at(-1).content);
      const [, n, how] = /cost=([\d.]+)\|(\w+)/.exec(said)!;
      const cost = Number(n);
      const usage = { prompt_tokens: 10, completion_tokens: 2 };
      if (json.stream) {
        // LiteLLM's stream header is sent before the cost is known: 0.
        res.writeHead(200, { "content-type": "text/event-stream", "x-litellm-response-cost": "0.0" });
        const chunk = (o: object) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: json.model, ...o })}\n\n`);
        chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "pong" } }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        // The usage chunk split across two writes, as a socket may.
        const last = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: json.model, choices: [], usage: how === "none" ? usage : { ...usage, cost } })}\n\n`;
        res.write(last.slice(0, 40));
        setTimeout(() => res.end(last.slice(40) + "data: [DONE]\n\n"), 5);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", ...(how === "header" ? { "x-litellm-response-cost": String(cost) } : {}) });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        usage: how === "body" ? { ...usage, cost } : usage,
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const rawCost = (usage: unknown) => (usage as { raw?: { cost?: unknown } }).raw?.cost;
  try {
    const numes = (await resolveModel({ model: "numes/z-ai/glm-5.3-flash", apiKey: "k", getSecret: async (n) => (n === "NUMES_BASE_URL" ? `${root}/api/v1` : undefined) })).model;
    const tf = (await resolveModel({ model: "tokenfactory/glm-5.3-flash", apiKey: "k", getSecret: async (n) => (n === "TOKENFACTORY_BASE_URL" ? `${root}/v1` : undefined) })).model;
    const once = async (model: typeof numes, prompt: string) => (await generateText({ model, prompt, maxRetries: 0 })).steps[0].usage;
    const streamed = async (model: typeof numes, prompt: string) => {
      const s = streamText({ model, prompt, maxRetries: 0 });
      eq(await s.text, "pong", "streamed text");
      return (await s.steps)[0].usage;
    };
    eq(rawCost(await once(numes, "cost=0.0042|body")), 0.0042, "Numes, not streamed: its usage");
    eq(rawCost(await streamed(numes, "cost=0.0031|stream")), 0.0031, "Numes, streamed: the usage chunk");
    eq(rawCost(await once(tf, "cost=0.0000734|header")), 0.0000734, "Token Factory, not streamed: its header");
    eq(rawCost(await streamed(tf, "cost=0.0000367|stream")), 0.0000367, "Token Factory, streamed: the usage chunk, not the header's 0");
    eq(rawCost(await streamed(tf, "cost=0|none")), undefined, "a free model's stream reports none: priced from the table");
    eq(rawCost(await once(tf, "cost=0|plain")), undefined, "nothing reported, nothing added");
    // Calls in flight at once on one model each keep their own.
    const both = await Promise.all([once(numes, "cost=0.5|body"), streamed(numes, "cost=0.25|stream"), once(numes, "cost=0.125|body")]);
    eq(both.map(rawCost), [0.5, 0.25, 0.125], "parallel calls");
    eq((both[0] as { inputTokens?: number }).inputTokens, 10, "the tokens as they were");
    eq(leaked.filter((h) => h !== undefined), [], "the call header never reaches the provider");
  } finally {
    server.close();
  }
});

// ── a provider only a gateway has ───────────────────────────────────────

await test("a provider aieo does not know, through a gateway: its OpenAI-compatible route, the id naming it", async () => {
  const seen: { path?: string; auth?: string; model?: unknown }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, model: json.model });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const r = await resolveModel({ model: "acme/llama-4", provider: "acme", baseUrl: root, apiKey: "vk" });
    eq([r.provider, r.modelId, r.name], ["acme", "llama-4", "acme/llama-4"], "ref");
    eq([r.contextLimit, r.maxOutputTokens], [128_000, 12_288], "unknown limits: the fallback window, a conservative cap");
    eq((r.model as { provider?: string }).provider, "openai.chat", "chat completions");
    eq((await generateText({ model: r.model, prompt: "hi", maxRetries: 0 })).text, "hi", "text");
    // the bare id with the provider named works too
    await generateText({ model: (await resolveModel({ model: "llama-4", provider: "acme", baseUrl: root, apiKey: "vk" })).model, prompt: "hi", maxRetries: 0 });
    eq(seen, [
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", model: "acme/llama-4" },
      { path: "/openai/v1/chat/completions", auth: "Bearer vk", model: "acme/llama-4" },
    ], "requests");
  } finally {
    server.close();
  }
  // Without a gateway it is unknown, as before; a gateway needs its key and a name it can hold.
  await throwsWith(() => resolveModel({ model: "acme/llama-4", provider: "acme", apiKey: "k" }), 'Unknown LLM provider: "acme"', "no gateway");
  await throwsWith(() => resolveModel({ model: "acme/llama-4", apiKey: "k", baseUrl: "http://gw" }), "has no provider prefix", "named only by the model: the trap, as before");
  await throwsWith(() => resolveModel({ model: "acme/llama-4", provider: "acme", baseUrl: "http://gw" }), "pass the gateway's key", "no key");
  await throwsWith(() => resolveModel({ model: "x", provider: "Acme Co", apiKey: "k", baseUrl: "http://gw" }), "Unknown LLM provider", "not a name a gateway takes");
  await throwsWith(() => resolveModel({ provider: "acme", apiKey: "k", baseUrl: "http://gw" }), "A model name is required", "no model");
  eq(computeSessionCost("acme", { input: 1_000_000, cache_read: 0, cache_write: 0, output: 1_000_000 }, "llama-4"), 0, "no rate here: the gateway bills it");
});

await test("numes: no NUMES_BASE_URL anywhere → api.numes.ai", async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    urls.push(typeof input === "string" ? input : input.url);
    throw new Error("recorded");
  }) as typeof fetch;
  try {
    const r = await resolveModel({ model: "numes/z-ai/glm-5.3", apiKey: "k", getSecret: async () => undefined });
    await throwsWith(() => generateText({ model: r.model, prompt: "hi", maxRetries: 0 }), "recorded", "request");
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(urls, ["https://api.numes.ai/api/v1/chat/completions"], "default url");
});

// ── KEY_HEADER_ENV: an organization-wide Anthropic key names its workspace ──

await test("KEY_HEADER_ENV: Anthropic's workspace is listed beside its key", () => {
  eq(KEY_HEADER_ENV.anthropic, { ANTHROPIC_WORKSPACE_ID: "anthropic-workspace-id" }, "anthropic");
  eq(KEY_HEADER_ENV.openai, undefined, "openai has none");
});

await test("anthropic-workspace-id: sent with a looked-up key, never with a caller's own", async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers["anthropic-workspace-id"] as string | undefined);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const send = async (model: any) => {
    await throwsWith(() => generateText({ model, prompt: "hi", maxRetries: 0 }), "recorded", "request");
  };
  const store = (entries: Record<string, string>) => async (name: string) => entries[name];
  try {
    // resolveModel, key and workspace from getSecret (trimmed)
    await send((await resolveModel({
      model: "sonnet",
      getSecret: store({ ANTHROPIC_API_KEY: "k", ANTHROPIC_WORKSPACE_ID: " wrkspc_store " }),
    })).model);
    // a workspace key: none set anywhere
    await send((await resolveModel({ model: "sonnet", getSecret: store({ ANTHROPIC_API_KEY: "k" }) })).model);
    // getSecret misses → env, for the workspace as for the key
    process.env.ANTHROPIC_API_KEY = "k";
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_env";
    await send((await resolveModel({ model: "sonnet", getSecret: store({}) })).model);
    // caller headers win
    await send((await resolveModel({ model: "sonnet", headers: { "anthropic-workspace-id": "wrkspc_caller" } })).model);
    // a caller's own key brings its own workspace
    await send((await resolveModel({ model: "sonnet", apiKey: "vk-user" })).model);
    // the env-only path: getModel / getModelDetails
    await send(getModel("anthropic"));
    await send(getModelDetails("sonnet").model);
    await send(getModel("anthropic", { apiKey: "vk-user" }));
    eq(
      seen,
      ["wrkspc_store", undefined, "wrkspc_env", "wrkspc_caller", undefined, "wrkspc_env", "wrkspc_env", undefined],
      "workspace header per request",
    );
  } finally {
    server.close();
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_WORKSPACE_ID;
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
