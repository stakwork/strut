// Keyless model-name resolution, plus a one-call resolver that goes all the
// way to a LanguageModel. ADDITIVE over provider.ts: nothing there changes
// behavior, and everything here is built from its exported pieces.
//
// Name grammar (the one getProviderForModel / getModel already implement):
// split on "/" and strip the FIRST segment only when it names an aieo
// provider. Whatever follows is the provider's own id, which may itself
// contain slashes (OpenRouter ids are "org/model"). So:
//
//   sonnet                            anthropic   claude-sonnet-5-5     (alias)
//   claude-sonnet-5-5                 anthropic   claude-sonnet-5-5     (inferred)
//   anthropic/claude-sonnet-5-5       anthropic   claude-sonnet-5-5
//   openrouter/moonshotai/kimi-k2.6   openrouter  moonshotai/kimi-k2.6
//   openrouter/openrouter/auto        openrouter  openrouter/auto
//   openai/gpt-5                      openai      gpt-5                 (direct, NOT via OpenRouter)
//   openrouter/openai/gpt-5           openrouter  openai/gpt-5
//   numes/z-ai/glm-5.3                numes       z-ai/glm-5.3
//   tokenfactory/glm-5.3              tokenfactory glm-5.3
//   moonshotai/kimi-k2.6              rejected — no provider prefix (see canonicalModelName)
//
// The canonical form is "<provider>/<modelId>": two segments for direct
// providers, three for OpenRouter and Numes. It round-trips through
// getModel, and it is unaffected by gateway config (Bifrost's wire prefixes
// are added inside getModel and never surface).

import type { LanguageModel } from "ai";
import { RECORD_MAX_OUTPUT_TOKENS, findProviderRecord, recordModel, type ProviderRecord } from "./records.js";
import {
  API_KEY_ENV,
  BASE_URL_ENV,
  DEFAULT_BASE_URLS,
  DEFAULT_MODELS,
  MAPLE_MODELS,
  MODELS,
  NUMES_MODELS,
  PROVIDERS,
  TINKER_MODELS,
  TOKENFACTORY_MODELS,
  getCatalogEntry,
  getContextLimit,
  getMediaModel,
  getModel,
  getProviderForModel,
  isTinkerCheckpointId,
  KEY_HEADER_ENV,
  keyHeaders,
  llmFetch,
  normalizeApiKey,
  tinkerBaseModel,
  type MediaKind,
  type MediaModels,
  type ModelName,
  type Provider,
} from "./provider.js";
import { env } from "./env.js";

export interface ModelOption {
  provider: Provider;
  alias: ModelName;
  modelId: string;
  /** The provider's default — what you get with no model name at all. */
  default: boolean;
}

/**
 * Every alias in the MODELS table, in PROVIDERS order. Pure and keyless,
 * which is what a UI picker or a server-config endpoint needs.
 */
export function listModels(): ModelOption[] {
  const out: ModelOption[] = [];
  for (const provider of PROVIDERS) {
    for (const [alias, modelId] of Object.entries(MODELS[provider])) {
      if (!modelId) continue;
      out.push({
        provider,
        alias: alias as ModelName,
        modelId,
        default: DEFAULT_MODELS[provider] === modelId,
      });
    }
  }
  return out;
}

export interface ParsedModelName {
  /** Set only when the name carries an explicit "<provider>/" prefix. */
  provider?: Provider;
  /** The name with that prefix stripped. Aliases are NOT resolved here.
   *  undefined for an empty name (or a bare "<provider>/"). */
  modelId?: string;
}

/** Pure syntax: strip an explicit provider prefix, nothing else. */
export function parseModelName(name?: string): ParsedModelName {
  if (!name) return {};
  const slash = name.indexOf("/");
  if (slash > 0) {
    const head = name.slice(0, slash);
    if (PROVIDERS.includes(head as Provider)) {
      return { provider: head as Provider, modelId: name.slice(slash + 1) || undefined };
    }
  }
  return { modelId: name };
}

export interface ModelRef {
  provider: Provider;
  /** Concrete id as the provider knows it (alias resolved, prefix stripped). */
  modelId: string;
  /** Canonical "<provider>/<modelId>" — unambiguous, itself a valid model name. */
  name: string;
}

const ALIASES = new Set<string>(Object.values(MODELS).flatMap((m) => Object.keys(m)));

function envProvider(): Provider | undefined {
  const v = env.LLM_PROVIDER;
  return v && PROVIDERS.includes(v as Provider) ? (v as Provider) : undefined;
}

