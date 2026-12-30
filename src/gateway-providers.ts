import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { bootEnv, hiddenFromSteps } from "./env.js";
import { proposalsRoot, readProposal, type Proposal } from "./proposals.js";

/**
 * A model provider added to the host's gateway from a key a person stored
 * here (plans/add-model-provider.md, docs/models.md "Adding a provider to
 * the host's gateway"). On a box every model call goes through the gateway,
 * so a provider strut knows, with its key in strut's secrets, is still
 * refused until the gateway has it. The host adds it: stadeum-ui's
 * `/api/mothership/providers`, on the box's network, with a key of its own.
 *
 * This is the DOOR, `ctx.services.llm.addProvider` (src/mothership.ts puts
 * it on the bag beside `grant` and `revoke`). It sends only for an ACCEPTED
 * proposal of `llm/add-provider`, which only an admin may accept, asked for
 * exactly this provider, address, secret and models, the admin's edits
 * included; the record on disk is the proof, as for `app/make-public` and
 * `remote/buy-credit`, so a forged `ctx.proposal` opens nothing. The host
 * is told who said yes, and checks that person is an admin there too.
 *
 * The key's VALUE is the step's to read (`ctx.services.secrets`, as the
 * run's person) and goes in the request body alone: never in an answer, an
 * error or a log here, and stripped from the host's words should it ever
 * repeat it. The secret it is read from must be named after the provider
 * (`providerKeyName`), so no proposal can send a key stored for anything
 * else (`GITHUB_TOKEN`) unless that key happens to be named after a
 * provider.
 */

export const ADD_PROVIDER_STEP = "llm/add-provider";

