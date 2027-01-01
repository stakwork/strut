// ── LLM model resolution: strut's glue over aieo ────────────────────────────
//
// One place turns a model NAME — an alias ("sonnet"), a full id
// ("claude-opus-4-8"), or the canonical "provider/id" form
// ("openrouter/moonshotai/kimi-k2.6") — into a provider, a concrete id, an
// AI SDK LanguageModel and an output-token cap. The chat builder, the `agent`
// step and the `llm` step all come through here, so provider knowledge lives
// in aieo (`resolve.ts`) and nowhere in strut.
//
// Keys come through the secrets boundary: `ctx.services.secrets.get(name)`
// (secret store first, then env) is handed to aieo as `getSecret` and asked
// by the provider's env-var NAME (ANTHROPIC_API_KEY, OPENAI_API_KEY, …). So a
// key pasted under Secrets in the UI works, and one in env keeps working.
//
// aieo is strut's own source (src/aieo/; the npm package `aieo` is built
// from it, aieo/). It stays lazy-imported through `loadAieo()`: its index
// pulls every provider SDK at load.

import type { MediaKind, PromptCachePolicy, Provider, ProviderRecord, TokenPricing } from "./aieo/index.js";
export type { PromptCachePolicy };
import type { SecretsCapability } from "./capabilities.js";
import type { ProvidersDoor } from "./gateway-providers.js";
import { workflowOf, type StepContext } from "./core.js";
import { bootEnv } from "./env.js";
import { applyModelWrappers } from "./extensions.js";
import { modelCall } from "./pulse.js";

/** aieo, loaded on first use: its index imports every provider SDK, so a
 *  process that never calls a model never loads one (the lib step
 *  convention). Every strut call site goes through here. */
export function loadAieo(): Promise<typeof import("./aieo/index.js")> {
  return import("./aieo/index.js");
}

/** Start aieo's model catalog: bifrost's datasheet, the file the LLM gateway
 *  prices every call from, with each model's price, context window and
 *  output cap (aieo `loadModelCatalog`). Kept at
 *  `<dataDir>/models/datasheet.json`, read at once and fetched again every
 *  24 h; a fetch that fails keeps the last good copy, and without any, aieo's
 *  own tables answer. `STRUT_MODEL_CATALOG`: `off` loads nothing, an http(s)
 *  URL is fetched instead of bifrost's. The default server calls this at
 *  boot (server.ts); a host that embeds createStrut calls it itself. Never
 *  throws, and nothing waits on it. */
