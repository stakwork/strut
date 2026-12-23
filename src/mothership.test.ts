/**
 * Mothership cost control (plans/mothership-cost-control.md, "Validation"):
 * the token strut builds passes the gateway's check with the step as the
 * billed agent (test-util/gateway-check.ts: v2 and Baklava, the same test
 * bodies for both); such a chain cannot be shortened, a v1 link cannot widen;
 * caps resolve (and, on v1, refuse to exceed the ceiling); the delegation
 * file is invisible to the secrets boundary; the routes check a delegation's
 * shape and say what its layers say. OFFLINE — no gateway, no provider.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { attenuate, bytesToHex, decodeToken, ecdsaPublicKey, encodeToken, type Token } from "gatekey";
import { newNonce, SecretKey, Signer, Token as BaklavaToken } from "@stakwork/baklava";
import * as v1 from "gatekey-v1";

import {
  createMothership,
  checkDelegationMacaroon,
  explainExhausted,
  explainRefused,
  explainUnrouted,
  openDelegation,
  resolveRunCap,
  stepAgentName,
  STRUT_AGENT,
  STRUT_ASSISTANT,
  type DelegationLayer,
} from "./mothership.js";
import { personToken } from "./auth.js";
import { MemorySecretStore } from "./secret-store.js";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager, type WorkspaceStore } from "./workspace.js";
import { generateRunId, MemoryRunStore } from "./store.js";
import { generateChatId } from "./chat-store.js";
import type { LlmAuthContext } from "./llm.js";
import type { StrutCapabilities } from "./capabilities.js";
import { defineStep, flow, step, type StepContext, type StepRegistry } from "./core.js";
import { runWorkflow } from "./runner.js";
import { gatewayCheck, layersIn, withLayers } from "./test-util/gateway-check.js";
import { FORMATS, mintDelegation, mintDelegationBaklava, mintDelegationV1 } from "./test-util/mint-delegation.js";

// ── Fixture: what the host mints — v2 and Baklava: the org's grant + the
// person's block for strut-agent; v1: an org-signed UA + a user-signed
// standing invocation ──

const ACTOR = "evan-cmx123";
const orgPriv = randomBytes(32);
orgPriv[0] = 1; // keep the scalar well inside the secp256k1 order
const userPriv = randomBytes(32);
const orgKey = { alg: "ecdsa-secp256k1-sha256", key: bytesToHex(ecdsaPublicKey(orgPriv)) } as const;
const policyV1: v1.Policy = { type: "single", key: orgKey };
const hex16 = () => randomBytes(16).toString("hex");
type Minted = { macaroon: string; delegationId: string; exp: string };
const who = { actor: ACTOR, orgPriv, userPriv };
const mint = (o: Omit<Parameters<typeof mintDelegation>[0], "actor" | "orgPriv" | "userPriv"> = {}) => mintDelegation({ ...who, ...o });
const mintBaklava = (o: Omit<Parameters<typeof mintDelegationBaklava>[0], "actor" | "orgPriv" | "userPriv"> = {}) => mintDelegationBaklava({ ...who, ...o });
const mintV1 = (o: Omit<Parameters<typeof mintDelegationV1>[0], "actor" | "orgPriv" | "userPriv"> = {}) =>
  mintDelegationV1({ actor: ACTOR, orgPriv, userPriv, ...o });
/** The token a grant's `x-macaroon` header carries. */
const tokenOf = (g: { headers?: Record<string, string> } | undefined): string => g!.headers!["x-macaroon"]!;
/** What the gateway makes of it, v2 or Baklava. */
const check = (token: string, now?: Date) => gatewayCheck(token, orgPriv, now);
/** The gateway's refusals, by format: a layer taken off, a layer edited, one that ended. */
const REFUSED = {
  v2: { shortened: "invalid_proof", bare: "invalid_proof", edited: "invalid_block_signature", expired: "macaroon_expired" },
  Baklava: { shortened: "baklava_bad_signature", bare: "baklava_wrong_proof", edited: "baklava_bad_signature", expired: "baklava_expired" },
};
/** The v2 delegation strut lists with these layers. */
const remintV2 = (layers: DelegationLayer[]): string => mintDelegation({ ...who, same: layers }).macaroon;
/** A refusal with this code. */
const code = (c: string) => (err: unknown) => (err as { code?: unknown }).code === c;

/** A workspace stub: only what the hook reads (a workflow's run cap). */
const workspaceWith = (caps: Record<string, number | undefined>): WorkspaceStore =>
  ({
    getWorkflowMetadata: async (name: string) =>
      name in caps ? { active: "v1", versions: {}, ...(caps[name] != null ? { maxRunCostUsd: caps[name] } : {}) } : null,
  }) as unknown as WorkspaceStore;

const stepCtx = (over: Partial<LlmAuthContext> = {}): LlmAuthContext => ({
  kind: "step",
  provider: "anthropic",
  runId: "1700000000000",
  workflow: "digest",
  stepPath: "digest/loop#3/summarize",
  actor: ACTOR,
  principal: ACTOR,
  ...over,
});

const ENV = ["STRUT_RUN_MAX_COST_USD", "STRUT_MOTHERSHIP_REQUIRED", "STRUT_API_KEY", "STRUT_PEER_KEY"];