/** The secret a provider's key is stored as: `tinker` → `TINKER_API_KEY`, `together-ai` → `TOGETHER_AI_API_KEY`. */
export const providerKeyName = (name: string): string => `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;

const price = z.object({
  input: z.number().min(0).max(99_999).describe("USD per million input tokens"),
  output: z.number().min(0).max(99_999).describe("USD per million output tokens"),
});

/** What `llm/add-provider` asks, and what an admin accepts. */
export const addProviderInput = z
  .object({
    name: z
      .string()
      .trim()
      .toLowerCase()
      .max(40)
      .regex(/^[a-z0-9]+([._-][a-z0-9]+)*$/, "name: lowercase letters, digits, and - _ or . between them")
      .describe("The provider's name, which starts each of its models' names here (tinker → tinker/<model id>)."),
    address: z
      .string()
      .trim()
      .regex(/^https:\/\/[^\s/?#]+[^\s]*$/, "address: the provider's https:// OpenAI-compatible address")
      .describe("Its OpenAI-compatible address, https:// (the part before /chat/completions)."),
    key: z.string().trim().describe("The NAME of the secret its key is stored as: <NAME>_API_KEY for the provider named. Never the key itself."),
    allow: z
      .array(z.string().trim().min(1).max(200))
      .max(50)
      .default([])
      .describe("The provider's own ids of the models people may then pick. Models strut already knows for it are allowed anyway."),
    prices: z.record(z.string(), price).optional().describe("By model id in `allow`: what it costs. Without one, its calls count as $0 against spending limits."),
  })
  .superRefine((v, ctx) => {
    // `strut` → STRUT_API_KEY, `lightning` → LIGHTNING_…: the server's own.
    if (hiddenFromSteps(providerKeyName(v.name))) {
      ctx.addIssue({ code: "custom", path: ["name"], message: `name: ${v.name} would read ${providerKeyName(v.name)}, a key this server keeps for itself` });
    } else if (v.key !== providerKeyName(v.name)) {
      ctx.addIssue({ code: "custom", path: ["key"], message: `key: the secret named after the provider, ${providerKeyName(v.name)}` });
    }
    const unlisted = Object.keys(v.prices ?? {}).find((id) => !v.allow.includes(id));
    if (unlisted) ctx.addIssue({ code: "custom", path: ["prices"], message: `prices: “${unlisted}” is not in allow` });
  });
export type AddProvider = z.infer<typeof addProviderInput>;

/** What the host answers. */
export interface AddedProvider {
  provider: string;
  /** The gateway's check of the key; null when it made none. */
  working: boolean | null;
  /** The provider's reason, when it refused the key. */
  reason?: string;
  /** The models people may now use from it, by their names here. */
  allowed: string[];
}

export interface ProvidersDoor {
  /** Adds the provider, with the key's value the step read, as the apply of
   *  the accepted proposal `o.proposal`. */
  addProvider(input: AddProvider, value: string, o: { proposal: string; actor?: string }): Promise<AddedProvider>;
}

export interface ProvidersDoorOptions {
  /** `STRUT_MOTHERSHIP_PROVIDERS_URL`: stadeum-ui's `/api/mothership/providers`. */
  url: string;
  /** Where the proposals are (`<dataDir>/proposals`). */
  dataDir: string;
  /** The record by id (tests); else the one on disk. */
  proposal?: (id: string) => Promise<Proposal | null>;
  /** The fetch for `url` (tests). */
  fetch?: typeof globalThis.fetch;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const firstIssue = (e: z.ZodError) => {
  const i = e.issues[0];
  return !i ? "bad input" : i.message.includes(":") || !i.path.length ? i.message : `${i.path.join(".")}: ${i.message}`;
};

export function createProvidersDoor(o: ProvidersDoorOptions): ProvidersDoor {
  const url = o.url.replace(/\/+$/, "");
  const doFetch = o.fetch ?? globalThis.fetch;
  const proposal = o.proposal ?? ((id: string) => readProposal(proposalsRoot(o.dataDir), id));

  return {
    async addProvider(input, value, opts) {
      const given = addProviderInput.safeParse(input);
      if (!given.success) throw new Error(`llm.addProvider: ${firstIssue(given.error)}`);
      const want = given.data;
      // The door: an ACCEPTED proposal of this very step, only an admin's to
      // accept, for exactly this provider — the admin's edits merged as the
      // decision merged them, parsed as the step parses them.
      const rec = typeof opts?.proposal === "string" ? await proposal(opts.proposal) : null;
      const asked = rec ? { ...(isRecord(rec.input) ? rec.input : {}), ...(isRecord(rec.decision?.input) ? rec.decision.input : {}) } : {};
      const parsed = addProviderInput.safeParse(asked);
      if (!rec || rec.step !== ADD_PROVIDER_STEP || rec.status !== "accepted" || rec.approver !== "admin" || !parsed.success || !isDeepStrictEqual(parsed.data, want)) {
        throw new Error(
          `add_provider_needs_admin: adding the provider ${want.name} runs only as the apply of an ${ADD_PROVIDER_STEP} proposal an admin accepted for it, at that address with those models` +
            (rec ? ` (proposal ${rec.id} is ${rec.status}, for ${rec.step})` : ""),
        );
      }
      if (typeof value !== "string" || !value.trim()) throw new Error(`llm.addProvider: ${want.key} has no value here: ask the person for it first`);
      const token = bootEnv()["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"]?.trim();
      if (!token) throw new Error("llm.addProvider: STRUT_MOTHERSHIP_PROVIDERS_TOKEN is not set: the host gave strut no key for its providers door");
      const actor = rec.decision?.by ?? opts.actor;

      const scrub = (s: string) => s.split(value.trim()).join("[the key]");
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(actor ? { "x-strut-actor": actor } : {}) },
          body: JSON.stringify({ name: want.name, address: want.address, key: value.trim(), allow: want.allow, prices: want.prices ?? {} }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        throw new Error(`add_provider: ${url} did not answer: ${scrub(err instanceof Error ? err.message : String(err))}`);
      }
      const text = scrub(await res.text().catch(() => ""));
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* checked below */
      }
      if (!res.ok) {
        const said = isRecord(body) && typeof body["error"] === "string" ? body["error"] : text.slice(0, 300);
        throw new Error(`add_provider_refused: ${url} answered ${res.status}: ${said}`);
      }
      if (!isRecord(body) || typeof body["provider"] !== "string" || !Array.isArray(body["allowed"]) || !body["allowed"].every((n) => typeof n === "string")) {
        throw new Error(`add_provider: ${url} answered without the provider and its models`);
      }
      const working = typeof body["working"] === "boolean" ? body["working"] : null;
      return {
        provider: body["provider"],
        working,
        ...(working === false && typeof body["reason"] === "string" ? { reason: body["reason"] } : {}),
        allowed: body["allowed"] as string[],
      };
    },
  };
}