export async function startModelCatalog(dataDir: string): Promise<void> {
  const setting = bootEnv()["STRUT_MODEL_CATALOG"]?.trim();
  if (setting === "off") return;
  if (setting && !/^https?:\/\//.test(setting)) {
    console.warn(`[models] STRUT_MODEL_CATALOG is neither "off" nor an http(s) URL; the catalog is not loaded`);
    return;
  }
  try {
    const aieo = await loadAieo();
    const { join } = await import("node:path");
    const got = await aieo.loadModelCatalog({ cachePath: join(dataDir, "models", "datasheet.json"), ...(setting ? { url: setting } : {}) });
    console.log(`[models] catalog: ${got.models} models (${got.source})`);
  } catch (err) {
    console.warn(`[models] catalog not loaded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── The auth seam (plans/mothership-cost-control.md §1) ────────────────────
//
// Core knows one hook: `llmAuth(ctx)` → where to send the call and what to
// send with it. A host that routes spend through a gateway (src/mothership.ts)
// returns the gateway root, a per-user key and the headers that attribute the
// call; `undefined` means "call the provider directly, as always". Core never
// knows what a macaroon is.

/** What a call site tells the hook about the call it is about to make. */
export interface LlmAuthContext {
  kind: "step" | "chat";
  /** aieo's provider, or one only a gateway has (`modelProvider`). */
  provider: string;
  runId?: string;
  chatId?: string;
  turn?: number;
  /** The top-level workflow of the run (a subflow's steps name their root). */
  workflow?: string;
  /** The step's event path, e.g. `digest/loop#3/summarize`. */
  stepPath?: string;
  actor?: string;
  principal?: string;
  /** The run's own cost cap in dollars, below its workflow's: a public
   *  run's (plans/paid-runs.md §7). The Mothership's run link carries the
   *  smaller of it and the workflow's (`resolveRunCap`). */
  maxCostUsd?: number;
  /** The job whose budget the run spends (`ctx.budgetJob`: its own job,
   *  or the one that started it for its work): a host that keeps job
   *  budgets (src/mothership.ts) caps the call at what that job has left. */
  budgetJob?: string;
}

export interface LlmAuthResult {
  apiKey?: string;
  /** The gateway ROOT; aieo appends the per-provider path. */
  baseUrl?: string;
  headers?: Record<string, string>;
  /** Turn a provider/gateway error into a clearer message (a 402 that names
   *  a delegation, say). Return `undefined` to keep the original error. */
  explainError?: (err: unknown) => string | undefined;
  /** The call may go to the provider directly when the gateway has no route
   *  to it (`gatewayLacksProvider`: a Maple, Numes or Token Factory nobody set
   *  up on that gateway). A host that requires every call to go through the
   *  gateway leaves it off. */
  direct?: boolean;
}

/** The gateway refused a request because it holds no provider by the name
 *  the model carries (`numes/…` on a Bifrost with no `numes` provider). */
export function gatewayLacksProvider(err: unknown): boolean {
  const e = err as { message?: unknown; responseBody?: unknown } | null;
  return /could not auto resolve a provider/i.test([e?.message, e?.responseBody].filter((s) => typeof s === "string").join(" "));
}

/** The gateway ended a stream because the model sent nothing for its idle
 *  window: Bifrost's `stream idle timeout` (`stream_idle_timeout_in_seconds`
 *  on the provider, 120 s by default), anywhere on the error's chain. */
export function gatewayIdleTimeout(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e: any = err; e && typeof e === "object" && !seen.has(e); e = e.cause ?? e.lastError) {
    seen.add(e);
    const said = [e.message, e.responseBody].filter((s) => typeof s === "string").join(" ");
    if (/stream idle timeout/i.test(said)) return true;
  }
  return false;
}

/** What a call the gateway ended for silence fails with (the gateway's own
 *  error stays as its `cause`). */
export const GATEWAY_IDLE_TIMEOUT =
  "the gateway closed the stream: the model sent no output within its idle window " +
  "(often one very large tool call, such as a whole file written at once); not retried";

export type LlmAuth = (ctx: LlmAuthContext) => Promise<LlmAuthResult | undefined>;

// ── Grants: model calls for a machine outside strut ────────────────────────
//
// `ctx.services.llm` (stakwork/pods PLAN.md §3.2): a step gives a machine
// strut does not run (a pod) model calls of its own, through the same gateway
// and billed to the run's principal. A host with a gateway builds it
// (src/mothership.ts); core only binds it to the run's principal
// (runner.ts `bindPrincipal`). No `llm` on the bag, or a `grant` that answers
// null, is a strut with no gateway for this person: the machine gets no
// variables.

/** A grant: model calls for a machine outside strut. */
export interface LlmGrant {
  /** What a step keeps (a job's hold) and `revoke` takes. Never the key. */
  id: string;
  /** The standard variables an SDK reads: `OPENAI_BASE_URL`,
   *  `OPENAI_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`,
   *  `GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_KEY`. */
  env: Record<string, string>;
  /** When the grant ends: `hours` from now, or sooner when the person's
   *  authorization ends sooner. */
  expiresAt: string;
}

export interface LlmGrants {
  /** A grant named `name` (what the gateway bills it as) for `hours`. Null
   *  when nobody can be billed through the gateway here (no principal, or
   *  none of theirs on file), unless every call must be (then an error). */
  grant(req: { name: string; hours: number }): Promise<LlmGrant | null>;
  /** Ends a grant now. One already gone is not an error. */
  revoke(id: string): Promise<void>;
  /** The same, billed to `principal` — and, with `budgetJob`, held to that
   *  job's budget: the runner's call. */
  forPrincipal?(principal: string, budgetJob?: string): LlmGrants;
  /** Adds a model provider to the host's gateway, with the key's value the
   *  step read, as the apply of an `llm/add-provider` proposal an admin
   *  accepted (src/gateway-providers.ts). Absent where the host has no such
   *  door (`STRUT_MOTHERSHIP_PROVIDERS_URL`). */
  addProvider?: ProvidersDoor["addProvider"];
}

export interface ResolveModelOptions {
  /** alias | id | "provider/id" | "openrouter/org/id". Omit for the provider's default. */
  model?: string;
  /** Explicit provider; otherwise inferred from `model`. */
  provider?: string;
  /** The secrets boundary (`ctx.services.secrets`). Optional — without it
   *  aieo reads `process.env` directly. */
  secrets?: SecretsCapability;
  /** The auth hook (`ctx.services.llmAuth`), consulted when `auth` is also
   *  given. Its result takes precedence over the secrets boundary. */
  llmAuth?: LlmAuth;
  /** What the hook is told; the provider is filled in here. */
  auth?: Omit<LlmAuthContext, "provider">;
  ctx?: StepContext<unknown>; session?: string;
  /** For a run that records its model calls (`ctx.calls`, src/model-calls.ts):
   *  the function tool each tool the PROVIDER defines is recorded as, by name
   *  (the agent's text editor on Anthropic: what every other provider is
   *  offered in its place). */
  recordAs?: Record<string, { description?: unknown; inputSchema?: unknown }>;
}

export interface ResolvedModel {
  /** aieo's provider, or one only a gateway has (`modelProvider`). */
  provider: string;
  /** Concrete id as the provider knows it (alias resolved, prefix stripped). */
  modelId: string;
  /** Canonical "<provider>/<modelId>" — what `ChatMeta.model` records. */
  name: string;
  /** The key the model was built with — for `createWebTools` (the
   *  anthropic native tools need it). Never log or persist it. */
  apiKey: string;
  /** The AI SDK LanguageModel. Typed loosely so `ai`/aieo stay lazy. */
  model: any;
  contextLimit: number;
  /** Per-generation output cap: aieo's per-provider value (anthropic 128k,
   *  else 64k — without it the SDK's 4096 default truncates big tool calls
   *  mid-JSON), with strut's `STRUT_MAX_OUTPUT_TOKENS` override on top. An
   *  infra constant, never step/workflow config. */
  maxOutputTokens: number;
  /** True when an `llmAuth` grant sent this call through a gateway (it
   *  returned a `baseUrl`). `createWebTools` reads it: a routed call never
   *  uses Anthropic's server-executed web tools (see `routed` there). */
  routed: boolean;
}

/** Name → everything a caller needs to run. Throws on an unknown provider,
 *  the no-prefix OpenRouter trap ("moonshotai/kimi-k2.6" — write
 *  "openrouter/moonshotai/kimi-k2.6"), or a missing key (the error names
 *  the env var / secret to set). */
export async function resolveModel(opts: ResolveModelOptions = {}): Promise<ResolvedModel> {
  const aieo = await loadAieo();
  const secrets = opts.secrets;
  // The hook needs the provider before the model is built (the gateway path
  // is per provider), and aieo only resolves it inside resolveModel — so ask
  // the keyless placement first. Same errors as the resolve below.
  let records = await providerRecords(secrets);
  const named = aieo.findProviderRecord(records, opts.model, opts.provider);
  const placed = await modelProvider(opts.model, opts.provider, secrets, records);
  // A record that asks for it names the run on each call: this call's copy
  // of the record carries the headers (`runHeaders`).
  const naming = named && (named.record as StrutRecord).nameRun ? runHeaders(opts.ctx) : {};
  if (Object.keys(naming).length) records = records.map((r) => (r === named!.record ? { ...r, headers: { ...r.headers, ...naming } } : r));
  // Every provider is the hook's to route, Maple's, Numes' and Token
  // Factory's included: with a grant the call goes through the gateway,
  // billed and capped per person; without one they go to their own
  // endpoint, as on a host with no gateway (Peel), unless the hook refuses
  // (STRUT_MOTHERSHIP_REQUIRED).
  let grant: LlmAuthResult | undefined;
  // A provider the person configured (a record) is called with their own key, never a grant.
  if (!named && opts.llmAuth && opts.auth) grant = await opts.llmAuth({ ...opts.auth, provider: placed.provider });
  if (placed.gatewayOnly && !grant?.baseUrl) {
    throw new Error(
      `Model "${opts.model}" is on "${placed.provider}", a provider only this deployment's gateway has, and this call goes to no gateway`,
    );
  }
  // aieo looks up a key's companion settings where it looked up the key —
  // an organization-wide Anthropic key's ANTHROPIC_WORKSPACE_ID, sent as
  // `anthropic-workspace-id` (its KEY_HEADER_ENV) — and adds none to a
  // grant's own key.
  const r = await aieo.resolveModel({
    model: opts.model,
    provider: placed.gatewayOnly ? placed.provider : opts.provider,
    providers: records,
    getSecret: secrets ? (name) => secrets.get(name) : undefined,
    ...(grant?.apiKey ? { apiKey: grant.apiKey } : {}),
    ...(grant?.baseUrl ? { baseUrl: grant.baseUrl } : {}),
    ...(grant?.headers ? { headers: grant.headers } : {}),
  });
  let model: any = r.model;
  if (grant?.baseUrl && grant.direct && !placed.gatewayOnly) {
    model = await directWhenGatewayLacks(model, placed.provider, () =>
      aieo.resolveModel({
        model: opts.model,
        provider: opts.provider,
        getSecret: secrets ? (name) => secrets.get(name) : undefined,
      }).then((d) => d.model),
    );
  }
  // Every chat-completions model aieo builds: xai and google through a
  // gateway, maple, numes, tokenfactory and tinker always, and a provider
  // only a gateway has.
  if (model?.provider === "openai.chat" || model?.provider === "tinker.chat") model = await imagesBesideToolResults(model);
  if (grant?.explainError) model = await explaining(model, grant.explainError);
  if (grant?.baseUrl) model = await idleTimeoutOnce(model);
  model = await applyModelWrappers(model, { provider: r.provider, modelId: r.modelId, baseUrl: grant?.baseUrl, routed: !!grant?.baseUrl, ctx: opts.ctx, session: opts.session });
  model = await counted(model);
  // A trial that asked keeps every call (src/model-calls.ts): outermost, so
  // it sees the prompt every provider is handed, before any provider's own
  // rewrite (`imagesBesideToolResults`). It changes no request.
  if (opts.ctx?.calls) {
    const { recording } = await import("./model-calls.js");
    model = await recording(model, { calls: opts.ctx.calls, run: opts.ctx.runId, step: opts.ctx.path, model: r.name, ...(opts.recordAs ? { recordAs: opts.recordAs } : {}) });
  }
  return {
    provider: r.provider,
    modelId: r.modelId,
    name: r.name,
    apiKey: r.apiKey,
    model,
    contextLimit: r.contextLimit,
    maxOutputTokens: strutOutputCap() ?? r.maxOutputTokens,
    routed: !!grant?.baseUrl,
  };
}

// ── media models (images today, video next) ────────────────────────────────

export interface ResolvedMediaModel {
  provider: string;
  modelId: string;
  /** Canonical "<provider>/<modelId>". */
  name: string;
  /** The AI SDK model of the kind asked for (an ImageModel for "image").
   *  Typed loosely so `ai` and aieo stay lazy. */
  model: any;
  /** True when an `llmAuth` grant sent the call through a gateway. */
  routed: boolean;
}

/**
 * Name → a media model of `kind`, as `resolveModel` resolves a language
 * model: the same names (`provider/id`), keys and `llmAuth` grant. A grant
 * sends the call through its gateway when the gateway can route that kind
 * for the provider — for an `edit` (source images), edit it — (aieo's
 * `mediaProviders`); when it cannot, the call goes
 * to the provider directly only if the grant allows that (`direct`), else it
 * is refused before anything is sent. Throws for a provider that makes no such
 * media (anthropic, maple, …).
 */
export async function resolveMediaModel(kind: MediaKind, opts: ResolveModelOptions & { edit?: boolean }): Promise<ResolvedMediaModel> {
  const aieo = await loadAieo();
  const secrets = opts.secrets;
  const ref = aieo.canonicalModelName(opts.model, opts.provider);
  let grant: LlmAuthResult | undefined;
  if (opts.llmAuth && opts.auth) grant = await opts.llmAuth({ ...opts.auth, provider: ref.provider });
  const viaGateway = !!grant?.baseUrl && (aieo.mediaProviders(kind, opts.edit).routed.includes(ref.provider) || !grant.direct);
  const r = await aieo.resolveMediaModel(kind, {
    model: opts.model,
    provider: opts.provider,
    edit: opts.edit,
    getSecret: secrets ? (name) => secrets.get(name) : undefined,
    ...(viaGateway && grant?.apiKey ? { apiKey: grant.apiKey } : {}),
    ...(viaGateway ? { baseUrl: grant!.baseUrl, headers: grant!.headers } : {}),
  });
  let model: any = r.model;
  if (viaGateway && grant?.explainError) model = await (kind === "decision" ? explainingDecision : explainingImage)(model, grant.explainError);
  return { provider: r.provider, modelId: r.modelId, name: r.name, model, routed: viaGateway };
}

/** `explaining`, for an image model. */
async function explainingImage(model: any, explain: (err: unknown) => string | undefined): Promise<any> {
  const { wrapImageModel } = await import("ai");
  return wrapImageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        try {
          return await doGenerate();
        } catch (err) {
          const message = explain(err);
          throw message ? new Error(message, { cause: err }) : err;
        }
      },
    },
  });
}