/**
 * Resolve a model name to its provider + concrete id WITHOUT an API key.
 * Follows getModel's rules — explicit `provider` wins, then an explicit
 * prefix, then getProviderForModel's inference; aliases map through MODELS;
 * no name → the provider's default — so what this reports is what
 * resolveModel / getModel will build. (One deliberate extra: an alias after
 * a prefix, "anthropic/sonnet", resolves too.)
 *
 * Rejects the one input getModel silently gets wrong: a slashed name whose
 * first segment is NOT a provider ("moonshotai/kimi-k2.6") with nothing
 * else naming the provider — inference falls to the default and the request
 * 404s at the wrong API. Say so up front, with the fix. LLM_PROVIDER, when
 * set, counts as "something naming the provider", exactly as it does for
 * getProviderForModel.
 */
export function canonicalModelName(model?: string, provider?: Provider | string): ModelRef {
  const parsed = parseModelName(model);
  const chosen = provider ?? parsed.provider ?? getProviderForModel(model);
  if (!PROVIDERS.includes(chosen as Provider)) {
    throw new Error(`Unknown LLM provider: "${chosen}". Supported: ${PROVIDERS.join(", ")}`);
  }
  const p = chosen as Provider;

  if (model && !provider && !parsed.provider && model.includes("/") && !envProvider() && !isTinkerCheckpointId(model)) {
    const head = model.split("/")[0];
    throw new Error(
      `Model "${model}" has no provider prefix: "${head}" is not a provider (${PROVIDERS.join(", ")}). ` +
        `For an OpenRouter-hosted model write "openrouter/${model}", for one on Numes "numes/${model}", for one on Tinker "tinker/${model}"; ` +
        `otherwise pass the provider explicitly.`,
    );
  }
  // A Maple or Token Factory id names no provider by itself (gemma4-31b and
  // glm-5.3 are served elsewhere too): theirs only when the name says so,
  // never by inference.
  if (model && !provider && !parsed.provider && !envProvider()) {
    if (MAPLE_MODELS[model]) throw new Error(`Model "${model}" names no provider. On Maple it is "maple/${model}".`);
    if (TOKENFACTORY_MODELS[model]) {
      throw new Error(`Model "${model}" names no provider. On Token Factory it is "tokenfactory/${model}".`);
    }
  }

  let modelId = parsed.modelId;
  if (modelId && ALIASES.has(modelId)) {
    const hit = MODELS[p][modelId as ModelName];
    if (!hit) {
      throw new Error(
        `Model "${modelId}" is not available for provider "${p}". ` +
          `Available models: ${Object.keys(MODELS[p]).join(", ")}`,
      );
    }
    modelId = hit;
  }
  if (!modelId) modelId = DEFAULT_MODELS[p];
  return { provider: p, modelId, name: `${p}/${modelId}` };
}

/**
 * Per-call output-token cap. Anthropic runs at the model's own limit (128k,
 * 64k for the 4.5 models). @ai-sdk/anthropic sends `maxOutputTokens` plus
 * an `enabled` thinking budget as `max_tokens` and, for a model it knows,
 * clamps a sum over the limit with a warning on every call — so the budget
 * in `providerOptions` is taken off here and the request fits as sent.
 * OpenAI-compatible hosts (OpenRouter et al) reject max_tokens above the
 * model limit rather than clamping, so they keep the conservative 64k
 * default. An explicit MAX_OUTPUT_TOKENS env wins, within an Anthropic
 * model's limit. With the model catalog loaded (`loadModelCatalog`), a
 * model's own `max_output_tokens` lowers either cap, never raises it.
 */
export function maxOutputTokensFor(
  provider?: string,
  modelId?: string,
  providerOptions?: unknown,
): number {
  const fromEnv = Number(env.MAX_OUTPUT_TOKENS);
  const ownTable = provider === "maple" || provider === "numes" || provider === "tokenfactory" || provider === "tinker";
  const sheet =
    modelId && provider && !ownTable && PROVIDERS.includes(provider as Provider)
      ? getCatalogEntry(provider as Provider, modelId)?.maxOutputTokens
      : undefined;
  const capped = (n: number) => (sheet ? Math.min(n, sheet) : n);
  if (provider === "anthropic") {
    const limit = capped(anthropicMaxOutput(modelId)) - thinkingBudget(providerOptions);
    return fromEnv > 0 ? Math.min(fromEnv, limit) : limit;
  }
  if (fromEnv > 0) return fromEnv;
  // A provider aieo does not know (an OpenAI-compatible one behind a
  // gateway): its limits are unknown, and such hosts refuse max_tokens past
  // the model's own, so the cap of an unlisted Maple or Numes model.
  if (provider && !PROVIDERS.includes(provider as Provider)) return 12_288;
  // Maple's backends refuse prompt + max_tokens past the window, so each
  // model has its own cap (MAPLE_MODELS); an unlisted one the smallest.
  if (provider === "maple") return (modelId && MAPLE_MODELS[modelId]?.maxOutput) || 12_288;
  // Numes refuses the same (prompt + max_tokens past the window), and a
  // max_tokens past the model's own limit. An unlisted model: under a tenth
  // of its catalogue's common 131k window.
  if (provider === "numes") return (modelId && NUMES_MODELS[modelId]?.maxOutput) || 12_288;
  // Token Factory's vLLM backends refuse the same. An unlisted model: under
  // a tenth of its smallest listed window.
  if (provider === "tokenfactory") return (modelId && TOKENFACTORY_MODELS[modelId]?.maxOutput) || 12_288;
  // Tinker Serving: per base model (stripping any `;tinker://...` checkpoint suffix).
  if (provider === "tinker") return (modelId && TINKER_MODELS[tinkerBaseModel(modelId)]?.maxOutput) || 12_288;
  return capped(64_000);
}

