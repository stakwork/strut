// Provider RECORDS: providers as data a host hands in, not code. A record
// names an endpoint, an API style (which wire protocol it speaks), a key and
// optional extra headers. Anything with an OpenAI-, Anthropic-, Google- or
// OpenRouter-compatible API is then a provider, with no release. A record
// adds a provider; it never replaces one of aieo's own ("anthropic",
// "openai", ...), whose calls a gateway may bill and cap: such an id is
// refused. Models are the caller's: `<id>/<model>`, the model id as the host
// calls it (an Azure deployment name included).

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { API_KEY_ENV, PROVIDERS, llmFetch, type Provider } from "./provider.js";

export const API_STYLES = ["openai", "anthropic", "google", "openrouter"] as const;
export type ApiStyle = (typeof API_STYLES)[number];

export interface ProviderRecord {
  /** The name's prefix: `<id>/<model>`. Lower case letters, digits, `-`, `_`. */
  id: string;
  /** Which API it speaks. `openai` is Chat Completions. */
  apiStyle: ApiStyle;
  /** The endpoint, version path included, used as given. Absent: the SDK's own. */
  baseUrl?: string;
  apiKey: string;
  /** Extra request headers (Azure's `api-key`, an organization id). */
  headers?: Record<string, string>;
  /** The context window when the host knows it; else a conservative default. */
  contextLimit?: number;
  /** The per-call output cap when the host knows the model's limit; else
   *  RECORD_MAX_OUTPUT_TOKENS (OpenAI-compatible hosts refuse a max_tokens
   *  above the model's own). */
  maxOutputTokens?: number;
}

export const RECORD_MAX_OUTPUT_TOKENS = 12_288;

const ID = /^[a-z0-9][a-z0-9_-]*$/;

/** `STRUT_PROVIDERS`' JSON → records. Throws on a malformed record, naming it. */
export function parseProviderRecords(raw: string | undefined): ProviderRecord[] {
  if (!raw?.trim()) return [];
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("provider records: expected a JSON array");
  const seen = new Set<string>();
  return list.map((item, i) => {
    const r = item as Partial<ProviderRecord> | null;
    const at = `provider record ${r?.id ?? `#${i}`}`;
    if (!r || typeof r.id !== "string" || !ID.test(r.id)) throw new Error(`${at}: id must be lower case letters, digits, - or _`);
    if (PROVIDERS.includes(r.id as Provider)) {
      throw new Error(`${at}: "${r.id}" is a built-in provider; set ${API_KEY_ENV[r.id as Provider]} for it, or give this endpoint another id`);
    }
    if (seen.has(r.id)) throw new Error(`${at}: duplicate id`);
    seen.add(r.id);
    if (!API_STYLES.includes(r.apiStyle as ApiStyle)) throw new Error(`${at}: apiStyle must be one of ${API_STYLES.join(", ")}`);
    if (typeof r.apiKey !== "string" || !r.apiKey.trim()) throw new Error(`${at}: apiKey is required`);
    if (r.baseUrl !== undefined && (typeof r.baseUrl !== "string" || !/^https?:\/\//.test(r.baseUrl))) {
      throw new Error(`${at}: baseUrl must be an http(s) URL`);
    }
    return {
      id: r.id,
      apiStyle: r.apiStyle as ApiStyle,
      apiKey: r.apiKey.trim(),
      ...(r.baseUrl ? { baseUrl: r.baseUrl.replace(/\/$/, "") } : {}),
      ...(r.headers && typeof r.headers === "object" ? { headers: r.headers } : {}),
      ...(typeof r.contextLimit === "number" && r.contextLimit > 0 ? { contextLimit: r.contextLimit } : {}),
      ...(typeof r.maxOutputTokens === "number" && r.maxOutputTokens > 0 ? { maxOutputTokens: r.maxOutputTokens } : {}),
    };
  });
}

/** The record a call names: `provider` when given, else the first segment of
 *  `model`; and the model id that follows it. Undefined when none matches. */
export function findProviderRecord(
  records: readonly ProviderRecord[] | undefined,
  model?: string,
  provider?: string,
): { record: ProviderRecord; modelId: string } | undefined {
  if (!records?.length) return undefined;
  const slash = model ? model.indexOf("/") : -1;
  const head = provider ?? (slash > 0 ? model!.slice(0, slash) : undefined);
  const record = head ? records.find((r) => r.id === head) : undefined;
  if (!record) return undefined;
  const modelId = model && slash > 0 && model.slice(0, slash) === record.id ? model.slice(slash + 1) : (model ?? "");
  if (!modelId) throw new Error(`Provider "${record.id}" needs a model: "${record.id}/<model>"`);
  return { record, modelId };
}

/** The AI SDK model a record gives for `modelId`, its calls bounded as every
 *  model's are (`llmFetch`, unless the caller passes its own). */
export function recordModel(record: ProviderRecord, modelId: string, fetchFn: typeof fetch = llmFetch()): LanguageModel {
  const settings = {
    apiKey: record.apiKey,
    ...(record.baseUrl && { baseURL: record.baseUrl }),
    ...(record.headers && { headers: record.headers }),
    fetch: fetchFn,
  };
  switch (record.apiStyle) {
    case "anthropic":
      return createAnthropic(settings)(modelId);
    case "google":
      return createGoogleGenerativeAI(settings)(modelId);
    case "openrouter":
      return createOpenRouter(settings)(modelId);
    case "openai":
      // Chat Completions: what OpenAI-compatible hosts speak (Responses is OpenAI's own).
      return createOpenAI(settings).chat(modelId);
  }
}