/** `explaining`, for a decision model. The SDK has no wrapper for one: the
 *  model itself, its call replaced. */
function explainingDecision(model: any, explain: (err: unknown) => string | undefined): any {
  return Object.assign(Object.create(model), {
    doDecide: async (options: unknown) => {
      try {
        return await model.doDecide(options);
      } catch (err) {
        const message = explain(err);
        throw message ? new Error(message, { cause: err }) : err;
      }
    },
  });
}

// ── decision models (for `experimental_decide`) ─────────────────────────────

/** Where TypeSafe's key lives (secret store or env). */
export const TYPESAFE_KEY_NAME = "TYPESAFE_AI_API_KEY";

/** The decision model a call that names none runs on, where Google can
 *  answer (`googleReachable`): Gemini Decision. */
export const DEFAULT_DECISION_MODEL = "google/gemini-decision-2";

export interface ResolvedEvaluationModel {
  /** Canonical "<provider>/<modelId>" — "typesafe/jev-latest", "google/gemini-decision-2", "anthropic/claude-haiku-…". */
  name: string;
  /** What prices the call: `computeSessionCost(provider, usage, modelId)`. */
  provider: string;
  modelId: string;
  /** The AI SDK decision model. Typed loosely so `ai` stays lazy. */
  model: any;
  /** The media types of the files it is shown as files ("image/*": every
   *  image), for `decisionParts`. */
  media: readonly string[];
}

