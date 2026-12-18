// Prompt cache behavior per provider and model — the single source of truth
// shared by the model catalog (`llm/models`), the `agent` step, and
// conversation effort locking. Pure and zero-dependency so strut can import
// it without loading any provider SDK.

export type PromptCacheMode = "timed" | "implicit" | "none";
export type PromptCacheTtl = "5m" | "1h";

export interface PromptCachePolicy {
  /** "timed": guaranteed/configured TTL (Anthropic 5m/1h, OpenAI GPT-5.6+ 30m);
   *  "implicit": automatic best-effort caching with no guaranteed timer (Google Gemini 4, xAI, older OpenAI, OpenRouter, etc.);
   *  "none": no known prompt caching. */
  mode: PromptCacheMode;
  /** Guaranteed minimum lifetime in ms when mode === "timed" (e.g. 30m for OpenAI GPT-5.6+;
   *  for Anthropic, resolved against the workflow's cacheTtl: 5m or 1h). Undefined otherwise. */
  ttlMs?: number;
  /** True when changing request-level reasoning effort invalidates the cached prefix. */
  effortInvalidates: boolean;
}

/** Anthropic ephemeral prompt-cache lifetimes (`cacheTtl`), in ms. */
export const PROMPT_CACHE_TTL_MS: Record<PromptCacheTtl, number> = {
  "5m": 5 * 60_000,
  "1h": 60 * 60_000,
};

/** OpenAI GPT-5.6+ built-in default minimum prompt-cache lifetime (30 minutes). */
export const OPENAI_TIMED_CACHE_TTL_MS = 30 * 60_000;

/** Split a canonical `"<provider>/<modelId>"` string on its first `/`.
 *  Returns undefined when either side is empty. */
export function splitCanonicalModel(canonical: string): { provider: string; modelId: string } | undefined {
  const trimmed = canonical.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

/** True for OpenAI GPT-5.6 and newer (`gpt-5.6-*`, `gpt-5.7*`, `gpt-6*`, ...),
 *  which guarantee a 30-minute minimum default prompt-cache lifetime. */
function isOpenAiTimedCache(modelId: string): boolean {
  const m = /^gpt-(\d+)(?:\.(\d+))?(?:$|-)/i.exec(modelId);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] !== undefined ? Number(m[2]) : 0;
  return major > 5 || (major === 5 && minor >= 6);
}

/**
 * Prompt cache behavior for a resolved `provider` and provider-local `modelId`.
 *
 * - **Anthropic**: explicit ephemeral cache (`5m` default or `1h` when the
 *   workflow requests `cacheTtl: "1h"`).
 * - **OpenAI GPT-5.6+**: built-in guaranteed 30-minute default cache (ignores
 *   Anthropic's `requestedTtl`); pre-5.6 OpenAI models use best-effort implicit
 *   caching with no guaranteed window.
 * - **Google** (including Gemini 4 `argon`/`carbon`/`neon`/`hydrogen`), **xAI**,
 *   **Maple**, **Numes**, **Token Factory**: best-effort automatic prefix
 *   caching with no guaranteed TTL today. (Gemini 4's announced Jan 12, 2027
 *   5-minute floor can be enabled here in one line once live.)
 * - **OpenRouter**: never a guaranteed timer — `openrouter/anthropic/*` caches
 *   nothing (strut sends no `cache_control` there), and every other OpenRouter
 *   model is best-effort implicit.
 * - **Custom / gateway-only providers & ACP**: no known prompt cache (`none`).
 */
export function promptCachePolicy(
  provider: string,
  modelId: string,
  requestedTtl?: PromptCacheTtl,
): PromptCachePolicy {
  const p = provider.trim().toLowerCase();
  const id = modelId.trim();

  switch (p) {
    case "anthropic": {
      const ttlMs = (requestedTtl && PROMPT_CACHE_TTL_MS[requestedTtl]) || PROMPT_CACHE_TTL_MS["5m"];
      return { mode: "timed", ttlMs, effortInvalidates: true };
    }
    case "openai":
      if (isOpenAiTimedCache(id)) {
        return { mode: "timed", ttlMs: OPENAI_TIMED_CACHE_TTL_MS, effortInvalidates: true };
      }
      return { mode: "implicit", effortInvalidates: true };
    case "google":
    case "xai":
    case "maple":
    case "numes":
    case "tokenfactory":
      return { mode: "implicit", effortInvalidates: true };
    case "openrouter":
      // Anthropic via OpenRouter requires explicit cache_control breakpoints,
      // which strut does not send on OpenRouter calls.
      if (id.replace(/^~/, "").toLowerCase().startsWith("anthropic/")) {
        return { mode: "none", effortInvalidates: false };
      }
      return { mode: "implicit", effortInvalidates: true };
    default:
      return { mode: "none", effortInvalidates: false };
  }
}
