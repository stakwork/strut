/**
 * `llm/add-provider` (plans/add-model-provider.md §1, §6): Jamie or a job
 * asks to add a model provider to the host's gateway from a key saved here;
 * an ADMIN says yes. The input refuses a secret not named after the
 * provider before anything is proposed; the card says where the key goes and
 * what people get; the step runs only as an accepted proposal, reads the key
 * as the person who asked, hands it to the door, and makes one test call
 * through the gateway as that person. With no gateway, nothing is proposed.
 * The key's value is in no card, answer or error.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";

import addProvider, { addProviderCard } from "./add-provider.js";
import { addProviderInput, createProvidersDoor, type AddedProvider, type AddProvider } from "../../../gateway-providers.js";
import { secretsCapability, type StrutCapabilities } from "../../../capabilities.js";
import type { StepContext } from "../../../core.js";
import { MemorySecretStore } from "../../../secret-store.js";
import { createStrut, type Strut } from "../../../createStrut.js";
import { WorkspaceManager } from "../../../workspace.js";
import { MemoryRunStore } from "../../../store.js";
import { proposalsRoot, type Proposal } from "../../../proposals.js";
import { signInTicket } from "../../../auth.js";
import { buildRegistryTools } from "../../core/agent.js";
import { jobWorkflowYaml } from "../../../job-seed.js";
import { orchestratorWorkflowYaml } from "../../../orchestrator-seed.js";
import type { LlmAuthContext } from "../../../llm.js";

const VALUE = "sk-tinker-the-real-value-1234";
const SMALL = "thinkingmachines/Inkling-2-Small:peft:262144:serving";
const MINI = "thinkingmachines/Inkling-2-Mini:peft:262144:serving";
const TINKER = {
  name: "tinker",
  address: "https://serving.thinkingmachines.dev/prod/oai/api/v1",
  key: "TINKER_API_KEY",
  allow: [SMALL],
};
const cfgOf = (over: Record<string, unknown> = {}): AddProvider => addProviderInput.parse({ ...TINKER, ...over });

/** An OpenAI-compatible endpoint standing in for the gateway: what it was asked, and an answer. */
async function chatStub(answer?: () => { status: number; body: unknown } | undefined) {
  const seen: Array<{ path: string; auth: string | undefined; model: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { model } = JSON.parse(body || "{}") as { model: string };
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, model });
      const a = answer?.() ?? {
        status: 200,
        body: { id: "x", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
      };
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { root, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

// ── what is asked, and the card ─────────────────────────────────────────────

describe("llm/add-provider: what may be asked, and the card", () => {
  const refusal = (over: Record<string, unknown>) => {
    const r = addProvider.input.safeParse({ ...TINKER, ...over });
    assert.equal(r.success, false, JSON.stringify(over));
    return r.error!.issues.map((i) => i.message).join("; ");
  };

  it("refuses, before anything is proposed, a secret not named after the provider, one of strut's own, an address that is not https, a price for a model not asked", () => {
    assert.match(refusal({ key: "GITHUB_TOKEN" }), /^key: the secret named after the provider, TINKER_API_KEY$/);
    assert.match(refusal({ key: "ANTHROPIC_API_KEY" }), /TINKER_API_KEY/);
    assert.match(refusal({ name: "strut", key: "STRUT_API_KEY" }), /^name: strut would read STRUT_API_KEY, a key this server keeps for itself$/);
    assert.match(refusal({ name: "lightning", key: "LIGHTNING_API_KEY" }), /a key this server keeps for itself/);
    assert.match(refusal({ address: "http://serving.thinkingmachines.dev/v1" }), /https:\/\//);
    assert.match(refusal({ prices: { [MINI]: { input: 1, output: 2 } } }), /not in allow/);
    // A name is the provider's, lower-cased: its secret follows it.
    assert.deepEqual(addProvider.input.parse({ ...TINKER, name: "Together-AI", key: "TOGETHER_AI_API_KEY" }).name, "together-ai");
  });

  it("the card says where the key goes and what people get, each model with its price or that it counts as $0", () => {
    const card = addProviderCard(cfgOf({ allow: [SMALL, MINI], prices: { [SMALL]: { input: 0.2, output: 15 } } }));
    assert.equal(card.title, "Add Tinker as a model provider");
    assert.equal(card.summary, "Sends the key saved as TINKER_API_KEY to serving.thinkingmachines.dev");
    assert.deepEqual(card.actions, { accept: "Add it", reject: "Don't" });
    assert.deepEqual(card.fields, [
      { label: "Address", value: "https://serving.thinkingmachines.dev/prod/oai/api/v1" },
      { label: "Models", value: `${SMALL}: $0.20 in, $15 out per million tokens\n${MINI}: no price, so its calls count as $0 against spending limits` },
    ]);
    assert.equal(addProviderCard(cfgOf({ allow: [] })).fields[1]!.value, "Only the ones this server already knows for tinker");
    assert.doesNotMatch(JSON.stringify(card), /sk-/, "the card names the secret, never a value");
  });

  it("the outcome line: added and working, the key refused, the test call failing", () => {
    const outcome = addProvider.outcome!;
    assert.equal(outcome({ provider: "tinker", working: true, allowed: ["a", "b"], test: { ok: true, model: "a", ms: 1 } }), "tinker added, 2 models allowed; the test call worked");
    assert.equal(outcome({ provider: "tinker", working: false, reason: "Incorrect API key provided.", allowed: ["a"] }), "tinker added, 1 model allowed, but the provider refused the key: Incorrect API key provided.");
    assert.equal(outcome({ provider: "tinker", working: null, allowed: ["a"], test: { ok: false, model: "a", ms: 1, error: "404" } }), "tinker added, 1 model allowed, but the test call failed: 404");
  });
});

// ── the step, with a door standing in ───────────────────────────────────────

describe("llm/add-provider: the yes, and the servers with no door", () => {
  let stub: Awaited<ReturnType<typeof chatStub>>;
  let failWith: { status: number; body: unknown } | undefined;
  let asked: LlmAuthContext[];
  let store: MemorySecretStore;
  beforeEach(async () => {
    failWith = undefined;
    stub = await chatStub(() => failWith);
    asked = [];
    store = new MemorySecretStore();
    await store.set("TINKER_API_KEY", VALUE);
  });
  afterEach(() => stub.close());

  /** The door, faked: what it was handed, and the host's answer. */
  const fakeDoor = (answer: (input: AddProvider) => AddedProvider | Promise<AddedProvider> = (i) => ({ provider: i.name, working: true, allowed: [`${i.name}/${MINI}`, ...i.allow.map((id) => `${i.name}/${id}`)] })) => {
    const calls: Array<{ input: AddProvider; value: string; o: { proposal: string; actor?: string } }> = [];
    return { calls, addProvider: async (input: AddProvider, value: string, o: { proposal: string; actor?: string }) => (calls.push({ input, value, o }), answer(input)) };
  };
  const services = (door?: ReturnType<typeof fakeDoor>, gateway = true) => ({
    secrets: secretsCapability(store, { envFallback: {} }),
    ...(door ? { llm: { grant: async () => null, revoke: async () => {}, addProvider: door.addProvider } } : {}),
    ...(gateway ? { llmAuth: async (c: LlmAuthContext) => (asked.push(c), { apiKey: "vk-ann", baseUrl: stub.root }) } : {}),
  });
  const ctxOf = (svc: Record<string, unknown>, extra: Partial<StepContext> = {}) =>
    ({
      runId: "proposal:p1",
      path: "proposals/p1",
      scope: {},
      input: undefined,
      emit: async () => {},
      services: svc,
      actor: "ada",
      principal: "ann",
      proposal: { id: "p1", by: { workflow: "orchestrator", runId: "r1" } },
      ...extra,
    }) as unknown as StepContext<StrutCapabilities>;

  it("runs only as an accepted proposal: a direct call is refused and sends nothing", async () => {
    const door = fakeDoor();
    await assert.rejects(addProvider.run(cfgOf(), ctxOf(services(door), { proposal: undefined })), /runs only as a proposal an admin accepted/);
    assert.equal(door.calls.length, 0);
  });

  it("hands the door the key read as the person who asked, then calls the model asked for through the gateway as them; the answer has no key", async () => {
    const door = fakeDoor();
    const out = (await addProvider.run(cfgOf(), ctxOf(services(door)))) as AddedProvider & { test?: { ok: boolean; model: string } };
    assert.equal(door.calls.length, 1);
    assert.deepEqual(door.calls[0]!.input, cfgOf());
    assert.equal(door.calls[0]!.value, VALUE);
    assert.deepEqual(door.calls[0]!.o, { proposal: "p1", actor: "ada" });
    assert.deepEqual(
      { ...out, test: { ok: out.test?.ok, model: out.test?.model } },
      { provider: "tinker", working: true, allowed: [`tinker/${MINI}`, `tinker/${SMALL}`], test: { ok: true, model: `tinker/${SMALL}` } },
      "the model asked for is tested, not the first the host allowed",
    );
    assert.deepEqual(stub.seen, [{ path: "/openai/v1/chat/completions", auth: "Bearer vk-ann", model: `tinker/${SMALL}` }], "through the gateway, with the person's key");
    assert.deepEqual([asked[0]?.provider, asked[0]?.principal, asked[0]?.actor], ["tinker", "ann", "ada"]);
    assert.doesNotMatch(JSON.stringify(out), new RegExp(VALUE));
  });

  it("a provider strut has never heard of is tested through the gateway once the host lists its models", async () => {
    await store.set("TOGETHER_API_KEY", "tg-value");
    await store.set("STRUT_MODELS", JSON.stringify(["together/meta-llama/Llama-5-70B"]));
    const door = fakeDoor((i) => ({ provider: i.name, working: true, allowed: ["together/meta-llama/Llama-5-70B"] }));
    const cfg = cfgOf({ name: "together", key: "TOGETHER_API_KEY", address: "https://api.together.xyz/v1", allow: ["meta-llama/Llama-5-70B"] });
    const out = (await addProvider.run(cfg, ctxOf(services(door)))) as { test?: { ok: boolean } };
    assert.equal(out.test?.ok, true);
    assert.deepEqual(stub.seen.map((s) => s.model), ["together/meta-llama/Llama-5-70B"]);
  });

  it("the provider refusing the key: no test call; a failed test call is said, without the key", async () => {
    const refused = fakeDoor((i) => ({ provider: i.name, working: false, reason: "Incorrect API key provided.", allowed: [`${i.name}/${SMALL}`] }));
    const out = await addProvider.run(cfgOf(), ctxOf(services(refused)));
    assert.deepEqual(out, { provider: "tinker", working: false, reason: "Incorrect API key provided.", allowed: [`tinker/${SMALL}`] });
    assert.equal(stub.seen.length, 0, "no call the gateway already said would fail");

    failWith = { status: 400, body: { error: { message: `tinker is not enabled for key ${VALUE}` } } };
    const failed = (await addProvider.run(cfgOf(), ctxOf(services(fakeDoor())))) as { test?: { ok: boolean; error?: string } };
    assert.equal(failed.test?.ok, false);
    assert.match(failed.test!.error!, /tinker is not enabled for key \[the key\]/);
    assert.doesNotMatch(JSON.stringify(failed), new RegExp(VALUE));
  });

  it("no value saved: refused before the door; the door's error never carries the key", async () => {
    const door = fakeDoor();
    await store.delete("TINKER_API_KEY");
    await assert.rejects(addProvider.run(cfgOf(), ctxOf(services(door))), /TINKER_API_KEY has no value here: ask the person for the key/);
    assert.equal(door.calls.length, 0);
    await store.set("TINKER_API_KEY", VALUE);
    const leaky = fakeDoor(() => {
      throw new Error(`add_provider_refused: the host answered 502: bad key ${VALUE}`);
    });
    await assert.rejects(addProvider.run(cfgOf(), ctxOf(services(leaky))), (err: Error) => !err.message.includes(VALUE) && /bad key \[the key\]/.test(err.message));
  });

  it("with a door, the call is proposed; with a gateway and no door, refused; with no gateway, strut's own provider needs only its key and another is refused", async () => {
    const answer = (svc: Record<string, unknown>, cfg = cfgOf()) => addProvider.answerGated!(cfg, ctxOf(svc, { proposal: undefined }));
    assert.equal(await answer(services(fakeDoor())), undefined, "proposed as usual");
    await assert.rejects(answer(services()), /^Error: add_provider_no_door: .*An admin adds tinker on the host's Models page\.$/);
    const direct = (await answer(services(undefined, false))) as { provider: string; added: boolean; note: string };
    assert.deepEqual([direct.provider, direct.added], ["tinker", false]);
    assert.match(direct.note, /calls tinker itself.*The key saved as TINKER_API_KEY is all it takes, and it is set\./);
    await store.delete("TINKER_API_KEY");
    assert.match(((await answer(services(undefined, false))) as { note: string }).note, /it is not set yet, so ask the person for it/);
    const acme = cfgOf({ name: "acme", key: "ACME_API_KEY", address: "https://api.acme.example/v1" });
    await assert.rejects(answer(services(undefined, false), acme), /^Error: add_provider_no_gateway: .*does not know acme/);
    assert.equal(stub.seen.length, 0);
  });
});

// ── on a strut: asked, a member refused, an admin's yes ─────────────────────

describe("llm/add-provider on a strut: an agent asks, an admin says yes", () => {
  const KEY = "add-provider-key";
  const HOST = "http://stadeum-ui:3000/api/mothership/providers";
  let root: string;
  let dataDir: string;
  let strut: Strut;
  let stub: Awaited<ReturnType<typeof chatStub>>;
  const hostCalls: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const saved: Record<string, string | undefined> = {};

  before(async () => {
    for (const k of ["STRUT_API_KEY", "STRUT_SECRET_KEY", "STRUT_MOTHERSHIP_PROVIDERS_TOKEN"]) saved[k] = process.env[k];
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_SECRET_KEY"] = "add-provider-secret";
    process.env["STRUT_MOTHERSHIP_PROVIDERS_TOKEN"] = "providers-key";
    root = await mkdtemp(join(tmpdir(), "strut-add-provider-"));
    dataDir = join(root, "data");
    stub = await chatStub();
    const store = new MemorySecretStore();
    await store.set("TINKER_API_KEY", VALUE);
    // stadeum-ui's route, faked: what it would add.
    const fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { name: string; allow: string[] };
      hostCalls.push({ headers: init.headers as Record<string, string>, body });
      return Response.json({ provider: body.name, working: true, allowed: [`${body.name}/${MINI}`, ...body.allow.map((id) => `${body.name}/${id}`)] }, { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    const door = createProvidersDoor({ url: HOST, dataDir, fetch });
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      store: new MemoryRunStore(),
      dataDir,
      secretStore: store,
      llmAuth: async () => ({ apiKey: "vk-ann", baseUrl: stub.root }),
      services: { llm: { grant: async () => null, revoke: async () => {}, addProvider: door.addProvider } },
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      stt: false,
      job: false,
      orchestrator: false,
      builder: false,
      views: false,
      jamie: false,
      knowledge: false,
      earnings: false,
      concepts: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
    });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await stub?.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });

  const ctx = (extra: Partial<StepContext> = {}): StepContext => ({
    runId: "r1",
    path: "orchestrator/turn",
    scope: {},
    input: undefined,
    emit: async () => {},
    services: strut.services,
    registry: strut.getRegistry(),
    actor: "ann",
    principal: "ann",
    ...extra,
  });
  type Tool = { execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };
  let calls = 0;
  /** The assistant's gated tool call: a proposal, or the error the model reads. */
  const ask = async (input: Record<string, unknown>) => {
    const tool = buildRegistryTools(["llm/add-provider"], strut.getRegistry(), ctx(), (d: unknown) => d, { approve: new Set(["llm/add-provider"]), session: "s1" })["llm_add_provider"] as Tool;
    return tool.execute(input, { strutToolPath: `orchestrator/turn/${String(++calls).padStart(3, "0")}-llm_add_provider` }) as Promise<{ proposal: string; status: string; title: string } | string>;
  };
  const record = async (id: string): Promise<Proposal> => (await (strut.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(id))!;
  const signIn = async (actor: string, role: "admin" | "member") => {
    const res = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: signInTicket(actor, role)!.ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  const decide = async (id: string, headers: Record<string, string>) => {
    const res = await strut.app.request(`/proposals/${id}/decide`, { method: "POST", headers: { "content-type": "application/json", "x-strut-ui": "1", ...headers }, body: JSON.stringify({ action: "accept" }) });
    return { status: res.status, body: (await res.json()) as Proposal & { error?: string } };
  };

  it("a secret not named after the provider is refused at the call: nothing proposed", async () => {
    const out = await ask({ ...TINKER, key: "GITHUB_TOKEN", rationale: "x" });
    assert.match(String(out), /^Error: invalid input for "llm\/add-provider": .*key: the secret named after the provider, TINKER_API_KEY/s);
  });

  it("the call is a proposal with the card; a forged proposal sends nothing; a member's accept is refused; an admin's adds the provider, as the admin, and tests it as the person", async () => {
    const out = (await ask({ ...TINKER, rationale: "Measure Inkling 2 Small on our own tasks" })) as { proposal: string; status: string; title: string };
    assert.equal(out.status, "pending");
    assert.equal(out.title, "Add Tinker as a model provider");
    const rec = await record(out.proposal);
    assert.equal(rec.approver, "admin");
    assert.equal(rec.summary, "Sends the key saved as TINKER_API_KEY to serving.thinkingmachines.dev");
    assert.deepEqual(rec.card?.actions, { accept: "Add it", reject: "Don't" });

    // The step reached with that pending record, as a sneaking step would: the door sends nothing.
    await assert.rejects(addProvider.run(cfgOf(), ctx({ proposal: { id: out.proposal, by: { workflow: "orchestrator", runId: "r1" } } }) as StepContext<StrutCapabilities>), /add_provider_needs_admin: .*is pending/);

    const member = await decide(out.proposal, { cookie: await signIn("bo", "member") });
    assert.equal(member.status, 403);
    assert.equal((await record(out.proposal)).status, "pending");
    assert.equal(hostCalls.length, 0, "nothing sent before an admin's yes");

    const admin = await decide(out.proposal, { cookie: await signIn("ada", "admin") });
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
    assert.equal(admin.body.status, "applied", JSON.stringify(admin.body.result));
    const output = admin.body.result?.output as AddedProvider & { test: { ok: boolean; model: string } };
    assert.deepEqual([output.provider, output.working, output.allowed, output.test.ok, output.test.model], ["tinker", true, [`tinker/${MINI}`, `tinker/${SMALL}`], true, `tinker/${SMALL}`]);
    assert.equal(admin.body.result?.outcome, "tinker added, 2 models allowed; the test call worked");

    assert.equal(hostCalls.length, 1);
    assert.equal(hostCalls[0]!.headers["authorization"], "Bearer providers-key");
    assert.equal(hostCalls[0]!.headers["x-strut-actor"], "ada", "the admin who said yes");
    assert.deepEqual(hostCalls[0]!.body, { name: "tinker", address: TINKER.address, key: VALUE, allow: [SMALL], prices: {} });
    assert.deepEqual(stub.seen, [{ path: "/openai/v1/chat/completions", auth: "Bearer vk-ann", model: `tinker/${SMALL}` }]);

    // The key went to the host alone: not on the record (archived, decided), the card or the answer.
    const onDisk = await readFile(join(proposalsRoot(dataDir), "archive", `${out.proposal}.json`), "utf8");
    assert.doesNotMatch(onDisk, new RegExp(VALUE));
    assert.doesNotMatch(JSON.stringify(admin.body), new RegExp(VALUE));
  });
});

// ── the seeds ───────────────────────────────────────────────────────────────

describe("llm/add-provider in the seeds: the assistant and a job ask for it, an admin's yes", () => {
  type Params = { tools: string[]; approve?: string[] };
  const params = (text: string) => (yaml.load(text) as { params: Params }).params;

  it("the orchestrator and the job grant it and gate it", async () => {
    for (const [name, text] of [["orchestrator", await orchestratorWorkflowYaml()], ["job", await jobWorkflowYaml()]] as const) {
      const p = params(text);
      assert.ok(p.tools.includes("llm/add-provider"), `${name} grants it`);
      assert.ok(p.approve?.includes("llm/add-provider"), `${name}: a proposal`);
    }
  });
});