/** The images a chat model and the SDK's language-model adapter take. */
const LANGUAGE_MODEL_MEDIA = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/** "jev", "jev-latest", "typesafe/<id>" → the TypeSafe model id; else undefined. */
function typesafeModelId(model: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  if (m.startsWith("typesafe/")) return m.slice("typesafe/".length) || "jev-latest";
  if (m === "jev") return "jev-latest";
  return /^jev-/.test(m) ? m : undefined;
}

/**
 * Name → a decision model for `experimental_decide` (src/evaluate.ts).
 *
 * - "jev" / "jev-<ver>" / "typesafe/<id>": TypeSafe's jev, keyed by
 *   `TYPESAFE_AI_API_KEY` (secret store, then env) — throws naming it when
 *   missing.
 * - a decision model ("google/gemini-decision-2", aieo's `isDecisionModel`):
 *   its provider's Decisions API, with the keys and `llmAuth` grant an image
 *   model gets (`resolveMediaModel`): through the Mothership it is made as
 *   the run's person, like any call.
 * - no model and no provider: the decision model in reach
 *   (`defaultDecisionModel`); else `fallback` (the caller's default language
 *   model, e.g. STRUT_LLM_*) as below.
 * - anything else: `resolveModel` (same names, aliases and key errors as
 *   the llm step) wrapped in the SDK's `DecisionLanguageModel`, which
 *   answers the questions with one structured-output call.
 */
export async function resolveEvaluationModel(
  opts: ResolveModelOptions & { fallback?: { model?: string; provider?: string } } = {},
): Promise<ResolvedEvaluationModel> {
  const named = !!(opts.model || opts.provider);
  if (!named) {
    const inReach = await defaultDecisionModel(opts);
    if (inReach) return inReach;
  }
  const jevId = opts.provider ? undefined : typesafeModelId(opts.model);
  if (jevId) {
    const apiKey = await typesafeKey(opts);
    if (!apiKey) throw new Error(`model "${opts.model}" needs ${TYPESAFE_KEY_NAME} (set it under Secrets or in env)`);
    return typesafeModel(jevId, apiKey);
  }
  if (named && (await isDecisionModelName(opts.model, opts.provider))) return decisionModel(opts);
  const r = await resolveModel({
    model: named ? opts.model : opts.fallback?.model,
    provider: named ? opts.provider : opts.fallback?.provider,
    secrets: opts.secrets,
    llmAuth: opts.llmAuth,
    auth: opts.auth,
    ctx: opts.ctx,
  });
  const { Experimental_DecisionLanguageModel } = await import("@ai-sdk/provider-utils/experimental-decision");
  return {
    name: r.name,
    provider: r.provider,
    modelId: r.modelId,
    model: new Experimental_DecisionLanguageModel({ model: r.model, provider: `${r.provider}.decision` }),
    media: LANGUAGE_MODEL_MEDIA,
  };
}

/**
 * The decision model used when none is named: `DEFAULT_DECISION_MODEL`
 * (Gemini Decision) where Google can answer (`googleReachable`), else jev
 * when its key is configured. Undefined where neither is in reach: a caller
 * that would not have a language model stand in (a generative call per
 * decision) goes without.
 */
export async function defaultDecisionModel(opts: ResolveModelOptions = {}): Promise<ResolvedEvaluationModel | undefined> {
  if (await googleReachable(opts)) return decisionModel({ ...opts, model: DEFAULT_DECISION_MODEL });
  const apiKey = await typesafeKey(opts);
  return apiKey ? typesafeModel("jev-latest", apiKey) : undefined;
}

const typesafeKey = async (opts: ResolveModelOptions): Promise<string | undefined> =>
  (await opts.secrets?.get(TYPESAFE_KEY_NAME))?.trim() || bootEnv()[TYPESAFE_KEY_NAME]?.trim() || undefined;

async function typesafeModel(jevId: string, apiKey: string): Promise<ResolvedEvaluationModel> {
  const { createTypeSafeAi } = await import("@ai-sdk/typesafe-ai");
  // jev reads png and jpeg images (`@ai-sdk/typesafe-ai`).
  return { name: `typesafe/${jevId}`, provider: "typesafe", modelId: jevId, model: createTypeSafeAi({ apiKey }).decisionModel(jevId), media: ["image/png", "image/jpeg"] };
}

/** A decision model aieo knows, through `resolveMediaModel`. */
async function decisionModel(opts: ResolveModelOptions): Promise<ResolvedEvaluationModel> {
  const d = await resolveMediaModel("decision", opts);
  const media = (await loadAieo()).decisionMedia(d.provider, d.routed);
  return { name: d.name, provider: d.provider, modelId: d.modelId, model: d.model, media };
}

/**
 * Whether a call can reach Google here: through the deployment's gateway
 * (an `llmAuth` hook and the call's context), or with a Google key in the
 * secret store or env. Never when the host's model list (`STRUT_MODELS`)
 * names no Google model: stadeum lists only the providers its gateway
 * holds a key for.
 */
async function googleReachable(opts: ResolveModelOptions): Promise<boolean> {
  const listed = await hostModels(opts.secrets);
  if (listed && !listed.some((n) => n.startsWith("google/"))) return false;
  if (opts.llmAuth && opts.auth) return true;
  const name = (await loadAieo()).API_KEY_ENV.google;
  return !!((await opts.secrets?.get(name))?.trim() || bootEnv()[name]?.trim());
}

/** Whether a name is a decision model aieo knows. One aieo cannot place (a
 *  provider only the deployment's gateway has) is not: `resolveModel` places
 *  it, as any language model. */
