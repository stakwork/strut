import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProviderInput, createProvidersDoor, providerKeyName, type AddProvider } from "./gateway-providers.js";
import { createMothership } from "./mothership.js";
import { createProposal, proposalsRoot, type Proposal } from "./proposals.js";
import { MemorySecretStore } from "./secret-store.js";

const URL = "http://stadeum-ui:3000/api/mothership/providers";
const VALUE = "sk-tinker-the-real-value-1234";
const ADMIN = "ada-0001";
const SMALL = "thinkingmachines/Inkling-2-Small:peft:262144:serving";
const TINKER: AddProvider = addProviderInput.parse({
  name: "tinker",
  address: "https://serving.thinkingmachines.dev/prod/oai/api/v1",
  key: "TINKER_API_KEY",
  allow: [SMALL],
});

type HostCall = { url: string; headers: Record<string, string>; body: any };
/** stadeum-ui's route, faked: it answers what it would add, or `answer`'s response. */
const fakeHost = (answer?: (c: HostCall) => Response | undefined) => {
  const calls: HostCall[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const c: HostCall = { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
    calls.push(c);
    return (
      answer?.(c) ??
      Response.json(
        { provider: c.body.name, working: true, allowed: [`${c.body.name}/thinkingmachines/Inkling-2-Mini:peft:262144:serving`, ...c.body.allow.map((id: string) => `${c.body.name}/${id}`)] },
        { status: 201 },
      )
    );
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
};

let dataDir: string;
let saved: string | undefined;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "strut-providers-"));
  saved = process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"];
  process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"] = "providers-key";
});
afterEach(async () => {
  if (saved === undefined) delete process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"];
  else process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"] = saved;
  await rm(dataDir, { recursive: true, force: true });
});

/** A proposal of `llm/add-provider` on disk, decided as `over` says (accepted by the admin by default). */
async function proposed(input: unknown, over: Partial<Proposal> = {}): Promise<Proposal> {
  const root = proposalsRoot(dataDir);
  const rec = await createProposal(root, {
    step: "llm/add-provider",
    input,
    title: "Add tinker as a model provider",
    approver: "admin",
    by: { workflow: "orchestrator", runId: "run-1", path: "turn", actor: "bo-0002" },
  });
  const decided: Proposal = { ...rec, status: "accepted", decision: { action: "accept", by: ADMIN, at: new Date().toISOString(), admin: true }, ...over };
  await writeFile(join(root, `${rec.id}.json`), JSON.stringify(decided));
  return decided;
}

const door = (host = fakeHost()) => ({ host, door: createProvidersDoor({ url: `${URL}/`, dataDir, fetch: host.fetch }) });