describe("mothership: names and caps", () => {
  it("stepAgentName: strips iteration suffixes and tool-call prefixes, never emits a slash", () => {
    assert.equal(stepAgentName("digest/loop#3/summarize"), "digest.loop.summarize");
    assert.equal(stepAgentName("wf/agent/003-llm"), "wf.agent.llm");
    assert.equal(stepAgentName("wf/agent/003-llm/foreach#12/inner"), "wf.agent.llm.foreach.inner");
    assert.equal(stepAgentName("my wf/st ep"), "my_wf.st_ep");
    // A single-step run (run_step, a verify check): the step's id is its type.
    assert.equal(stepAgentName("__run_step__/clip.shout"), "__run_step__.clip.shout");
    assert.equal(stepAgentName("__run_step__/agent/003-bash"), "__run_step__.agent.bash");
    for (const p of ["a/b/c", "a//b", "/a/", "weird name/x#1"]) assert.ok(!stepAgentName(p).includes("/"), p);
  });

  it("resolveRunCap: workflow override → env → default; anything non-positive is an error", () => {
    assert.equal(resolveRunCap(undefined, {}), 100);
    assert.equal(resolveRunCap(undefined, {}, 42), 42);
    assert.equal(resolveRunCap(undefined, { STRUT_RUN_MAX_COST_USD: "7.5" }), 7.5);
    assert.equal(resolveRunCap(3, { STRUT_RUN_MAX_COST_USD: "7.5" }), 3);
    assert.equal(resolveRunCap(undefined, { STRUT_RUN_MAX_COST_USD: "" }), 100, "an empty env var is absent, never zero");
    assert.throws(() => resolveRunCap(undefined, { STRUT_RUN_MAX_COST_USD: "0" }), /positive number/);
    assert.throws(() => resolveRunCap(undefined, { STRUT_RUN_MAX_COST_USD: "lots" }), /positive number/);
    assert.throws(() => resolveRunCap(0, {}), /positive number/);
    assert.throws(() => resolveRunCap(-1, {}), /positive number/);
  });

  it("checkDelegationMacaroon: copies out the format, the id, the earliest exp and the ceiling, in every format", async () => {
    for (const { v, mint } of FORMATS) {
      const d = mint({ ...who, ceiling: 50 });
      assert.deepEqual(await checkDelegationMacaroon(d.macaroon), { v, delegationId: d.delegationId, exp: d.exp, ceilingUsd: 50 });
    }
    const old = mintV1();
    assert.deepEqual(await checkDelegationMacaroon(old.macaroon), { v: 1, delegationId: old.delegationId, exp: old.exp, ceilingUsd: 10_000 });
  });

  it("checkDelegationMacaroon (v2): rejects an extended, wrong-agent, nameless, ceiling-less, proofless or expired delegation, and garbage", async () => {
    const base = mint();
    const edited = (edit: (t: Token) => void) => {
      const t = structuredClone(base.token);
      edit(t);
      return encodeToken(t);
    };
    const now = new Date().toISOString();
    const extended = attenuate(base.token, { run_id: "r", agent: "x", max_cost_usd: 1, iat: now, exp: base.exp, nonce: hex16() });
    await assert.rejects(() => checkDelegationMacaroon(encodeToken(extended)), /two blocks/);
    await assert.rejects(() => checkDelegationMacaroon(mint({ agent: "browser-agent" }).macaroon), /strut-agent/);
    await assert.rejects(() => checkDelegationMacaroon(edited((t) => delete t.blocks[0]!.caveats.user_id)), /user_id/);
    await assert.rejects(() => checkDelegationMacaroon(edited((t) => delete t.blocks[1]!.caveats.max_cost_usd)), /max_cost_usd/);
    await assert.rejects(() => checkDelegationMacaroon(edited((t) => (t.proof = bytesToHex(randomBytes(32))))), /proof/);
    await assert.rejects(() => checkDelegationMacaroon(edited((t) => (t.proof = "zz"))), /proof/);
    await assert.rejects(() => checkDelegationMacaroon(mint({ ttlMs: -1000 }).macaroon), /expired/);
    await assert.rejects(() => checkDelegationMacaroon("not-a-macaroon"), /does not decode/);
    await assert.rejects(() => checkDelegationMacaroon(Buffer.from('{"v":3}').toString("base64url")), /v=3/);
  });

  it("checkDelegationMacaroon (Baklava): rejects an extended, wrong-app, wrong-agent, nameless, ceiling-less or expired delegation, one strut cannot extend, and garbage", async () => {
    const d = mintBaklava();
    const rejects = (text: string, why: RegExp) => assert.rejects(() => checkDelegationMacaroon(text), why);
    const key = SecretKey.generate("ed25519");
    const { from, until } = d.token.grant.last;
    const extended = d.token.passOn({ nonce: newNonce(), from, until, holder: Signer.single(key.publicKey), proof: "carry", pass: 0, terms: { run_id: "r", agent: "x", max_usd_micros: 1 } }, key);
    await rejects(extended.toText(), /two layers/);
    await rejects(mintBaklava({ app: "payments" }).macaroon, /for the app "payments"/);
    await rejects(mintBaklava({ agent: "browser-agent" }).macaroon, /strut-agent/);
    await rejects(mintBaklava({ first: { user_id: undefined } }).macaroon, /user_id/);
    await rejects(mintBaklava({ first: { run_id: undefined } }).macaroon, /layer 1 must carry a run_id/);
    await rejects(mintBaklava({ second: { run_id: undefined } }).macaroon, /layer 2 must carry a run_id/);
    for (const cap of [undefined, 0, "5"]) await rejects(mintBaklava({ second: { max_usd_micros: cap } }).macaroon, /max_usd_micros/);
    await rejects(mintBaklava({ pass: 2 }).macaroon, /three more follow/);
    await rejects(mintBaklava({ alg: "p256" }).macaroon, /p256|alg/);
    await rejects(mintBaklava({ ttlMs: -1000 }).macaroon, /expired/);
    // The person's layer dropped, or another secret in it.
    await rejects(withLayers(d.macaroon, (l) => l.slice(0, 1)), /holder signs each action/);
    await rejects(withLayers(d.macaroon, ([a]) => [a, layersIn(mintBaklava().macaroon)[1]]), /not the last holder's key/);
    for (const garbage of ["bklv1_", "bklv1_zzz", `${d.macaroon}=`, d.macaroon.slice(0, -4)]) await rejects(garbage, /./);
    // The earlier of the two ends is the delegation's.
    const [org, person] = (await openDelegation(d.macaroon)).layers!;
    const soon = new Date(Date.parse(org!.exp) - 3600_000).toISOString();
    assert.equal((await checkDelegationMacaroon(mintBaklava({ same: [{ ...org!, exp: soon }, person!] }).macaroon)).exp, soon);
    assert.equal((await checkDelegationMacaroon(mintBaklava({ same: [org!, { ...person!, exp: soon }] }).macaroon)).exp, soon);
  });

  it("checkDelegationMacaroon (v1): rejects attenuated, wrong-agent, call-capped and ceiling-less macaroons", async () => {
    const base = mintV1();
    const link = v1.attenuate(v1.invocationSigBytes(base.m.invocation), { agents: [STRUT_AGENT], run_id: "r", max_cost_usd: 1, max_steps: 0, exp: base.exp, nonce: hex16() });
    await assert.rejects(() => checkDelegationMacaroon(v1.encodeMacaroon({ ...base.m, attenuations: [link] })), /no attenuations/);
    await assert.rejects(() => checkDelegationMacaroon(mintV1({ agents: ["browser-agent"] }).macaroon), /strut-agent/);
    await assert.rejects(() => checkDelegationMacaroon(mintV1({ maxSteps: 200 }).macaroon), /max_steps must be 0/);
    await assert.rejects(() => checkDelegationMacaroon(mintV1({ ceiling: 0 }).macaroon), /max_cost_usd/);
  });

  it("explainExhausted: a 402 naming the delegation is 'exhausted'; one naming the run is left alone", () => {
    const d = { delegationId: "dele-1" };
    const hit = explainExhausted({ message: "run dele-1 spent $10000.0100 of its $10000.00 cap", responseBody: '{"code":"run_cost_exceeded"}' }, d, ACTOR, 10_000);
    assert.match(hit!, /exhausted/);
    assert.match(hit!, new RegExp(ACTOR));
    assert.match(hit!, /re-authorize/);
    assert.equal(explainExhausted({ message: "run 1700000000000 spent $100.0000 of its $100.00 cap" }, d, ACTOR), undefined);
    assert.equal(explainExhausted(new Error("ECONNRESET"), d, ACTOR), undefined);
    assert.equal(explainExhausted(null, d, ACTOR), undefined);
  });
});

describe("mothership: the llmAuth hook", () => {
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
  });
  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const buildWith = async (o: { caps?: Record<string, number | undefined>; delegation?: Minted; runCapDefault?: number; now?: () => Date } = {}) => {
    const store = new MemorySecretStore();
    const ms = createMothership({ dataDir: "/nonexistent", store, runCapDefault: o.runCapDefault, now: o.now });
    ms.mount({ app: new Hono(), workspace: workspaceWith(o.caps ?? {}) });
    const d = o.delegation ?? mint();
    await ms.delegations.put(ACTOR, { macaroon: d.macaroon, delegationId: d.delegationId, apiKey: "vk-evan", baseUrl: "https://swarm.example:8181", exp: d.exp });
    return { ms, d };
  };

  for (const { name, v, mint: mintAs } of FORMATS) describe(name, () => {
    const mint = (o: { ceiling?: number; ttlMs?: number } = {}) => mintAs({ ...who, ...o });
    const build = (o: Parameters<typeof buildWith>[0] = {}) => buildWith({ delegation: mint(), ...o });

    it("a step call: the gateway URL, the virtual key, and a token the gateway takes with the STEP as the billed agent", async () => {
      const d = mint();
      const { ms } = await build({ caps: { digest: 5 }, delegation: d });
      const grant = (await ms.llmAuth(stepCtx()))!;
      assert.equal(grant.apiKey, "vk-evan");
      assert.equal(grant.baseUrl, "https://swarm.example:8181");
      assert.equal(grant.headers!["x-bf-dim-session-id"], "digest");
      assert.equal(grant.headers!["x-bf-dim-root-agent"], STRUT_AGENT);

      const claims = check(tokenOf(grant));
      assert.equal(claims.agent_name, "digest.loop.summarize");
      assert.equal(claims.run_id, "1700000000000");
      assert.equal(claims.user_id, ACTOR);
      assert.deepEqual(claims.lineage, [STRUT_AGENT, "digest.loop.summarize"]);
      // Four blocks, each capped at the gateway: the person's grant, strut's
      // delegation (the ceiling), the run (the workflow's maxRunCostUsd), and
      // the step (the run's id and cap again: one counter). No call-count cap.
      assert.deepEqual(
        claims.chain.map((l) => [l.run_id, l.max_cost_usd, l.max_steps]),
        [[(await openDelegation(d.macaroon)).layers![0]!.runId, 0, 0], [d.delegationId, 10_000, 0], ["1700000000000", 5, 0], ["1700000000000", 5, 0]],
      );
      assert.equal(claims.chain[2]!.agent, undefined, "the run's block is strut-agent's own");
      assert.equal(claims.chain[3]!.exp, claims.chain[2]!.exp);
    });

    it("the run link is shared by every step of a run and differs between runs", async () => {
      const { ms } = await build();
      const a = tokenOf(await ms.llmAuth(stepCtx({ stepPath: "digest/fetch" })));
      const b = tokenOf(await ms.llmAuth(stepCtx({ stepPath: "digest/summarize" })));
      const c = tokenOf(await ms.llmAuth(stepCtx({ runId: "1700000000001" })));
      assert.deepEqual(layersIn(a)[2], layersIn(b)[2], "same run → same run block");
      assert.notDeepEqual(layersIn(a)[3], layersIn(b)[3], "different step → different step block");
      assert.notDeepEqual(layersIn(a)[2], layersIn(c)[2], "different run → different run block");
      assert.equal(check(b).agent_name, "digest.summarize");
    });

    it("the cap resolves workflow → env → default; above the ceiling it is no error, and the ceiling's block still binds", async () => {
      const { ms } = await build({ caps: { capped: 2, uncapped: undefined }, runCapDefault: 25, delegation: mint({ ceiling: 50 }) });
      const caps = async (workflow: string, runId: string) =>
        check(tokenOf(await ms.llmAuth(stepCtx({ workflow, runId, stepPath: `${workflow}/s` })))).chain.map((l) => l.max_cost_usd);
      assert.equal((await caps("capped", "1"))[2], 2);
      assert.equal((await caps("uncapped", "2"))[2], 25);
      process.env["STRUT_RUN_MAX_COST_USD"] = "9";
      assert.equal((await caps("uncapped", "3"))[2], 9);
      assert.equal((await caps("capped", "4"))[2], 2, "the workflow's own cap wins over env");
      process.env["STRUT_RUN_MAX_COST_USD"] = "500";
      assert.deepEqual(await caps("uncapped", "5"), [0, 50, 500, 500], "the run says $500; the delegation's block stops it at $50");
      process.env["STRUT_RUN_MAX_COST_USD"] = "0";
      await assert.rejects(() => ms.llmAuth(stepCtx({ workflow: "uncapped", runId: "6", stepPath: "uncapped/s" })), /positive number/);
    });

    it("a run's own cap (a public run's, plans/paid-runs.md §7): the link carries the smaller of it and the workflow's", async () => {
      const { ms } = await build({ caps: { capped: 5, uncapped: undefined }, runCapDefault: 25 });
      const cap = async (workflow: string, runId: string, maxCostUsd?: number) =>
        check(tokenOf(await ms.llmAuth(stepCtx({ workflow, runId, stepPath: `${workflow}/s`, ...(maxCostUsd !== undefined ? { maxCostUsd } : {}) })))).chain[2]!.max_cost_usd;
      assert.equal(await cap("capped", "1", 3), 3, "the run's, below the workflow's");
      assert.equal(await cap("capped", "2", 8), 5, "the workflow's, below the run's");
      assert.equal(await cap("uncapped", "3", 0.5), 0.5, "the run's, below the default");
      assert.equal(await cap("uncapped", "4"), 25, "none: the workflow's as before");
      await assert.rejects(() => ms.llmAuth(stepCtx({ workflow: "capped", runId: "5", stepPath: "capped/s", maxCostUsd: 0 })), /positive number/);
    });

    it("a chain cannot be shortened back to its parent's or edited in place; it can only be extended", async () => {
      const { ms } = await build({ caps: { digest: 5 } });
      const t = tokenOf(await ms.llmAuth(stepCtx()));
      assert.doesNotThrow(() => check(t));
      // A step's holder drops its block to get the run's token back, or the
      // run's too to get strut's delegation: the secret is the step's key.
      for (const n of [3, 2]) assert.throws(() => check(withLayers(t, (l) => l.slice(0, n))), code(REFUSED[name].shortened), `${n} blocks`);
      assert.throws(() => check(withLayers(t, (l) => l.slice(0, 1))), code(REFUSED[name].bare));
      // Raising a cap in place breaks that block's signature.
      const raised = withLayers(t, (l) => {
        const says = l[2].caveats ?? l[2].terms;
        says[v === 2 ? "max_cost_usd" : "max_usd_micros"] *= 100;
        return l;
      });
      assert.throws(() => check(raised), code(REFUSED[name].edited));
    });

    it("links get shorter in the delegation's last hours (never outlive it)", async () => {
      const soon = mint({ ttlMs: 2 * 3600_000 });
      const { ms } = await build({ delegation: soon });
      const { chain } = check(tokenOf(await ms.llmAuth(stepCtx())));
      assert.equal(chain[2]!.exp, soon.exp, "the delegation's own exp string, verbatim");
    });

    it("a chat turn: billed as the assistant, one gateway run per turn, the chat as the session", async () => {
      const { ms } = await build({ runCapDefault: 12 });
      const grant = (await ms.llmAuth({ kind: "chat", provider: "openai", chatId: "chat-7", turn: 3, actor: ACTOR, principal: ACTOR }))!;
      const claims = check(tokenOf(grant));
      assert.equal(claims.agent_name, STRUT_ASSISTANT);
      assert.equal(claims.run_id, "chat-7.3");
      assert.deepEqual(claims.lineage, [STRUT_AGENT, STRUT_ASSISTANT]);
      assert.equal(claims.chain.length, 3, "one block off the delegation");
      assert.equal(claims.chain[2]!.max_cost_usd, 12);
      assert.equal(grant.headers!["x-bf-dim-session-id"], "chat-7");
    });

    it("no principal, or no delegation for it → undefined (direct provider keys); required mode makes both an error", async () => {
      const { ms } = await build();
      assert.equal(await ms.llmAuth(stepCtx({ principal: undefined, actor: undefined })), undefined);
      assert.equal(await ms.llmAuth(stepCtx({ principal: "stranger-1" })), undefined);
      process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
      await assert.rejects(() => ms.llmAuth(stepCtx({ principal: undefined })), /nobody to bill/);
      await assert.rejects(() => ms.llmAuth(stepCtx({ principal: "stranger-1" })), /no Mothership authorization on file for stranger-1/);
    });

    it("an expired delegation is an error that says to re-authorize, not a silent fallback", async () => {
      const { ms } = await build({ now: () => new Date(Date.now() + 61 * 86_400_000) });
      await assert.rejects(() => ms.llmAuth(stepCtx()), /expired .* re-authorize from hive/);
    });

    it("a re-pushed delegation replaces a cached run link (the old chain would no longer verify)", async () => {
      const { ms } = await build();
      const before = tokenOf(await ms.llmAuth(stepCtx()));
      const fresh = mint();
      await ms.delegations.put(ACTOR, { macaroon: fresh.macaroon, delegationId: fresh.delegationId, apiKey: "vk-2", baseUrl: "https://g", exp: fresh.exp });
      const after = tokenOf(await ms.llmAuth(stepCtx()));
      assert.equal(check(after).chain[1]!.run_id, fresh.delegationId);
      assert.notDeepEqual(layersIn(after)[2], layersIn(before)[2]);
    });

    it("the grant's explainError maps only the delegation's own 402", async () => {
      const { ms, d } = await build();
      const grant = (await ms.llmAuth(stepCtx()))!;
      assert.match(grant.explainError!({ message: `run ${d.delegationId} spent $10000.0000 of its $10000.00 cap` })!, /exhausted/);
      assert.equal(grant.explainError!({ message: "run 1700000000000 spent $5.0000 of its $5.00 cap" }), undefined);
    });
  });

  it("v2: a step's holder can append to its token, under every cap above it", async () => {
    const { ms } = await buildWith({ caps: { digest: 5 } });
    const t = decodeToken(tokenOf(await ms.llmAuth(stepCtx())));
    const sub = check(encodeToken(attenuate(t, { run_id: "sub", agent: "sub-agent", max_cost_usd: 1, iat: new Date().toISOString(), exp: t.blocks[3]!.caveats.exp, nonce: hex16() })));
    assert.equal(sub.agent_name, "sub-agent");
    assert.deepEqual(sub.chain.map((l) => l.max_cost_usd), [0, 10_000, 5, 5, 1]);
  });

  // ── Baklava: exactly what each layer says ──

  /** A layer without what is random in it, which is checked here. */
  const said = (l: any) => {
    const { nonce, holder, sigs, ...rest } = l;
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(holder.alg, "ed25519");
    assert.equal(sigs.length, 1);
    return rest;
  };
  const HOUR = 3600;
  /** A clock in the middle of a second: a layer's times are whole ones, rounded down. */
  const sec = Math.floor(Date.now() / 1000);
  const midSecond = () => new Date(sec * 1000 + 900);

  it("Baklava: a run's layer passes on one less than the delegation's and names no agent; a step's passes on nothing", async () => {
    const d = mintBaklava();
    const { ms } = await buildWith({ caps: { digest: 5 }, delegation: d, now: midSecond });
    const token = tokenOf(await ms.llmAuth(stepCtx()));
    const layers = layersIn(token);
    assert.deepEqual(layers.slice(0, 2), layersIn(d.macaroon), "the delegation's two, as the host made them");
    const until = sec + 8 * HOUR;
    assert.deepEqual(layers.slice(2).map(said), [
      { from: sec, until, proof: "carry", pass: 13, terms: { run_id: "1700000000000", max_usd_micros: 5_000_000 } },
      { from: sec, until, proof: "carry", pass: 0, terms: { run_id: "1700000000000", agent: "digest.loop.summarize", max_usd_micros: 5_000_000 } },
    ]);
    assert.equal(new Set(layers.map((l) => l.nonce)).size, 4, "a nonce of its own for each");
    assert.equal(new Set(layers.map((l) => l.holder.key)).size, 4, "a key of its own for each");
    check(token, midSecond());
    // The step hands nothing on.
    const key = SecretKey.generate("ed25519");
    assert.throws(
      () => BaklavaToken.parse(token).passOn({ nonce: newNonce(), from: sec, until, holder: Signer.single(key.publicKey), proof: "carry", pass: 0, terms: { run_id: "sub", max_usd_micros: 1 } }, key),
      code("not_allowed_to_pass"),
    );
    assert.throws(() => check(token, new Date(until * 1000)), code("baklava_expired"));
  });

  it("Baklava: a chat turn is one layer that passes on nothing", async () => {
    const { ms } = await buildWith({ runCapDefault: 12, delegation: mintBaklava(), now: midSecond });
    const token = tokenOf(await ms.llmAuth({ kind: "chat", provider: "openai", chatId: "chat-7", turn: 3, actor: ACTOR, principal: ACTOR }));
    assert.deepEqual(layersIn(token).slice(2).map(said), [
      { from: sec, until: sec + 8 * HOUR, proof: "carry", pass: 0, terms: { run_id: "chat-7.3", agent: STRUT_ASSISTANT, max_usd_micros: 12_000_000 } },
    ]);
    check(token, midSecond());
  });

  it("Baklava: a step nested so deep that its name is over 256 characters is billed as the first 256, and the gateway takes it; v2 keeps the whole name", async () => {
    const path = (length: number) => `digest/${"loop#3/".repeat(40)}`.padEnd(length + 40 * 2, "x");
    const billed = async (d: Minted, stepPath: string) => {
      const { ms } = await buildWith({ delegation: d });
      return check(tokenOf(await ms.llmAuth(stepCtx({ stepPath })))).agent_name;
    };
    for (const length of [256, 257, 2000]) {
      const whole = stepAgentName(path(length));
      assert.equal(whole.length, length);
      assert.equal(await billed(mintBaklava(), path(length)), whole.slice(0, 256));
      assert.equal(await billed(mint(), path(length)), whole);
    }
  });

  it("Baklava: the names strut makes itself are ones the gateway takes: a run's, a chat turn's, a step's from any path", async () => {
    const { ms } = await buildWith({ delegation: mintBaklava() });
    const runId = generateRunId();
    const step = check(tokenOf(await ms.llmAuth(stepCtx({ runId, stepPath: "Zoë's flow \u{1F389}/loop#2/003-a b" }))));
    assert.deepEqual([step.run_id, step.agent_name], [runId, "Zo__s_flow___.loop.a_b"]);
    const chatId = generateChatId();
    for (const id of [chatId, "new"]) {
      assert.equal(check(tokenOf(await ms.llmAuth({ kind: "chat", provider: "openai", chatId: id, turn: 0, principal: ACTOR }))).run_id, `${id}.0`);
    }
  });

  it("Baklava: a run id reads percent-encoded where the gateway takes no such character, and one too long fails before any call; v2 has it as it is", async () => {
    const stepRun = (runId: string) => stepCtx({ runId });
    const cases: Array<[string, LlmAuthContext, string]> = [
      ["app-summary:acme/crm.3", { kind: "chat", provider: "openai", chatId: "app-summary:acme/crm", turn: 3, principal: ACTOR }, "app-summary:acme%2Fcrm.3"],
      ["follow-up:app/acme/crm/7/ci", stepRun("follow-up:app/acme/crm/7/ci"), "follow-up:app%2Facme%2Fcrm%2F7%2Fci"],
      ["my run/Zoë \u{1F389}\n", stepRun("my run/Zoë \u{1F389}\n"), "my%20run%2FZo%C3%AB%20%F0%9F%8E%89%0A"],
      ["100%/%2F", stepRun("100%/%2F"), "100%%2F%2F"],
      ["r".repeat(256), stepRun("r".repeat(256)), "r".repeat(256)],
    ];
    const v2 = await buildWith({ delegation: mint() });
    const v3 = await buildWith({ delegation: mintBaklava() });
    for (const [id, ctx, said] of cases) {
      assert.equal(check(tokenOf(await v3.ms.llmAuth(ctx))).run_id, said);
      assert.equal(check(tokenOf(await v2.ms.llmAuth(ctx))).run_id, id);
    }
    // Half of a surrogate pair is no character: it reads as U+FFFD.
    assert.equal(check(tokenOf(await v3.ms.llmAuth(stepRun("a\uD83Cb")))).run_id, "a%EF%BF%BDb");

    for (const [id, length] of [["r".repeat(257), 257], [" ".repeat(86), 258]] as const) {
      await assert.rejects(() => v3.ms.llmAuth(stepRun(id)), new RegExp(`the run id is too long for the gateway: ${length} characters once encoded, and the limit is 256`));
      assert.equal(check(tokenOf(await v2.ms.llmAuth(stepRun(id)))).run_id, id);
    }
  });

  it("Baklava: a cap is rounded down to a millionth of a dollar; one under that makes no token, never one without a cap", async () => {
    const { ms } = await buildWith({ caps: { digest: undefined }, runCapDefault: 25, delegation: mintBaklava() });
    const cap = async (runId: string, maxCostUsd: number) => layersIn(tokenOf(await ms.llmAuth(stepCtx({ runId, maxCostUsd })))).slice(2).map((l) => l.terms.max_usd_micros);
    assert.deepEqual(await cap("1", 1.2345678), [1_234_567, 1_234_567]);
    assert.deepEqual(await cap("2", 0.000001), [1, 1]);
    await assert.rejects(() => cap("3", 0.0000009), /at least a millionth of a dollar, got 9e-7/);
    await assert.rejects(() => cap("4", 0), /positive number/);
    process.env["STRUT_RUN_MAX_COST_USD"] = "1e12";
    const all = check(tokenOf(await ms.llmAuth(stepCtx({ runId: "5" }))));
    assert.equal(all.chain[2]!.max_cost_usd, Number.MAX_SAFE_INTEGER / 1e6, "more than a layer can say is the most it can");
  });

  it("a delegation the host moves to the other format while a run is going: the run's next call is in the new one, on the same counters", async () => {
    const mintOf = { v2: mint, Baklava: mintBaklava };
    for (const [from, to] of [["v2", "Baklava"], ["Baklava", "v2"]] as const) {
      const { ms } = await buildWith({ caps: { digest: 5 }, delegation: mintOf[from]() });
      const before = tokenOf(await ms.llmAuth(stepCtx({ stepPath: "digest/fetch" })));
      // The same delegation, as the host mints it from what strut lists.
      const layers = (await ms.delegations.list())[0]!.layers!;
      const moved = to === "Baklava" ? mintBaklava({ same: layers }).macaroon : remintV2(layers);
      await ms.delegations.put(ACTOR, { ...(await checkDelegationMacaroon(moved)), macaroon: moved, apiKey: "vk-evan", baseUrl: "https://swarm.example:8181" });
      const isBaklava = (t: string) => t.startsWith("bklv1_");
      assert.equal(isBaklava(before), from === "Baklava");

      const next = tokenOf(await ms.llmAuth(stepCtx({ stepPath: "digest/summarize" })));
      const chat = tokenOf(await ms.llmAuth({ kind: "chat", provider: "openai", chatId: "c", turn: 1, actor: ACTOR, principal: ACTOR }));
      for (const t of [next, chat]) assert.equal(isBaklava(t), to === "Baklava", `${from} → ${to}`);
      check(chat);
      const counted = (t: string) => check(t).chain.map((l) => [l.run_id, l.max_cost_usd]);
      assert.deepEqual(counted(next), counted(before), "the same run ids and caps: the same counters");
      assert.equal(check(next).agent_name, "digest.summarize");
      const again = tokenOf(await ms.llmAuth(stepCtx({ stepPath: "digest/post" })));
      assert.deepEqual(layersIn(again)[2], layersIn(next)[2], "linked again once, not for every step");
    }
  });

  // ── v1 (gatekey 0.x): a delegation Hive minted, for stakgraph's gateway on the swarms ──

  it("v1: a step call is the run's and the step's HMAC links, max_steps 0 and the lineage restated, the step billed", async () => {
    const d = mintV1();
    const { ms } = await buildWith({ caps: { digest: 5 }, delegation: d });
    const header = (await ms.llmAuth(stepCtx()))!.headers!["x-macaroon"]!;
    const claims = v1.verify(header, policyV1, new Date());
    assert.equal(claims.agent_name, "digest.loop.summarize");
    assert.equal(claims.run_id, "1700000000000");
    assert.equal(claims.user_id, ACTOR);
    assert.equal(claims.effective_caveats.max_cost_usd, 5);
    assert.equal(claims.effective_caveats.max_steps, 0);
    assert.deepEqual(claims.effective_caveats.agents, [STRUT_AGENT, "digest.loop.summarize"]);
    const m = v1.decodeMacaroon(header);
    assert.equal(m.invocation.run_id, d.delegationId);
    assert.deepEqual(m.attenuations.map((a) => [a.caveats.agents, a.caveats.run_id, a.caveats.max_cost_usd]), [
      [[STRUT_AGENT], "1700000000000", 5],
      [[STRUT_AGENT, "digest.loop.summarize"], "1700000000000", 5],
    ]);
    // The run link is shared by the run's steps.
    const next = v1.decodeMacaroon((await ms.llmAuth(stepCtx({ stepPath: "digest/fetch" })))!.headers!["x-macaroon"]!);
    assert.equal(next.attenuations[0]!.hmac, m.attenuations[0]!.hmac);
    assert.notEqual(next.attenuations[1]!.hmac, m.attenuations[1]!.hmac);
  });

  it("v1: a widened link is what the gateway rejects: more money, a dropped ancestor, a call cap, a longer life", async () => {
    const { ms } = await buildWith({ caps: { digest: 5 }, delegation: mintV1() });
    const good = v1.decodeMacaroon((await ms.llmAuth(stepCtx()))!.headers!["x-macaroon"]!);
    const run = good.attenuations[0]!;
    const widen = (caveats: Partial<v1.Attenuation["caveats"]>) => {
      const link = v1.attenuate(v1.attenuationSigBytes(run), { ...good.attenuations[1]!.caveats, nonce: hex16(), ...caveats });
      return () => v1.verify({ ...good, attenuations: [run, link] }, policyV1, new Date());
    };
    assert.throws(widen({ max_cost_usd: 6 }), /attenuation_widened|max_cost_usd/);
    assert.throws(widen({ agents: ["digest.loop.summarize"] }), /dropped parent entry/);
    assert.throws(widen({ max_steps: 1 }), /max_steps/);
    assert.throws(widen({ exp: new Date(Date.now() + 61 * 86_400_000).toISOString() }), /exp/);
    assert.equal(v1.verify(good, policyV1, new Date()).effective_caveats.max_cost_usd, 5);
  });

  it("v1: a cap above the ceiling fails before any call, naming both (the gateway would refuse the link)", async () => {
    const { ms } = await buildWith({ caps: { uncapped: undefined }, delegation: mintV1({ ceiling: 50 }) });
    process.env["STRUT_RUN_MAX_COST_USD"] = "500";
    await assert.rejects(() => ms.llmAuth(stepCtx({ workflow: "uncapped", runId: "5", stepPath: "uncapped/s" })), /cap \$500 exceeds the delegation ceiling \$50/);
    await assert.rejects(() => ms.llmAuth({ kind: "chat", provider: "openai", chatId: "c", actor: ACTOR, principal: ACTOR }), /exceeds the delegation ceiling/);
  });

  it("v1: a chat turn is one link off the invocation, billed as the assistant", async () => {
    const { ms } = await buildWith({ runCapDefault: 12, delegation: mintV1() });
    const grant = (await ms.llmAuth({ kind: "chat", provider: "openai", chatId: "chat-7", turn: 3, actor: ACTOR, principal: ACTOR }))!;
    const claims = v1.verify(grant.headers!["x-macaroon"]!, policyV1, new Date());
    assert.equal(claims.agent_name, STRUT_ASSISTANT);
    assert.equal(claims.run_id, "chat-7.3");
    assert.deepEqual(claims.effective_caveats.agents, [STRUT_AGENT, STRUT_ASSISTANT]);
    assert.equal(claims.effective_caveats.max_cost_usd, 12);
  });

  it("the grant's explainError says in plain words that a model the person's key refuses is not enabled here", async () => {
    const { ms } = await buildWith();
    const grant = (await ms.llmAuth(stepCtx()))!;
    // Bifrost governance's refusal, as the AI SDK carries it: in the message,
    // or only in the response body.
    assert.equal(grant.explainError!({ message: "Model 'claude-opus-5-5' is not allowed" }), "claude-opus-5-5 is not enabled on this server: ask an admin");
    assert.equal(
      grant.explainError!({ message: "Forbidden", responseBody: JSON.stringify({ error: { message: "Provider 'xai' is not allowed" } }) }),
      "xai is not enabled on this server: ask an admin",
    );
  });

  it("a provider the gateway lacks: the grant allows a direct call unless required, and then says what to add", async () => {
    const { ms } = await buildWith();
    assert.equal((await ms.llmAuth(stepCtx()))!.direct, true);
    process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
    const grant = (await ms.llmAuth({ ...stepCtx(), provider: "numes" }))!;
    assert.equal(grant.direct, false);
    assert.equal(
      grant.explainError!({ message: "Bad Request", responseBody: JSON.stringify({ error: { message: "could not auto resolve a provider for the request" } }) }),
      "numes is not set up on this deployment's LLM gateway: ask an admin to add it as a custom provider",
    );
    assert.equal(explainUnrouted(new Error("nope"), "numes"), undefined);
  });

  it("explainRefused: the gateway's model and provider refusals only", () => {
    assert.equal(explainRefused({ message: "Model 'openrouter/moonshotai/kimi-k3' is not allowed" }), "openrouter/moonshotai/kimi-k3 is not enabled on this server: ask an admin");
    assert.equal(explainRefused({ message: "MCP tool 'bash' is not allowed" }), undefined);
    assert.equal(explainRefused({ message: "connection to private IP 10.0.0.1 is not allowed" }), undefined);
    assert.equal(explainRefused(new Error("nope")), undefined);
    assert.equal(explainRefused(null), undefined);
  });
});