async function isDecisionModelName(model: string | undefined, provider: string | undefined): Promise<boolean> {
  const aieo = await loadAieo();
  try {
    const ref = aieo.canonicalModelName(model, provider);
    return aieo.isDecisionModel(ref.provider, ref.modelId);
  } catch {
    return false;
  }
}

/** The `llmAuth` + `auth` pair for a STEP's `resolveModel` call, from its
 *  context: the hook off the services bag, the run, the run's workflow
 *  (`workflowOf`) and the step path. `{}` without a hook. */
export function stepAuth(ctx: StepContext<unknown> | undefined, session?: string): Pick<ResolveModelOptions, "llmAuth" | "auth" | "ctx" | "session"> {
  const llmAuth = (ctx?.services as { llmAuth?: LlmAuth } | undefined)?.llmAuth;
  if (!llmAuth || !ctx) return { ctx, session };
  return {
    ctx, session,
    llmAuth,
    auth: {
      kind: "step",
      runId: ctx.runId,
      workflow: workflowOf(ctx),
      stepPath: ctx.path,
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(ctx.maxCostUsd !== undefined ? { maxCostUsd: ctx.maxCostUsd } : {}),
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    },
  };
}

const warnedDirect = new Set<string>();

/** Wrap a routed model so a request the gateway refuses for want of the
 *  provider (`gatewayLacksProvider`) is sent again, as it is, straight to the
 *  provider with the deployment's key. The direct model is built on first
 *  need; if it cannot be (no key here), the gateway's error stands. */
async function directWhenGatewayLacks(model: any, provider: string, direct: () => Promise<any>): Promise<any> {
  const { wrapLanguageModel } = await import("ai");
  let built: Promise<any> | undefined;
  const fallback = async (err: unknown): Promise<any> => {
    if (!gatewayLacksProvider(err)) throw err;
    built ??= direct();
    let d: any;
    try {
      d = await built;
    } catch {
      built = undefined;
      throw err;
    }
    if (!warnedDirect.has(provider)) {
      warnedDirect.add(provider);
      console.warn(`[llm] the gateway has no "${provider}" provider; calling ${provider} directly, unbilled by the gateway`);
    }
    return d;
  };
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate, params }) => {
        try {
          return await doGenerate();
        } catch (err) {
          return (await fallback(err)).doGenerate(params);
        }
      },
      wrapStream: async ({ doStream, params }) => {
        try {
          return await doStream();
        } catch (err) {
          return (await fallback(err)).doStream(params);
        }
      },
    },
  });
}

/** Wrap a model so a request failure the auth layer can explain is rethrown
 *  with that explanation (the original stays as `cause`). Mid-stream errors
 *  are untouched — a rejected request fails before any stream opens. */
async function explaining(model: any, explain: (err: unknown) => string | undefined): Promise<any> {
  const { wrapLanguageModel } = await import("ai");
  const rethrow = (err: unknown): never => {
    const message = explain(err);
    throw message ? new Error(message, { cause: err }) : err;
  };
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate }) => {
        try {
          return await doGenerate();
        } catch (err) {
          return rethrow(err);
        }
      },
      wrapStream: async ({ doStream }) => {
        try {
          return await doStream();
        } catch (err) {
          return rethrow(err);
        }
      },
    },
  });
}

/** Every call of `model` counted in the pulse (src/pulse.ts): in flight
 *  from its start until its answer ends — a stream's last part, its error
 *  or its reader's cancel. */
async function counted(model: any): Promise<any> {
  const { wrapLanguageModel } = await import("ai");
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate }) => {
        const end = modelCall();
        try {
          return await doGenerate();
        } finally {
          end();
        }
      },
      wrapStream: async ({ doStream }) => {
        const end = modelCall();
        let r: Awaited<ReturnType<typeof doStream>>;
        try {
          r = await doStream();
        } catch (err) {
          end();
          throw err;
        }
        return { ...r, stream: endsWith(r.stream, end) };
      },
    },
  });
}

/** `stream` as it is, calling `end` once when it ends, fails or is cancelled. */
export function endsWith<T>(stream: ReadableStream<T>, end: () => void): ReadableStream<T> {
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          ctrl.close();
        } else ctrl.enqueue(value);
      } catch (err) {
        end();
        ctrl.error(err);
      }
    },
    cancel(reason) {
      end();
      return reader.cancel(reason);
    },
  });
}

/** Wrap a routed model so a call the gateway ended for silence
 *  (`gatewayIdleTimeout`) fails at once, as `GATEWAY_IDLE_TIMEOUT`, instead of
 *  being sent twice more. The gateway's error reaches the SDK as a retryable
 *  500, and a retry is the same request, which goes as quiet the same way:
 *  Gemini sends a tool call's arguments only once they are whole, so a big
 *  file written in one call is minutes of silence (on peel 2026-12-07, three
 *  tries of ~2.5 min each, every one cut at the gateway's 120 s). A plain
 *  Error is never retried; the original stays as `cause`. */
async function idleTimeoutOnce(model: any): Promise<any> {
  const { wrapLanguageModel } = await import("ai");
  const rethrow = (err: unknown): never => {
    throw gatewayIdleTimeout(err) ? new Error(GATEWAY_IDLE_TIMEOUT, { cause: err }) : err;
  };
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate }) => {
        try {
          return await doGenerate();
        } catch (err) {
          return rethrow(err);
        }
      },
      wrapStream: async ({ doStream }) => {
        try {
          return await doStream();
        } catch (err) {
          return rethrow(err);
        }
      },
    },
  });
}

/**
 * Images a TOOL returned (`withMedia`), moved to where a chat-completions
 * API can see them. The AI SDK's `openai.chat` converter — what aieo builds
 * for xai and google routed through a gateway, and for maple, numes and tokenfactory — and
 * the OpenAI-compatible one aieo builds for tinker send a tool result
 * as one string, so an image in it reached the model as base64 TEXT (a
 * screenshot is ~300k characters). Each one now goes to a user message right
 * after the tool results, which that API reads as an image, and the result
 * says so. Every other converter takes them in the result as they are. A
 * pure function of the prompt, so a thread's prompt cache holds.
 */