/** An Anthropic model's output limit, matched by substring as
 *  @ai-sdk/anthropic matches it, so a dated id counts. */
function anthropicMaxOutput(modelId?: string): number {
  return modelId && /claude-(haiku|sonnet|opus)-4-5/.test(modelId) ? 64_000 : 128_000;
}

/** The `enabled` thinking budget in Anthropic provider options, else 0
 *  (adaptive thinking spends inside max_tokens). */
function thinkingBudget(providerOptions: unknown): number {
  const thinking = (
    providerOptions as { anthropic?: { thinking?: { type?: string; budgetTokens?: number } } } | undefined
  )?.anthropic?.thinking;
  return thinking?.type === "enabled" ? (thinking.budgetTokens ?? 0) : 0;
}

export interface ResolveOptions {
  /** alias | id | "provider/id" | "openrouter/org/id". Omit for the provider's default. */
  model?: string;
  /** Explicit provider; otherwise inferred from `model`. With a `baseUrl`,
   *  any provider the gateway holds as an OpenAI-compatible one, aieo's or
   *  not (`acme` for `acme/llama-4`). */
  provider?: Provider | string;
  apiKey?: string;
  /**
   * Async key source consulted by env-var NAME ("OPENAI_API_KEY", …) before
   * process.env — a host's own secret store. Only called when `apiKey` is
   * absent, and for a provider's own endpoint (BASE_URL_ENV: MAPLE_BASE_URL,
   * NUMES_BASE_URL) when `baseUrl` is.
   */
  getSecret?: (envName: string) => Promise<string | undefined>;
  /** Provider records (records.ts): a call naming one is built from it, with
   *  its own endpoint, key and headers. */
  providers?: ProviderRecord[];
  /** A gateway's root (Bifrost), for every provider, Maple and Numes
   *  included: see GetModelOptions.baseUrl. */
  baseUrl?: string;
  headers?: Record<string, string>;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}

export interface ResolvedModel extends Omit<ModelRef, "provider"> {
  /** An aieo provider; through a gateway, possibly one aieo does not know. */
  provider: Provider | (string & {});
  model: LanguageModel;
  apiKey: string;
  contextLimit: number;
  maxOutputTokens: number;
}

/**
 * Name → everything a caller needs to run: provider, concrete id, canonical
 * name, the API key that was used, the LanguageModel, its context window,
 * and the output-token cap. Key precedence: `apiKey` → `getSecret(envName)`
 * → process.env; none → an error that names the env var. A looked-up key's
 * KEY_HEADER_ENV settings (Anthropic's workspace) are looked up the same way
 * and sent as headers, and so is a BASE_URL_ENV endpoint (Maple's proxy,
 * MAPLE_BASE_URL; Numes, NUMES_BASE_URL) unless the caller passed a gateway
 * (`baseUrl`), which every provider then rides.
 */
