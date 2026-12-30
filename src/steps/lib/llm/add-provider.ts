import { z } from "zod";
import { defineStep, type CardField, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { ADD_PROVIDER_STEP, addProviderInput, type AddedProvider, type AddProvider } from "../../../gateway-providers.js";
import { loadAieo, modelProvider, resolveModel, stepAuth } from "../../../llm.js";

/**
 * A model provider added to the host's gateway from a key a person stored
 * here (plans/add-model-provider.md §1, docs/models.md "Adding a provider to
 * the host's gateway"). On a box every model call goes through the gateway,
 * so a key in strut's secrets is not enough: the gateway must hold the
 * provider too, and allow its models.
 *
 * Jamie or a job ASKS; an ADMIN says yes. The step runs only as a proposal
 * an admin accepted (`ctx.proposal`, `approver: "admin"`), as
 * `app/make-public` does, and the door behind it
 * (`ctx.services.llm.addProvider`, src/gateway-providers.ts) checks the
 * accepted record on disk, so a forged `ctx.proposal` sends nothing. The
 * secret must be named after the provider (`providerKeyName`): the input's
 * schema refuses any other before a proposal is made.
 *
 * The yes reads the key as the person who asked, hands it to the door, and
 * makes one short call to a model it allowed, through the gateway as that
 * person, on the `llm` step's path. The key's value is in no card, answer,
 * event or error.
 *
 * On a server whose calls go to the providers with no gateway between
 * (Peel, a laptop), nothing is proposed (`answerGated`): a provider strut
 * knows needs only its stored key, and one it doesn't know is the host's
 * setting.
 */

const TEST_PROMPT = "Reply with the word OK.";
const TEST_TIMEOUT_MS = 60_000;

/** The name as a person reads it: `tinker` → `Tinker`. */
const shown = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
/** USD as a price list writes it: 15 → $15, 0.2 → $0.20, 0.125 → $0.125. */
const money = (n: number) => {
  const s = String(Number(n.toFixed(6)));
  return `$${/\.\d$/.test(s) ? `${s}0` : s}`;
};
const hostOf = (address: string) => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

/** The card: where the key goes, and what people get. */
export function addProviderCard(cfg: AddProvider) {
  const models = cfg.allow.map((id) => {
    const p = cfg.prices?.[id];
    return p ? `${id}: ${money(p.input)} in, ${money(p.output)} out per million tokens` : `${id}: no price, so its calls count as $0 against spending limits`;
  });
  const fields: CardField[] = [
    { label: "Address", value: cfg.address },
    { label: "Models", value: models.length ? models.join("\n") : `Only the ones this server already knows for ${cfg.name}` },
  ];
  return {
    title: `Add ${shown(cfg.name)} as a model provider`,
    summary: `Sends the key saved as ${cfg.key} to ${hostOf(cfg.address)}`,
    fields,
    actions: { accept: "Add it", reject: "Don't" },
    full: true,
  };
}

export interface ProviderTest {
  ok: boolean;
  /** The model it called, by its name here. */
  model: string;
  ms: number;
  error?: string;
}

/** One short call to `model`, as the step's person, through the gateway. */
async function testCall(model: string, ctx: StepContext<StrutCapabilities>, scrub: (s: string) => string): Promise<ProviderTest> {
  const started = Date.now();
  try {
    const { generateText } = await import("ai");
    const r = await resolveModel({ model, secrets: ctx.services?.secrets, ...stepAuth(ctx) });
    await generateText({ model: r.model, prompt: TEST_PROMPT, maxOutputTokens: 32, maxRetries: 0, abortSignal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    return { ok: true, model, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, model, ms: Date.now() - started, error: scrub(err instanceof Error ? err.message : String(err)).slice(0, 500) };
  }
}

export default defineStep({
  type: ADD_PROVIDER_STEP,
  effect: "write",
  approver: "admin",
  description:
    "Ask an admin to add a model provider to this server's gateway, so people can use its models: any provider with an OpenAI-compatible API. " +
    "Give its name (which starts each of its models' names here: tinker → tinker/<model id>), its https:// address (the part before /chat/completions), the secret its key is saved as, named <NAME>_API_KEY for that name (tinker → TINKER_API_KEY), and the provider's ids of the models people want, with their prices when you know them. " +
    "If that secret is not set here, ask the person for the key with ask.secret first: never in the chat. " +
    "The call becomes a proposal an ADMIN approves on a card that says where the key goes and which models people get; strut adds the provider when they accept, makes one test call, and tells you the result on a later turn: { provider, working, reason?, allowed, test? }. " +
    "When the person is not an admin, the call is refused (admin_required:): tell them an admin adds providers, and to ask one. " +
    "On a server whose model calls go to the providers directly, nothing is proposed: the answer says whether the stored key is all it takes.",
  input: addProviderInput,
  output: z.any(),
  async describe(cfg) {
    return addProviderCard(cfg);
  },
  // No door to a gateway here: nothing for an admin to decide.
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    const services = ctx.services as (Partial<StrutCapabilities> & { llmAuth?: unknown }) | undefined;
    if (services?.llm?.addProvider) return undefined;
    if (services?.llmAuth) {
      throw new Error(
        `add_provider_no_door: this server's model calls go through its host's gateway, and the host gave strut no way to add a provider to it. ` +
          `An admin adds ${cfg.name} on the host's Models page.`,
      );
    }
    const known = await modelProvider(undefined, cfg.name, services?.secrets).catch(() => undefined);
    if (!known || known.gatewayOnly || known.provider !== cfg.name) {
      throw new Error(
        `add_provider_no_gateway: this server calls model providers itself, with no gateway to add one to, and it does not know ${cfg.name}. ` +
          `Whoever runs it adds one in its provider settings (STRUT_PROVIDERS).`,
      );
    }
    const keyName = ((await loadAieo()).API_KEY_ENV as Record<string, string | undefined>)[cfg.name];
    const set = keyName ? !!(await services?.secrets?.get(keyName).catch(() => undefined))?.trim() : undefined;
    return {
      provider: cfg.name,
      added: false,
      note:
        `This server calls ${cfg.name} itself, with no gateway between, so nothing was added. ` +
        (keyName ? `The key saved as ${keyName} is all it takes${set ? ", and it is set" : ": it is not set yet, so ask the person for it"}. ` : `Its key is in this server's provider settings. `) +
        `Its models are ${cfg.name}/<model id>.`,
    };
  },
  outcome(out: AddedProvider & { test?: ProviderTest }) {
    if (!out || typeof out !== "object" || typeof out.provider !== "string") return undefined;
    const n = out.allowed?.length ?? 0;
    const added = `${out.provider} added, ${n} model${n === 1 ? "" : "s"} allowed`;
    if (out.working === false) return `${added}, but the provider refused the key${out.reason ? `: ${out.reason}` : ""}`.slice(0, 300);
    if (out.test && !out.test.ok) return `${added}, but the test call failed: ${out.test.error ?? "no answer"}`.slice(0, 300);
    return out.test?.ok ? `${added}; the test call worked` : added;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        `${ADD_PROVIDER_STEP} runs only as a proposal an admin accepted: sending a stored key to a provider is a person's decision, never a tool call. ` +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.llm?.addProvider;
    if (!door) throw new Error(`${ADD_PROVIDER_STEP}: this server has no way to add a provider to its host's gateway (STRUT_MOTHERSHIP_PROVIDERS_URL is not set)`);
    const value = (await ctx.services?.secrets?.get(cfg.key))?.trim();
    if (!value) throw new Error(`${ADD_PROVIDER_STEP}: ${cfg.key} has no value here: ask the person for the key (ask.secret), then propose it again`);
    const scrub = (s: string) => s.split(value).join("[the key]");

    let added: AddedProvider;
    try {
      added = await door(cfg, value, { proposal: ctx.proposal.id, ...(ctx.actor ? { actor: ctx.actor } : {}) });
    } catch (err) {
      throw new Error(scrub(err instanceof Error ? err.message : String(err)));
    }
    // The model the person asked for first, else the first one allowed; none
    // when the provider refused the key, which a call would only repeat.
    const wanted = cfg.allow.map((id) => `${cfg.name}/${id}`).find((n) => added.allowed.includes(n)) ?? added.allowed[0];
    const test = wanted && added.working !== false ? await testCall(wanted, ctx, scrub) : undefined;
    return { ...added, ...(test ? { test } : {}) };
  },
});