export function moveToolResultImages(prompt: any[]): any[] {
  const out: any[] = [];
  let moved: any[] = [];
  const flush = () => {
    if (moved.length) out.push({ role: "user", content: moved });
    moved = [];
  };
  for (const message of prompt) {
    // After the last of a run of tool messages: every result of the
    // assistant's calls must come before anything else.
    if (message.role !== "tool") {
      flush();
      out.push(message);
      continue;
    }
    const content = message.content.map((part: any) => {
      const value: any[] | undefined = part.type === "tool-result" && part.output?.type === "content" ? part.output.value : undefined;
      const images = value?.filter((v) => v.type === "file" && String(v.mediaType).startsWith("image/")) ?? [];
      if (!value || !images.length) return part;
      const n = images.length === 1 ? "1 image" : `${images.length} images`;
      const rest = [...value.filter((v) => !images.includes(v)), { type: "text", text: `[${n} in the next message]` }];
      moved.push({ type: "text", text: `[${n} from ${part.toolName} (${part.toolCallId})]` }, ...images);
      // Text alone is sent as text; a content list would be sent as its JSON.
      const output = rest.every((v) => v.type === "text")
        ? { type: "text", value: rest.map((v) => v.text).join("\n") }
        : { type: "content", value: rest };
      return { ...part, output };
    });
    out.push({ ...message, content });
  }
  flush();
  return out;
}

async function imagesBesideToolResults(model: any): Promise<any> {
  const { wrapLanguageModel } = await import("ai");
  return wrapLanguageModel({
    model,
    middleware: {
      transformParams: async ({ params }) => ({ ...params, prompt: moveToolResultImages(params.prompt) }),
    },
  });
}

export interface WebTools {
  /** `web_search` and/or `web_fetch`, ready to spread into a tool set. A
   *  tool is absent when its backend has no key: search off anthropic
   *  needs `EXA_API_KEY` (secret store or env); fetch always builds. */
  tools: Record<string, any>;
  /** Feed each step's content (AI SDK `onStepFinish`) so native results
   *  are recorded on the handles. Optional bookkeeping. */
  capture(stepContent: unknown): void;
}

/**
 * Web tools for a resolved provider — the same `web_search` + `web_fetch`
 * on every provider, via aieo: Anthropic's native server-executed tools,
 * an Exa-backed search and a guarded HTTP fetch (public addresses only,
 * every redirect re-checked) everywhere else. One tool name and result
 * shape regardless of which model is driving.
 */
export async function createWebTools(opts: {
  /** The resolved provider. One only a gateway has is always `routed`, so
   *  it gets the shims, as every provider but a direct anthropic does. */
  provider: string;
  /** The resolved LLM key (`ResolvedModel.apiKey`). */
  apiKey?: string;
  /** The secrets boundary — the Exa key (`EXA_API_KEY`) is read through it. */
  secrets?: SecretsCapability;
  /** Max `web_search` calls per run (aieo default 3). */
  searchMaxUses?: number;
  /** Max `web_fetch` calls per run (aieo default 5). */
  fetchMaxUses?: number;
  abortSignal?: AbortSignal;
  /** The call goes through a gateway (`ResolvedModel.routed`): aieo's
   *  client-side shims on every provider — Exa search (`EXA_API_KEY`, else
   *  no `web_search`) and the guarded HTTP fetch — never Anthropic's
   *  server-executed pair. Those ride the request and the stream as
   *  `server_tool_use` blocks the gateway must re-render faithfully, and
   *  ours (Bifrost) does not: the v2.2.2 build drops `server_tool_use.input`
   *  from a web_search already in the history, so the model's NEXT request
   *  is a 400 (`…server_tool_use.input: Field required`) and the chat turn
   *  dies; the v1.6.2 build emitted headless `content_block_start` frames
   *  for web_fetch. A shim is an ordinary tool call, forwarded untouched.
   *  Probe a gateway's native handling with scripts/gateway-stream.mts
   *  (`websearch-tool`, `webfetch`); lift this once it passes. */
  routed?: boolean;
}): Promise<WebTools> {
  const aieo = await loadAieo();
  const provider = opts.provider as Provider;
  // The Exa key only matters where the search shim runs (routed, or
  // everything but anthropic, whose tool is native) — don't touch the secret
  // store otherwise.
  const searchApiKey =
    opts.routed || aieo.resolveSearchBackend(provider) === "exa"
      ? await opts.secrets?.get("EXA_API_KEY")
      : undefined;
  const ws = aieo.createWebSearch({
    provider,
    apiKey: opts.apiKey,
    searchApiKey,
    ...(opts.routed ? { backend: "exa" as const } : {}),
    maxUses: opts.searchMaxUses,
    abortSignal: opts.abortSignal,
  });
  const wf = aieo.createWebFetch({
    provider,
    apiKey: opts.apiKey,
    ...(opts.routed ? { backend: "http" as const } : {}),
    maxUses: opts.fetchMaxUses,
    abortSignal: opts.abortSignal,
  });
  return {
    tools: {
      ...(ws.tool ? { [aieo.WEB_SEARCH_TOOL_NAME]: ws.tool } : {}),
      ...(wf.tool ? { [aieo.WEB_FETCH_TOOL_NAME]: wf.tool } : {}),
    },
    capture: (c) => {
      ws.capture(c);
      wf.capture(c);
    },
  };
}

/** `STRUT_MAX_OUTPUT_TOKENS`, when set to a positive number. */
function strutOutputCap(): number | undefined {
  const n = Number(bootEnv()["STRUT_MAX_OUTPUT_TOKENS"]);
  return n > 0 ? n : undefined;
}

/** Keyless: the canonical "<provider>/<modelId>" a name resolves to. Same
 *  errors as `resolveModel` minus the key check. */
export async function canonicalModelName(model?: string, provider?: string): Promise<string> {
  const aieo = await loadAieo();
  return aieo.canonicalModelName(model, provider).name;
}

/** `STRUT_PROVIDERS`: the providers the host added, a JSON array of records
 *  (aieo/records.ts): endpoint, API style, key, headers. Read per call
 *  through the secrets boundary, so a host changes them at run time. One
 *  that does not parse is ignored with a warning (once per value), as
 *  `STRUT_MODELS` is: every other provider keeps working. */