describe("the providers door (ctx.services.llm.addProvider)", () => {
  it("sends what the admin accepted, with the key's value, its own key and the admin who said yes; answers the host's words without the key", async () => {
    const { host, door: d } = door();
    const rec = await proposed(TINKER);
    const out = await d.addProvider(TINKER, VALUE, { proposal: rec.id, actor: "bo-0002" });
    assert.deepEqual(out, { provider: "tinker", working: true, allowed: ["tinker/thinkingmachines/Inkling-2-Mini:peft:262144:serving", `tinker/${SMALL}`] });
    assert.equal(host.calls.length, 1);
    const [c] = host.calls;
    assert.equal(c!.url, URL);
    assert.equal(c!.headers["authorization"], "Bearer providers-key");
    assert.equal(c!.headers["x-strut-actor"], ADMIN, "the admin who accepted, not the person who asked");
    assert.deepEqual(c!.body, { name: "tinker", address: TINKER.address, key: VALUE, allow: [SMALL], prices: {} });
    assert.ok(!JSON.stringify(out).includes(VALUE));
  });

  it("sends the admin's edits: the record's decision wins, and the step's first ask no longer opens it", async () => {
    const { host, door: d } = door();
    const edited = { allow: [SMALL, "thinkingmachines/Inkling-2-Mini:peft:262144:serving"], prices: { [SMALL]: { input: 1, output: 2 } } };
    const rec = await proposed(TINKER, { decision: { action: "accept", by: ADMIN, at: new Date().toISOString(), input: edited } });
    await assert.rejects(() => d.addProvider(TINKER, VALUE, { proposal: rec.id }), /add_provider_needs_admin/);
    const asEdited = addProviderInput.parse({ ...TINKER, ...edited });
    await d.addProvider(asEdited, VALUE, { proposal: rec.id });
    assert.equal(host.calls.length, 1);
    assert.deepEqual(host.calls[0]!.body.prices, { [SMALL]: { input: 1, output: 2 } });
  });

  it("sends nothing without an admin's accepted proposal for exactly this provider", async () => {
    const { host, door: d } = door();
    const refused = async (rec: Proposal | { id: string }, input: AddProvider = TINKER) => {
      await assert.rejects(() => d.addProvider(input, VALUE, { proposal: rec.id }), /add_provider_needs_admin/);
    };
    await refused({ id: "no-such-proposal" });
    for (const status of ["pending", "rejected", "applied", "failed"] as const) await refused(await proposed(TINKER, { status }));
    await refused(await proposed(TINKER, { step: "app/make-public" }));
    await refused(await proposed(TINKER, { approver: undefined }));
    const rec = await proposed(TINKER);
    await refused(rec, { ...TINKER, address: "https://elsewhere.example/v1" });
    await refused(rec, { ...TINKER, allow: [...TINKER.allow, "another"] });
    await refused(rec, { ...TINKER, name: "together", key: "TOGETHER_API_KEY" });
    await assert.rejects(() => d.addProvider(TINKER, VALUE, { proposal: undefined as unknown as string }), /add_provider_needs_admin/);
    assert.equal(host.calls.length, 0);
  });

  it("only a secret named after the provider: GITHUB_TOKEN, or another provider's key, is refused before anything is asked", async () => {
    assert.equal(providerKeyName("tinker"), "TINKER_API_KEY");
    assert.equal(providerKeyName("together-ai"), "TOGETHER_AI_API_KEY");
    assert.equal(providerKeyName("acme.v2"), "ACME_V2_API_KEY");
    for (const key of ["GITHUB_TOKEN", "OPENAI_API_KEY", "tinker_api_key", "TINKER_API_KEY_2"]) {
      const r = addProviderInput.safeParse({ ...TINKER, key });
      assert.equal(r.success, false, key);
      assert.match(r.error!.issues[0]!.message, /TINKER_API_KEY/);
    }
    const { host, door: d } = door();
    const rec = await proposed({ ...TINKER, key: "GITHUB_TOKEN" });
    await assert.rejects(() => d.addProvider({ ...TINKER, key: "GITHUB_TOKEN" }, VALUE, { proposal: rec.id }), /key: the secret named after the provider, TINKER_API_KEY/);
    assert.equal(host.calls.length, 0);
  });

  it("reads an address and models it can: https:// only, prices only for models it allows", () => {
    for (const address of ["http://serving.thinkingmachines.dev/v1", "serving.thinkingmachines.dev", "https:///v1", "https://a b/v1"]) {
      assert.equal(addProviderInput.safeParse({ ...TINKER, address }).success, false, address);
    }
    assert.equal(addProviderInput.safeParse({ ...TINKER, name: "Bad Name", key: "BAD_NAME_API_KEY" }).success, false);
    const r = addProviderInput.safeParse({ ...TINKER, prices: { other: { input: 1, output: 1 } } });
    assert.match(r.error!.issues[0]!.message, /prices: “other” is not in allow/);
    assert.deepEqual(addProviderInput.parse({ name: " Tinker ", address: TINKER.address, key: "TINKER_API_KEY" }).allow, [], "no list: the models strut knows for it");
  });

  it("a key with no value, or no key for the door, sends nothing", async () => {
    const { host, door: d } = door();
    const rec = await proposed(TINKER);
    await assert.rejects(() => d.addProvider(TINKER, " ", { proposal: rec.id }), /TINKER_API_KEY has no value here/);
    delete process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"];
    process.env["STRUT_API_KEY"] ??= "strut-admin-key";
    await assert.rejects(() => d.addProvider(TINKER, VALUE, { proposal: rec.id }), /STRUT_MOTHERSHIP_PROVIDERS_TOKEN is not set/);
    assert.equal(host.calls.length, 0, "never strut's admin key in its place");
  });

  it("a refusal says the host's words, and never the key, even when the host repeats it", async () => {
    const answers: Record<string, () => Response> = {
      conflict: () => Response.json({ error: "the gateway has a provider named “tinker” already: change its key on the Models page" }, { status: 409 }),
      echo: () => Response.json({ error: `the gateway: bad key ${VALUE}` }, { status: 502 }),
      plain: () => new Response(`upstream said ${VALUE}`, { status: 500 }),
      shapeless: () => Response.json({ ok: true }, { status: 201 }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      const { door: d } = door(fakeHost(() => answer()));
      const rec = await proposed(TINKER);
      const err = await d.addProvider(TINKER, VALUE, { proposal: rec.id }).then(
        () => assert.fail(`${what}: no refusal`),
        (e: Error) => e,
      );
      assert.ok(!err.message.includes(VALUE), `${what}: ${err.message}`);
      if (what === "conflict") assert.match(err.message, /add_provider_refused: .* answered 409: .*Models page/);
      if (what === "echo") assert.match(err.message, /answered 502: the gateway: bad key \[the key\]/);
      if (what === "shapeless") assert.match(err.message, /without the provider and its models/);
    }
    const down = createProvidersDoor({ url: URL, dataDir, fetch: (async () => { throw new Error(`connect refused ${VALUE}`); }) as unknown as typeof globalThis.fetch });
    const rec = await proposed(TINKER);
    await assert.rejects(() => down.addProvider(TINKER, VALUE, { proposal: rec.id }), (e: Error) => /did not answer: connect refused \[the key\]/.test(e.message) && !e.message.includes(VALUE));
  });

  it("a refused key comes back with the provider's reason", async () => {
    const { door: d } = door(fakeHost(() => Response.json({ provider: "tinker", working: false, reason: "Incorrect API key provided.", allowed: [] }, { status: 201 })));
    const rec = await proposed(TINKER);
    assert.deepEqual(await d.addProvider(TINKER, VALUE, { proposal: rec.id }), { provider: "tinker", working: false, reason: "Incorrect API key provided.", allowed: [] });
  });
});

describe("the Mothership's llm, with a providers door", () => {
  it("providersUrl alone: an llm with addProvider, kept per principal, and grants that answer null; no providersUrl: no addProvider", async () => {
    const host = fakeHost();
    const ms = createMothership({ dataDir, store: new MemorySecretStore(), providersUrl: URL, fetch: host.fetch });
    const llm = ms.grants!;
    assert.equal(typeof llm.addProvider, "function");
    assert.equal(typeof llm.forPrincipal!("bo-0002").addProvider, "function");
    assert.equal(await llm.forPrincipal!("bo-0002").grant({ name: "pod", hours: 1 }), null);
    await llm.revoke("pk-1");
    const rec = await proposed(TINKER);
    assert.equal((await llm.forPrincipal!("bo-0002").addProvider!(TINKER, VALUE, { proposal: rec.id })).provider, "tinker");
    assert.equal(host.calls.length, 1, "the record on disk, under the Mothership's dataDir");

    const grantsOnly = createMothership({ dataDir, store: new MemorySecretStore(), grantsUrl: "http://stadeum-ui:3000/api/mothership/keys", fetch: host.fetch });
    assert.equal(grantsOnly.grants!.addProvider, undefined);
    assert.equal(createMothership({ dataDir, store: new MemorySecretStore() }).grants, undefined);
  });
});