describe("mothership: routes and the delegation file", () => {
  let dir: string;
  let saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    dir = join(tmpdir(), `strut-mothership-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  /** What a delegation's two layers say of themselves, read off its text. */
  const layersSaid = (text: string): DelegationLayer[] => {
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    return layersIn(text).map((l) =>
      l.caveats
        ? { runId: l.caveats.run_id, nonce: l.caveats.nonce, iat: l.caveats.iat, exp: l.caveats.exp }
        : { runId: l.terms.run_id, nonce: l.nonce, iat: iso(l.from), exp: iso(l.until) },
    );
  };

  const boot = async (o: { serveUi?: boolean } = {}) => {
    const ms = createMothership({ dataDir: dir });
    const strut = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      serveUi: o.serveUi ?? false,
      enableChat: false,
      scheduler: false,
      llmAuth: ms.llmAuth,
    });
    ms.mount(strut);
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await strut.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    return { ms, strut, call };
  };

  for (const { name, v, mint } of FORMATS) it(`${name}: PUT / GET / DELETE a delegation; the file is invisible to the secrets boundary and the Secrets list`, async () => {
    const { strut, call } = await boot();
    const d = mint(who);
    assert.deepEqual((await call("GET", "/llm/mothership")).json, { enabled: true, delegations: ["v1", "v2", "baklava"] });
    assert.deepEqual((await call("GET", "/llm/delegations")).json, []);

    const put = await call("PUT", `/llm/delegations/${encodeURIComponent(ACTOR)}`, { macaroon: d.macaroon, apiKey: "vk-evan", baseUrl: "https://swarm.example:8181/" });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.deepEqual(put.json, { actor: ACTOR, exp: d.exp, delegationId: d.delegationId, v });
    // The org's layer, then the person's, as the token says them; nothing else of it.
    const layers = layersSaid(d.macaroon);
    assert.equal(layers[1]!.runId, d.delegationId);
    assert.deepEqual((await call("GET", "/llm/delegations")).json, [{ actor: ACTOR, exp: d.exp, delegationId: d.delegationId, v, layers }]);

    // Never on the services bag, never in the Secrets list, and its own file.
    const secrets = (strut.services as { secrets: { get(n: string): Promise<string | undefined> } }).secrets;
    assert.equal(await secrets.get(`D_${Buffer.from(ACTOR).toString("hex")}`), undefined);
    assert.deepEqual((await call("GET", "/secrets")).json, { secrets: [] });
    assert.deepEqual(await strut.secretStore.list(), []);
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(join(dir, "mothership.json"), "utf-8");
    assert.ok(!raw.includes("vk-evan") && !raw.includes(d.macaroon), "encrypted at rest");

    const gone = await call("DELETE", `/llm/delegations/${encodeURIComponent(ACTOR)}`);
    assert.equal(gone.status, 200);
    assert.equal((await call("DELETE", `/llm/delegations/${encodeURIComponent(ACTOR)}`)).status, 404);
    assert.deepEqual((await call("GET", "/llm/delegations")).json, []);
  });

  it("GET reports each delegation's version, so the host can re-mint a v1 one: a record from before v2 is v1", async () => {
    const { ms, call } = await boot();
    const old = mintV1();
    const put = await call("PUT", `/llm/delegations/hive-user`, { macaroon: old.macaroon, apiKey: "k", baseUrl: "https://g" });
    assert.deepEqual(put.json, { actor: "hive-user", exp: old.exp, delegationId: old.delegationId, v: 1 });
    await ms.delegations.put("older", { macaroon: old.macaroon, delegationId: old.delegationId, apiKey: "k", baseUrl: "https://g", exp: old.exp });
    const list = (await call("GET", "/llm/delegations")).json as Array<{ actor: string; v: number }>;
    assert.deepEqual(list.map((d) => [d.actor, d.v]).sort(), [["hive-user", 1], ["older", 1]]);
  });

  it("GET shows the layers to the deployment key alone: a peer's key or a person's token reads the rest, no credential nothing", async () => {
    const { call } = await boot();
    const d = mintBaklava();
    await call("PUT", `/llm/delegations/${ACTOR}`, { macaroon: d.macaroon, apiKey: "k", baseUrl: "https://g" });
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    const list = (key?: string) => call("GET", "/llm/delegations", undefined, key ? { authorization: `Bearer ${key}` } : {});
    const rest = { actor: ACTOR, exp: d.exp, delegationId: d.delegationId, v: 3 };
    assert.deepEqual((await list("deploy-key")).json, [{ ...rest, layers: layersSaid(d.macaroon) }]);
    for (const key of ["peer-key", personToken("ada", 60_000)!.token]) {
      assert.deepEqual(await list(key), { status: 200, json: [rest] });
    }
    assert.equal((await list()).status, 401);
  });

  it("GET with an entry that cannot be read: it is listed without layers, and the others as always; v1 has none", async () => {
    const { ms, call } = await boot();
    const good = mintBaklava();
    const rest = { delegationId: "x", apiKey: "k", baseUrl: "https://g", exp: good.exp };
    await ms.delegations.put("broken-3", { ...rest, v: 3, macaroon: `${good.macaroon.slice(0, -9)}` });
    await ms.delegations.put("broken-2", { ...rest, v: 2, macaroon: "zzz" });
    await ms.delegations.put("broken-none", { ...rest, v: 3 } as never);
    await ms.delegations.put("old", { ...rest, v: 1, macaroon: mintV1().macaroon });
    await ms.delegations.put("two", { ...rest, v: 2, macaroon: mint().macaroon });
    await ms.delegations.put("three", { ...rest, v: 3, macaroon: good.macaroon });
    const got = await call("GET", "/llm/delegations");
    assert.equal(got.status, 200);
    const list = got.json as Array<{ actor: string; v: number; layers?: DelegationLayer[] }>;
    assert.deepEqual(list.map((d) => [d.actor, d.v, "layers" in d]).sort(), [
      ["broken-2", 2, false],
      ["broken-3", 3, false],
      ["broken-none", 3, false],
      ["old", 1, false],
      ["three", 3, true],
      ["two", 2, true],
    ]);
    assert.deepEqual(list.find((d) => d.actor === "three")!.layers, layersSaid(good.macaroon));
  });

  it("a delegation moved from v2 to Baklava and back, by what GET says of it, is the same one all along", async () => {
    const { call } = await boot();
    const put = async (macaroon: string) => (await call("PUT", `/llm/delegations/${ACTOR}`, { macaroon, apiKey: "k", baseUrl: "https://g" })).json;
    const listed = async () => (await call("GET", "/llm/delegations")).json[0] as { v: number; delegationId: string; exp: string; layers: DelegationLayer[] };
    // Baklava's times are whole seconds: what v2 had past one is dropped.
    const whole = (l: DelegationLayer) => ({ ...l, iat: `${l.iat.slice(0, 19)}.000Z`, exp: `${l.exp.slice(0, 19)}.000Z` });
    const d = mint();
    await put(d.macaroon);
    const first = await listed();
    assert.equal((await put(mintBaklava({ same: first.layers }).macaroon)).v, 3);
    const moved = await listed();
    assert.deepEqual([moved.v, moved.delegationId, moved.layers], [3, d.delegationId, first.layers.map(whole)]);
    assert.equal((await put(remintV2(moved.layers))).v, 2);
    assert.deepEqual(await listed(), { ...moved, v: 2 });
  });

  it("no answer and no log line holds a token, its secret or a key, for a good delegation or a refused one", async () => {
    const said: string[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of Object.keys(real) as Array<keyof typeof real>) console[k] = (...a: unknown[]) => void said.push(a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 9 }))).join(" "));
    const hidden: string[] = ["vk-evan"];
    try {
      const { ms, call } = await boot();
      const put = async (macaroon: string) => {
        const res = await call("PUT", `/llm/delegations/${ACTOR}`, { macaroon, apiKey: "vk-evan", baseUrl: "https://g" });
        said.push(JSON.stringify(res.json));
        return res.status;
      };
      for (const { v, mint } of FORMATS) {
        const good = mint(who).macaroon;
        const secret = v === 2 ? decodeToken(good).proof : (JSON.parse(Buffer.from(good.slice(6), "base64url").toString("utf8")).secret as string);
        assert.match(secret, /^[0-9a-f]{64}$/);
        hidden.push(good.slice(40, 90), secret);
        assert.equal(await put(good), 200);
        said.push(JSON.stringify((await call("GET", "/llm/delegations")).json));
        const grant = await ms.llmAuth(stepCtx({ workflow: undefined }));
        hidden.push(tokenOf(grant).slice(-90));
        const refused = [good.slice(0, -5), withLayers(good, (l) => l.slice(0, 1))];
        if (v === 3) refused.push(`${good}=`, withLayers(good, ([a]) => [a, layersIn(mintBaklava().macaroon)[1]]), withLayers(good, (l) => [l[0], { ...l[1], pass: 15 }]));
        for (const [i, bad] of refused.entries()) assert.equal(await put(bad), 400, `v${v}, ${i}`);
      }
      said.push(JSON.stringify((await call("GET", "/llm/mothership")).json));
    } finally {
      Object.assign(console, real);
    }
    assert.ok(said.length > 10, "the answers and the request log");
    // Nor any piece of one.
    for (const [i, h] of hidden.entries())
      for (let at = 0; at + Math.min(16, h.length) <= h.length; at++) assert.ok(!said.some((line) => line.includes(h.slice(at, at + 16))), `secret ${i}`);
  });

  it("PUT rejects the wrong kind of token, a missing key, a bad URL — and needs the deployment key when one is set", async () => {
    const { call } = await boot();
    const d = mint();
    const put = (body: unknown, headers?: Record<string, string>) => call("PUT", `/llm/delegations/${ACTOR}`, body, headers);
    assert.equal((await put({ macaroon: mintV1({ maxSteps: 40 }).macaroon, apiKey: "k", baseUrl: "https://g" })).status, 400);
    assert.equal((await put({ macaroon: mint({ agent: "other" }).macaroon, apiKey: "k", baseUrl: "https://g" })).status, 400);
    assert.equal((await put({ macaroon: mint({ ttlMs: -1000 }).macaroon, apiKey: "k", baseUrl: "https://g" })).status, 400);
    for (const bad of [mintBaklava({ agent: "other" }), mintBaklava({ app: "other" }), mintBaklava({ ttlMs: -1000 })]) {
      assert.equal((await put({ macaroon: bad.macaroon, apiKey: "k", baseUrl: "https://g" })).status, 400);
    }
    assert.equal((await put({ macaroon: d.macaroon, baseUrl: "https://g" })).status, 400);
    assert.equal((await put({ macaroon: d.macaroon, apiKey: "k", baseUrl: "swarm:8181" })).status, 400);
    assert.equal((await put({ macaroon: "zzz", apiKey: "k", baseUrl: "https://g" })).status, 400);
    assert.equal((await put({ macaroon: d.macaroon, apiKey: "k", baseUrl: "https://g" })).status, 200);

    process.env["STRUT_API_KEY"] = "deploy-key";
    assert.equal((await put({ macaroon: d.macaroon, apiKey: "k", baseUrl: "https://g" })).status, 401);
    assert.equal((await call("GET", "/llm/delegations")).status, 401);
    assert.equal((await put({ macaroon: d.macaroon, apiKey: "k", baseUrl: "https://g" }, { authorization: "Bearer deploy-key" })).status, 200);
  });

  it("the routes stay reachable behind the UI's catch-all (mounted after construction)", async () => {
    const { call } = await boot({ serveUi: true });
    assert.equal((await call("GET", "/llm/mothership")).json.enabled, true);
    assert.equal((await call("GET", "/llm/delegations")).status, 200);
    assert.equal((await call("GET", "/llm/nope")).status, 404);
  });
});

// ── Grants: model calls for a machine outside strut (stakwork/pods PLAN.md §3.2) ──

describe("mothership: grants for a machine outside strut", () => {
  const GRANT_ENV = [...ENV, "STRUT_GRANT_MAX_COST_USD", "STRUT_MOTHERSHIP_GRANTS_TOKEN"];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(GRANT_ENV.map((k) => [k, process.env[k]]));
    for (const k of GRANT_ENV) delete process.env[k];
  });
  afterEach(() => {
    for (const k of GRANT_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const URL = "http://stadeum-ui:3000/api/mothership/keys";
  type HostCall = { method: string; url: string; headers: Record<string, string>; body?: any };
  /** stadeum-ui's endpoint, faked: a key per POST, joined as `<virtual key>.<macaroon>`; DELETE removes one. */
  const fakeHost = (answer?: (c: HostCall) => Response | undefined) => {
    const calls: HostCall[] = [];
    const keys = new Set<string>();
    let made = 0;
    const fetch = (async (url: string, init: RequestInit) => {
      const c: HostCall = { method: init.method!, url, headers: init.headers as Record<string, string>, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) };
      calls.push(c);
      const custom = answer?.(c);
      if (custom) return custom;
      if (c.method === "POST") {
        const id = `pk-${++made}`;
        keys.add(id);
        return Response.json({ id, key: `sk-bf-vk${made}.${c.body.macaroon}`, address: "https://mothership.box.example/", expires_at: c.body.expires_at });
      }
      return keys.delete(decodeURIComponent(url.slice(URL.length + 1))) ? Response.json({ ok: true }) : Response.json({ error: "no such key" }, { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls, keys };
  };

  const build = async (o: { delegation?: Minted; now?: () => Date; answer?: (c: HostCall) => Response | undefined } = {}) => {
    const host = fakeHost(o.answer);
    const ms = createMothership({ dataDir: "/nonexistent", store: new MemorySecretStore(), grantsUrl: `${URL}/`, fetch: host.fetch, now: o.now });
    const d = o.delegation ?? mint();
    await ms.delegations.put(ACTOR, { macaroon: d.macaroon, delegationId: d.delegationId, apiKey: "vk-evan", baseUrl: "https://swarm.example:8181", exp: d.exp });
    return { ms, d, host, grants: ms.grants! };
  };

  for (const { name, mint: mintAs } of FORMATS) describe(name, () => {
    const mint = (o: { ceiling?: number; ttlMs?: number } = {}) => mintAs({ ...who, ...o });

    it("a grant: the host is asked with the deployment key and the person; the env is the standard variables; the token is capped, expiring and billed as the grant", async () => {
      process.env["STRUT_API_KEY"] = "deploy-key";
      const { grants, host } = await build({ delegation: mint() });
      const before = Date.now();
      const g = (await grants.forPrincipal!(ACTOR).grant({ name: "pod hive", hours: 2 }))!;
      const call = host.calls[0]!;
      assert.equal(g.id, "pk-1");
      const key = `sk-bf-vk1.${call.body.macaroon}`;
      assert.deepEqual(g.env, {
        OPENAI_BASE_URL: "https://mothership.box.example/openai/v1",
        OPENAI_API_KEY: key,
        ANTHROPIC_BASE_URL: "https://mothership.box.example/anthropic",
        ANTHROPIC_API_KEY: key,
        GOOGLE_GEMINI_BASE_URL: "https://mothership.box.example/genai",
        GEMINI_API_KEY: key,
      });
      assert.equal(call.method, "POST");
      assert.equal(call.url, URL);
      assert.equal(call.headers["authorization"], "Bearer deploy-key");
      assert.equal(call.headers["x-strut-actor"], ACTOR);
      assert.deepEqual(Object.keys(call.body).sort(), ["expires_at", "macaroon", "max_cost_usd", "name"]);
      assert.equal(call.body.name, "pod_hive", "the name the gateway bills, as the host takes it: [A-Za-z0-9._-]{1,64}");
      assert.equal(call.body.max_cost_usd, 1000, "the default cap, sent so the host can hold the key to it too");
      assert.equal(call.body.expires_at, g.expiresAt);
      const exp = Date.parse(g.expiresAt);
      assert.ok(exp >= before + 2 * 3600_000 && exp <= Date.now() + 2 * 3600_000, g.expiresAt);

      const claims = check(call.body.macaroon);
      assert.equal(claims.user_id, ACTOR);
      assert.equal(claims.agent_name, "pod_hive", "billed as the grant's name");
      assert.deepEqual(claims.lineage, [STRUT_AGENT, "pod_hive"]);
      assert.match(claims.run_id, /^grant-[0-9a-f]+$/);
      assert.deepEqual(claims.chain.map((l) => l.max_cost_usd), [0, 10_000, 1000], "one block off the delegation: no run's cap above it");
      assert.equal(claims.chain[2]!.max_steps, 0);
      assert.throws(() => check(call.body.macaroon, new Date(exp + 1000)), code(REFUSED[name].expired));
      // The pod cannot drop the grant's block to spend under the person's delegation.
      assert.throws(() => check(withLayers(call.body.macaroon, (l) => l.slice(0, 2))), code(REFUSED[name].shortened));

      const again = (await grants.forPrincipal!(ACTOR).grant({ name: "pod hive", hours: 2 }))!;
      assert.equal(again.id, "pk-2");
      assert.notEqual(check(host.calls[1]!.body.macaroon).run_id, claims.run_id, "each grant is capped apart");
    });

    it("the cap: STRUT_GRANT_MAX_COST_USD, else $1000, lowered to the delegation's ceiling, never zero", async () => {
      const { grants, host } = await build({ delegation: mint({ ceiling: 50 }) });
      const mine = grants.forPrincipal!(ACTOR);
      const capOf = (i: number) => {
        const c = host.calls[i]!;
        assert.equal(check(c.body.macaroon).chain[2]!.max_cost_usd, c.body.max_cost_usd, "the link and the key carry the same cap");
        return c.body.max_cost_usd;
      };
      process.env["STRUT_GRANT_MAX_COST_USD"] = "2.5";
      await mine.grant({ name: "pod", hours: 1 });
      assert.equal(capOf(0), 2.5);
      process.env["STRUT_GRANT_MAX_COST_USD"] = "";
      await mine.grant({ name: "pod", hours: 1 });
      assert.equal(capOf(1), 50, "the $1000 default, lowered to a $50 ceiling: a grant all the same");
      process.env["STRUT_GRANT_MAX_COST_USD"] = "500";
      await mine.grant({ name: "pod", hours: 1 });
      assert.equal(capOf(2), 50, "a setting above the ceiling is lowered too");
      process.env["STRUT_GRANT_MAX_COST_USD"] = "0";
      await assert.rejects(() => mine.grant({ name: "pod", hours: 1 }), /positive number/);
      process.env["STRUT_GRANT_MAX_COST_USD"] = "lots";
      await assert.rejects(() => mine.grant({ name: "pod", hours: 1 }), /positive number/);
      assert.equal(host.calls.length, 3, "nothing asked of the host for a grant that fails here");
    });

    it("hours past the person's authorization: the grant ends with it", async () => {
      const soon = mint({ ttlMs: 2 * 3600_000 });
      const { grants, host } = await build({ delegation: soon });
      const g = (await grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 24 }))!;
      assert.equal(g.expiresAt, soon.exp, "the parent's own exp string, verbatim");
      assert.equal(check(host.calls[0]!.body.macaroon).chain[2]!.exp, soon.exp);
    });
  });

  it("Baklava: a grant is one layer that passes on nothing and ends with the grant; a cap under a millionth of a dollar asks the host for nothing", async () => {
    const { grants, host } = await build({ delegation: mintBaklava() });
    const g = (await grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 24 }))!;
    const layers = layersIn(host.calls[0]!.body.macaroon);
    assert.equal(layers.length, 3);
    const { proof, pass, until, terms } = layers[2];
    assert.deepEqual({ proof, pass, until }, { proof: "carry", pass: 0, until: Math.floor(Date.parse(g.expiresAt) / 1000) });
    assert.match(terms.run_id, /^grant-[0-9a-f]{32}$/);
    assert.deepEqual({ ...terms, run_id: "" }, { run_id: "", agent: "pod", max_usd_micros: 1_000_000_000 });
    await grants.forPrincipal!(ACTOR).grant({ name: `pod für/${"x".repeat(300)}`, hours: 1 });
    assert.equal(check(host.calls[1]!.body.macaroon).agent_name, `pod_f_r.${"x".repeat(56)}`, "any name becomes one the gateway takes");
    process.env["STRUT_GRANT_MAX_COST_USD"] = "0.0000001";
    await assert.rejects(() => grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 1 }), /at least a millionth of a dollar/);
    assert.equal(host.calls.length, 2);
  });

  it("v1: one HMAC link off the invocation, capped and billed as the grant (the host holds the key to the cap)", async () => {
    const { grants, host } = await build({ delegation: mintV1({ ceiling: 50 }) });
    await grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 1 });
    const claims = v1.verify(host.calls[0]!.body.macaroon, policyV1, new Date());
    assert.equal(claims.agent_name, "pod");
    assert.deepEqual(claims.effective_caveats.agents, [STRUT_AGENT, "pod"]);
    assert.equal(claims.effective_caveats.max_cost_usd, 50, "lowered to the ceiling: v1's gateway refuses a wider link");
    assert.equal(host.calls[0]!.body.max_cost_usd, 50);
    assert.equal(v1.decodeMacaroon(host.calls[0]!.body.macaroon).attenuations.length, 1);
  });

  it("no principal, or no delegation for it: null and the host never asked; required mode makes both an error; an expired one is always an error", async () => {
    const { grants, host } = await build();
    assert.equal(await grants.grant({ name: "pod", hours: 1 }), null, "the unbound capability bills nobody");
    assert.equal(await grants.forPrincipal!("stranger-1").grant({ name: "pod", hours: 1 }), null);
    process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
    await assert.rejects(() => grants.grant({ name: "pod", hours: 1 }), /this grant has nobody to bill/);
    await assert.rejects(() => grants.forPrincipal!("stranger-1").grant({ name: "pod", hours: 1 }), /no Mothership authorization on file for stranger-1/);
    assert.equal(host.calls.length, 0);

    const late = await build({ now: () => new Date(Date.now() + 61 * 86_400_000) });
    await assert.rejects(() => late.grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 1 }), /expired .* re-authorize/);
  });

  it("a bad request, a refusing host or an answer without a key: an error, never a grant", async () => {
    const { grants } = await build({ answer: (c) => (c.body?.name === "refused" ? Response.json({ error: "no customer for evan" }, { status: 403 }) : c.body?.name === "odd" ? Response.json({ id: "pk-x" }) : undefined) });
    const mine = grants.forPrincipal!(ACTOR);
    await assert.rejects(() => mine.grant({ name: "", hours: 1 }), /name/);
    await assert.rejects(() => mine.grant({ name: "pod", hours: 0 }), /hours/);
    await assert.rejects(() => mine.grant({ name: "pod", hours: Number.NaN }), /hours/);
    await assert.rejects(() => mine.grant({ name: "pod", hours: 25 }), /at most 24/);
    await assert.rejects(() => mine.grant({ name: "refused", hours: 1 }), /no grant for evan-cmx123: .* answered 403 .*no customer/);
    await assert.rejects(() => mine.grant({ name: "odd", hours: 1 }), /without an id, a key and an address/);
  });

  it("revoke: the host deletes the key, with the deployment key and no person (a job's sweep has none); one already gone is fine", async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    const { grants, host } = await build({ answer: (c) => (c.method === "DELETE" && c.url.endsWith("/pk-broken") ? new Response("boom", { status: 500 }) : undefined) });
    const g = (await grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 1 }))!;
    assert.ok(host.keys.has(g.id));
    await grants.revoke(g.id);
    const del = host.calls[1]!;
    assert.equal(del.method, "DELETE");
    assert.equal(del.url, `${URL}/pk-1`);
    assert.equal(del.headers["authorization"], "Bearer deploy-key");
    assert.equal(del.headers["x-strut-actor"], undefined);
    assert.equal(host.keys.size, 0);
    await grants.revoke(g.id);
    await assert.rejects(() => grants.revoke("pk-broken"), /could not revoke grant pk-broken: .* answered 500 boom/);
    await assert.rejects(() => grants.revoke(""), /id/);
  });

  it("a grants token of its own: the host is asked with it, never the deployment key", async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_MOTHERSHIP_GRANTS_TOKEN"] = "grants-key";
    const { grants, host } = await build();
    const g = (await grants.forPrincipal!(ACTOR).grant({ name: "pod", hours: 1 }))!;
    await grants.revoke(g.id);
    assert.deepEqual(host.calls.map((c) => c.headers["authorization"]), ["Bearer grants-key", "Bearer grants-key"]);
  });

  it("no grants URL: no grants (the bag gets no llm)", () => {
    assert.equal(createMothership({ dataDir: "/nonexistent", store: new MemorySecretStore() }).grants, undefined);
  });

  it("in a run: ctx.services.llm is billed to the run's principal; a run with none gets null; a public run gets no llm", async () => {
    const { grants, host } = await build();
    const claim = defineStep({
      type: "claim",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext<StrutCapabilities>) {
        const llm = ctx.services.llm;
        if (!llm) return { llm: false };
        const g = await llm.grant({ name: "pod", hours: 1 });
        return { llm: true, id: g?.id ?? null, names: g ? Object.keys(g.env).sort() : [] };
      },
    });
    const registry = { claim } as unknown as StepRegistry;
    const wf = flow("job", { input: z.object({}), steps: [step("claim", "claim", {})] });
    const services = { http: async () => ({}), secrets: { get: async () => undefined }, llm: grants } as unknown as StrutCapabilities;

    const asEvan = await runWorkflow(wf, {}, registry, { services, actor: ACTOR, principal: ACTOR });
    assert.deepEqual(asEvan.output, { llm: true, id: "pk-1", names: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"] });
    assert.equal(host.calls[0]!.headers["x-strut-actor"], ACTOR);
    assert.deepEqual((await runWorkflow(wf, {}, registry, { services })).output, { llm: true, id: null, names: [] });
    assert.deepEqual((await runWorkflow(wf, {}, registry, { services, principal: ACTOR, origin: "public" })).output, { llm: false });
    assert.equal(host.calls.length, 1);
    assert.equal(services.llm, grants, "the shared bag is unchanged");
  });
});