async function providerRecords(secrets?: SecretsCapability): Promise<StrutRecord[]> {
  const raw = await deploymentSetting("STRUT_PROVIDERS", secrets);
  if (raw === undefined) return [];
  try {
    const records = (await loadAieo()).parseProviderRecords(raw);
    const naming = namingRun(raw);
    return naming.size ? records.map((r) => (naming.has(r.id) ? { ...r, nameRun: true as const } : r)) : records;
  } catch (err) {
    if (raw !== warnedProviders) console.warn(`[llm] STRUT_PROVIDERS ignored: ${(err as Error).message}`);
    warnedProviders = raw;
    return [];
  }
}
let warnedProviders: string | undefined;

/** A record strut reads: aieo's, and whether its calls name their run. */
type StrutRecord = ProviderRecord & { nameRun?: true };

/** The ids of the records with `nameRun: true` (specs/EVAL_SPEC.md §9): a
 *  field strut keeps beside aieo's, which aieo's parse drops. Each call on
 *  such a provider carries the run that makes it and the step's path
 *  (`runHeaders`), so the endpoint (a trainer's proxy) can join the call to
 *  what judged its run. Off unless the record asks. */
function namingRun(raw: string): Set<string> {
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) return new Set();
  return new Set(list.filter((r) => r && (r as { nameRun?: unknown }).nameRun === true && typeof (r as { id?: unknown }).id === "string").map((r) => (r as { id: string }).id));
}

/** What a call on a `nameRun` record sends: the run and the step making it. */
export function runHeaders(ctx: Pick<StepContext<unknown>, "runId" | "path"> | undefined): Record<string, string> {
  if (!ctx?.runId) return {};
  return { "x-strut-run": ctx.runId, ...(ctx.path ? { "x-strut-step": ctx.path } : {}) };
}

/**
 * Keyless: the provider a model name runs on. A provider record's
 * (`STRUT_PROVIDERS`, or `records` when the caller read them), aieo's rule,
 * or — for a name the host lists in `STRUT_MODELS` that aieo cannot place
 * (`acme/llama-4`) — its first segment, `gatewayOnly`: an OpenAI-compatible
 * provider the host's gateway holds (stadeum's "Other"), which a call
 * reaches only through a grant. Any other name aieo cannot place throws
 * aieo's error, so the no-prefix trap ("moonshotai/kimi-k2.6") still says
 * how to write it.
 */
export async function modelProvider(
  model: string | undefined,
  provider: string | undefined,
  secrets?: SecretsCapability,
  records?: ProviderRecord[],
): Promise<{ provider: string; gatewayOnly: boolean }> {
  const aieo = await loadAieo();
  const record = aieo.findProviderRecord(records ?? (await providerRecords(secrets)), model, provider);
  if (record) return { provider: record.record.id, gatewayOnly: false };
  try {
    return { provider: aieo.canonicalModelName(model, provider).provider, gatewayOnly: false };
  } catch (err) {
    const name = model?.trim() ?? "";
    const head = name.slice(0, Math.max(name.indexOf("/"), 0));
    if (head && (!provider || provider === head) && (await hostModels(secrets))?.includes(name)) {
      return { provider: head, gatewayOnly: true };
    }
    throw err;
  }
}

/**
 * Keyless: resolve a model name to its canonical `<provider>/<modelId>`,
 * honoring custom `STRUT_PROVIDERS` records, built-in aieo providers/aliases,
 * and gateway-only models listed in `STRUT_MODELS`. Returns `undefined` when
 * the name cannot be placed (rather than throwing, so callers doing launch
 * bookkeeping let the actual step run report any bad-model error).
 */
export async function resolveCanonicalModel(
  model: string | undefined,
  provider: string | undefined,
  secrets?: SecretsCapability,
): Promise<{ provider: string; modelId: string; name: string } | undefined> {
  const aieo = await loadAieo();
  const records = await providerRecords(secrets);
  const named = aieo.findProviderRecord(records, model, provider);
  if (named) return { provider: named.record.id, modelId: named.modelId, name: `${named.record.id}/${named.modelId}` };
  try {
    return aieo.canonicalModelName(model, provider);
  } catch {
    const name = model?.trim() ?? "";
    const slash = name.indexOf("/");
    const head = slash > 0 ? name.slice(0, slash) : "";
    const tail = slash > 0 ? name.slice(slash + 1) : "";
    if (head && tail && (!provider || provider === head) && (await hostModels(secrets))?.includes(name)) {
      return { provider: head, modelId: tail, name };
    }
    return undefined;
  }
}

/** A deployment setting a host changes at run time (Peel, stadeum): read
 *  through the secrets boundary, so the secret store first, then env; the
 *  boot env without one. Blank is unset. */
async function deploymentSetting(name: string, secrets?: SecretsCapability): Promise<string | undefined> {
  const v = secrets ? await secrets.get(name) : bootEnv()[name];
  return v?.trim() || undefined;
}

/** The model a call that names none runs on: `STRUT_DEFAULT_MODEL`, read
 *  per call, else the host's boot default (`fallback`). */
export async function defaultModel(fallback: string, secrets?: SecretsCapability): Promise<string> {
  return (await deploymentSetting("STRUT_DEFAULT_MODEL", secrets)) ?? fallback;
}

/** The active internal model for opt-in Workflow Builder routing:
 *  `STRUT_WORKFLOW_BUILDER_MODEL`, read per call from the secret store, then
 *  env. Blank or unset disables the opt-in toggle and keeps Workflow Builder
 *  on the caller's selected model. */
export async function workflowBuilderModel(secrets?: SecretsCapability): Promise<string | undefined> {
  return deploymentSetting("STRUT_WORKFLOW_BUILDER_MODEL", secrets);
}

/** `STRUT_MODELS`: the models the host lets people use, a JSON array of
 *  model names (canonical `provider/id`). `undefined` when it is unset, and
 *  when it is not such an array (with a warning, once per value): then a
 *  model is available when strut holds its provider's key. The gateway,
 *  not strut, enforces the list; strut only shows it. */
async function hostModels(secrets?: SecretsCapability): Promise<string[] | undefined> {
  const raw = await deploymentSetting("STRUT_MODELS", secrets);
  if (raw === undefined) return undefined;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list) || !list.every((n) => typeof n === "string")) {
    if (raw !== warnedModels) console.warn("[llm] STRUT_MODELS is not a JSON array of model names; ignored");
    warnedModels = raw;
    return undefined;
  }
  return list.map((n: string) => n.trim()).filter(Boolean);
}
let warnedModels: string | undefined;