export async function resolveModel(opts: ResolveOptions = {}): Promise<ResolvedModel> {
  const named = findProviderRecord(opts.providers, opts.model, opts.provider);
  if (named) {
    const { record, modelId } = named;
    return {
      provider: record.id,
      modelId,
      name: `${record.id}/${modelId}`,
      apiKey: record.apiKey,
      model: recordModel(record, modelId, llmFetch(opts.timeoutMs, opts.abortSignal)),
      // A window the host did not give: a conservative one.
      contextLimit: record.contextLimit ?? 128_000,
      maxOutputTokens: record.maxOutputTokens ?? RECORD_MAX_OUTPUT_TOKENS,
    };
  }
  const baseUrl = normalizeApiKey(opts.baseUrl);
  const ref: ResolvedModelRef =
    baseUrl && opts.provider && !PROVIDERS.includes(opts.provider as Provider)
      ? compatibleRef(opts.model, opts.provider)
      : canonicalModelName(opts.model, opts.provider);
  const envName = API_KEY_ENV[ref.provider as Provider] as string | undefined;
  const lookup = async (name: string) =>
    normalizeApiKey(await opts.getSecret?.(name)) ?? normalizeApiKey(env[name]);
  const callerKey = normalizeApiKey(opts.apiKey);
  const apiKey = callerKey ?? (envName ? await lookup(envName) : undefined);
  if (!apiKey) {
    throw new Error(
      envName
        ? `No API key for provider "${ref.provider}": set ${envName} (or pass apiKey / getSecret)`
        : `No API key for provider "${ref.provider}": pass the gateway's key (apiKey)`,
    );
  }
  // The key's companion settings (KEY_HEADER_ENV) come from where the key
  // did; a caller's own key brings its own. Caller headers win.
  let headers = opts.headers;
  if (!callerKey) {
    const found: Record<string, string | undefined> = {};
    for (const name of Object.keys(KEY_HEADER_ENV[ref.provider as Provider] ?? {})) found[name] = await lookup(name);
    const fromKey = keyHeaders(ref.provider, (name) => found[name]);
    if (fromKey) headers = { ...fromKey, ...opts.headers };
  }
  // A provider with an endpoint of its own (Maple's proxy, Numes' API): its
  // URL where its key would be (getSecret → env), else the default — unless
  // the call goes through a gateway.
  const endpointEnv = baseUrl ? undefined : BASE_URL_ENV[ref.provider as Provider];
  const endpoint = endpointEnv ? ((await lookup(endpointEnv)) ?? DEFAULT_BASE_URLS[ref.provider as Provider]) : undefined;
  // The canonical name carries exactly one provider prefix, which getModel
  // strips — so an OpenRouter id like "openrouter/auto" survives intact.
  const model = getModel(ref.provider, {
    modelName: ref.name,
    apiKey,
    baseUrl,
    endpoint,
    headers,
    abortSignal: opts.abortSignal,
    timeoutMs: opts.timeoutMs,
  });
  return {
    ...ref,
    model,
    apiKey,
    contextLimit: getContextLimit(ref.modelId, ref.provider as Provider),
    maxOutputTokens: maxOutputTokensFor(ref.provider, ref.modelId),
  };
}

export interface ResolvedMediaModel<K extends MediaKind> extends ModelRef {
  model: MediaModels[K];
  apiKey: string;
}

/**
 * Name → a media model of `kind` (an ImageModel for "image"): resolveModel's
 * rules for the name, the key and the gateway, `getMediaModel` for the
 * model. Throws when the provider makes no such media, or makes it (or, for
 * an `edit`, edits it) only directly and `baseUrl` names a gateway.
 */
export async function resolveMediaModel<K extends MediaKind>(
  kind: K,
  opts: ResolveOptions & { edit?: boolean } = {},
): Promise<ResolvedMediaModel<K>> {
  if (!opts.model) throw new Error(`A ${kind} model is required, written as "<provider>/<id>"`);
  const baseUrl = normalizeApiKey(opts.baseUrl);
  const ref = canonicalModelName(opts.model, opts.provider);
  const envName = API_KEY_ENV[ref.provider];
  const lookup = async (name: string) =>
    normalizeApiKey(await opts.getSecret?.(name)) ?? normalizeApiKey(env[name]);
  const callerKey = normalizeApiKey(opts.apiKey);
  const apiKey = callerKey ?? (await lookup(envName));
  if (!apiKey) throw new Error(`No API key for provider "${ref.provider}": set ${envName} (or pass apiKey / getSecret)`);
  let headers = opts.headers;
  if (!callerKey) {
    const found: Record<string, string | undefined> = {};
    for (const name of Object.keys(KEY_HEADER_ENV[ref.provider] ?? {})) found[name] = await lookup(name);
    const fromKey = keyHeaders(ref.provider, (name) => found[name]);
    if (fromKey) headers = { ...fromKey, ...opts.headers };
  }
  const model = getMediaModel(kind, ref.provider, {
    modelName: ref.name,
    apiKey,
    baseUrl,
    headers,
    abortSignal: opts.abortSignal,
    timeoutMs: opts.timeoutMs,
    edit: opts.edit,
  });
  return { ...ref, model, apiKey };
}

type ResolvedModelRef = Omit<ModelRef, "provider"> & { provider: Provider | (string & {}) };

/** Bifrost's rule for a custom provider's name. */
const PROVIDER_NAME = /^[a-z0-9]+([._-][a-z0-9]+)*$/;

/**
 * A provider aieo does not know, named by a caller that routes through a
 * gateway: an OpenAI-compatible provider the gateway holds under that name
 * (`acme`, with `acme/llama-4` or `llama-4`). A model name is required.
 */
function compatibleRef(model: string | undefined, provider: string): ResolvedModelRef {
  if (!PROVIDER_NAME.test(provider)) throw new Error(`Unknown LLM provider: "${provider}"`);
  const modelId = model?.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  if (!modelId) throw new Error(`A model name is required for provider "${provider}"`);
  return { provider, modelId, name: `${provider}/${modelId}` };
}