export interface ModelOption {
  /** aieo's provider; for a host-listed name aieo does not know
   *  (`acme/llama-4`), the name's first segment. */
  provider: string;
  /** The friendly name (`sonnet`), when the model has one. */
  alias?: string;
  modelId: string;
  /** Canonical name — the value a picker submits. */
  name: string;
  /** The provider's default model. */
  default: boolean;
  /** People may pick it: listed in `STRUT_MODELS` when the host sets it,
   *  else a key for its provider is configured (secret store or env). */
  available: boolean;
  /** The context window, tokens. Absent when aieo does not know the provider. */
  contextLimit?: number;
  /** USD per million tokens, where strut knows the model's own rate:
   *  Maple's, Numes' and Token Factory's (aieo's tables), and every model bifrost's datasheet
   *  holds once `startModelCatalog` has loaded it (the file the gateway bills
   *  from). Absent otherwise: aieo then bills at a flat per-provider rate,
   *  which is not the model's price. */
  pricing?: TokenPricing;
  /** Prompt cache behavior for this provider and model (`promptCachePolicy`,
   *  workflow-independent defaults). */
  cache?: PromptCachePolicy;
}

export interface ModelCatalog {
  /** The deployment's default chat model, canonical. */
  default: string;
  models: ModelOption[];
  /** The host's `STRUT_MODELS` says which models are available; false when
   *  a provider's key does. A page then shows only the available ones: a
   *  person can do nothing about the others. */
  listed: boolean;
  /** provider → the env var / secret NAME that holds its key. */
  keyNames: Record<string, string>;
  /** Active internal model for opt-in Workflow Builder routing
   *  (`STRUT_WORKFLOW_BUILDER_MODEL`), when configured on the server. */
  workflowBuilderModel?: string;
}

/** Every model aieo knows — its aliases, and every Maple, Numes and Token Factory model
 *  it lists — plus any name the host lists in `STRUT_MODELS` that aieo does
 *  not, each with whether people may pick it. Grouped by provider (`PROVIDERS`
 *  order, then any other providers in first-seen order). The default is
 *  `STRUT_DEFAULT_MODEL`, else `opts.default`. Never returns key values,
 *  only whether one exists. */
export async function listModelOptions(
  opts: { default?: string; secrets?: SecretsCapability } = {},
): Promise<ModelCatalog> {
  const aieo = await loadAieo();
  const canonical = (name: string): string => {
    try {
      return aieo.canonicalModelName(name).name;
    } catch {
      return name; // a name aieo cannot place is kept as the host wrote it
    }
  };
  const listed = await hostModels(opts.secrets);
  const allowed = listed ? new Set(listed.map(canonical)) : undefined;
  const keyed: Record<string, boolean> = {};
  if (!allowed) {
    for (const p of aieo.PROVIDERS) {
      const fromSecrets = opts.secrets ? await opts.secrets.get(aieo.API_KEY_ENV[p]) : undefined;
      keyed[p] = !!fromSecrets?.trim() || aieo.hasApiKeyForProvider(p);
    }
  }
  const tables: Partial<Record<Provider, Record<string, { pricing?: TokenPricing }>>> = {
    maple: aieo.MAPLE_MODELS,
    numes: aieo.NUMES_MODELS,
    tokenfactory: aieo.TOKENFACTORY_MODELS,
    tinker: aieo.TINKER_MODELS,
  };
  const models = new Map<string, ModelOption>();
  const add = (provider: Provider, modelId: string, alias?: string) => {
    const name = `${provider}/${modelId}`;
    if (models.has(name)) return;
    // The model's own price: Maple's, Numes' or Token Factory's table, else bifrost's
    // datasheet once `startModelCatalog` has loaded it. Never a provider's
    // flat rate, which is not a price.
    const pricing = aieo.getModelPrice(provider, modelId);
    models.set(name, {
      provider,
      ...(alias ? { alias } : {}),
      modelId,
      name,
      default: aieo.DEFAULT_MODELS[provider] === modelId,
      available: allowed ? allowed.has(name) : (keyed[provider] ?? false),
      contextLimit: aieo.getContextLimit(modelId, provider),
      ...(pricing ? { pricing } : {}),
      cache: aieo.promptCachePolicy(provider, modelId),
    });
  };
  const aliased = aieo.listModels();
  for (const p of aieo.PROVIDERS) {
    for (const m of aliased) if (m.provider === p) add(p, m.modelId, m.alias);
    for (const id of Object.keys(tables[p] ?? {})) add(p, id);
  }
  // A listed name aieo has no row for: an OpenRouter id an admin typed in,
  // or a provider aieo does not know at all.
  for (const name of allowed ?? []) {
    if (models.has(name)) continue;
    const parsed = aieo.parseModelName(name);
    if (parsed.provider && parsed.modelId) {
      add(parsed.provider, parsed.modelId);
      continue;
    }
    const slash = name.indexOf("/");
    const provider = slash > 0 ? name.slice(0, slash) : "";
    const modelId = slash > 0 ? name.slice(slash + 1) : name;
    models.set(name, {
      provider,
      modelId,
      name,
      default: false,
      available: true,
      cache: aieo.promptCachePolicy(provider, modelId),
    });
  }
  const want = (await deploymentSetting("STRUT_DEFAULT_MODEL", opts.secrets)) ?? opts.default;
  let def: string;
  try {
    def = aieo.canonicalModelName(want).name;
  } catch {
    def = want ?? ""; // a misconfigured default still lists the catalog
  }
  const byProvider = new Map<string, ModelOption[]>();
  for (const m of models.values()) {
    const group = byProvider.get(m.provider);
    if (group) group.push(m);
    else byProvider.set(m.provider, [m]);
  }
  const wbModel = await workflowBuilderModel(opts.secrets);
  return {
    default: def,
    models: [...byProvider.values()].flat(),
    listed: !!allowed,
    keyNames: { ...aieo.API_KEY_ENV },
    ...(wbModel ? { workflowBuilderModel: wbModel } : {}),
  };
}
