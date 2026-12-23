// What a host mints for one person. v2 (Stadeum, gatekey 1.x): the org's
// block 0 grants the person, the person's block 1 hands strut-agent a
// ceiling, and the proof is strut's key. Baklava (Stadeum, to replace v2): the
// same two layers in its own format. v1 (Hive, gatekey 0.x): an
// org-signed user authorization + a user-signed standing invocation, no
// attenuations. Used by mothership.test.ts, job-budget.test.ts,
// public-runs.test.ts, packages/run-cap.test.ts and scripts/gateway-smoke.ts
// (stakgraph's gateway: v1).
import { randomBytes, randomUUID } from "node:crypto";
import { Grant, newNonce, SecretKey, Signer, Token as BaklavaToken, type Alg, type JsonObject } from "@stakwork/baklava";
import { attenuate, bytesToHex, encodeToken, keyPair, signRoot, type Token } from "gatekey";
import {
  ed25519PublicKey,
  encodeMacaroon,
  signInvocation,
  signUserAuthorizationSingle,
  type Attenuation,
  type Macaroon,
} from "gatekey-v1";
import { STRUT_AGENT, type DelegationLayer } from "../mothership.js";

export interface MintOptions {
  actor: string;
  /** A secp256k1 scalar: the org's key. */
  orgPriv: Uint8Array;
  /** An Ed25519 seed: the person's key. */
  userPriv: Uint8Array;
  ceiling?: number;
  ttlMs?: number;
}

const hex16 = () => randomBytes(16).toString("hex");
const times = (ttlMs = 60 * 86_400_000) => {
  const now = new Date();
  return { iat: now.toISOString(), exp: new Date(now.getTime() + ttlMs).toISOString() };
};

export function mintDelegation(o: MintOptions & { agent?: string; same?: DelegationLayer[] }) {
  const said = times(o.ttlMs);
  const [first, second] = [`ua_${randomUUID()}`, randomUUID()].map((id, i) => {
    const { runId: run_id, nonce, iat, exp } = o.same?.[i] ?? { runId: id, nonce: hex16(), ...said };
    return { run_id, nonce, iat, exp };
  }) as [{ run_id: string; nonce: string; iat: string; exp: string }, { run_id: string; nonce: string; iat: string; exp: string }];
  const person = keyPair("ed25519", o.userPriv);
  const grant = signRoot(
    "org_test",
    { ...first, user_id: o.actor, agents: [STRUT_AGENT] },
    person.pub,
    { alg: "ecdsa-secp256k1-sha256", priv: o.orgPriv },
  );
  const token: Token = attenuate(
    { v: 2, org_id: "org_test", blocks: [grant], proof: bytesToHex(person.priv) },
    { ...second, agent: o.agent ?? STRUT_AGENT, max_cost_usd: o.ceiling ?? 10_000 },
  );
  return { macaroon: encodeToken(token), delegationId: second.run_id, exp: second.exp, token };
}

export interface MintBaklavaOptions extends MintOptions {
  agent?: string;
  app?: string;
  /** Layer 2's: how many more layers may follow. */
  pass?: number;
  /** The kind of strut's key. */
  alg?: Alg;
  /** Terms put over each layer's; `undefined` takes one out. */
  first?: Record<string, unknown>;
  second?: Record<string, unknown>;
  /** Mint this delegation, as strut lists it, and not a new one. */
  same?: DelegationLayer[];
}

/** Layer 1, the org to the person; layer 2, the person to strut (auth/baklava/README.md in stakwork/mothership). */
export function mintDelegationBaklava(o: MintBaklavaOptions) {
  const now = Math.floor(Date.now() / 1000);
  const until = Math.floor((Date.now() + (o.ttlMs ?? 60 * 86_400_000)) / 1000);
  const of = (i: 0 | 1, runId: string) => {
    const l = o.same?.[i];
    return l
      ? { runId: l.runId, nonce: l.nonce, from: Math.floor(Date.parse(l.iat) / 1000), until: Math.floor(Date.parse(l.exp) / 1000) }
      : { runId, nonce: newNonce(), from: Math.min(now, until - 60), until };
  };
  const [a, b] = [of(0, `ua_${randomUUID()}`), of(1, randomUUID())];
  const terms = (base: JsonObject, over?: Record<string, unknown>) =>
    Object.fromEntries(Object.entries({ ...base, ...over }).filter(([, v]) => v !== undefined)) as JsonObject;
  const person = new SecretKey("ed25519", o.userPriv);
  const grant = Grant.first("org_test", o.app ?? "mothership", {
    nonce: a.nonce, from: a.from, until: a.until, proof: "sign", pass: 15,
    holder: Signer.single(person.publicKey),
    terms: terms({ run_id: a.runId, user_id: o.actor, agents: [STRUT_AGENT] }, o.first),
  });
  grant.add(new SecretKey("secp256k1", o.orgPriv).sign(grant.message));
  const strut = SecretKey.generate(o.alg ?? "ed25519");
  const own = grant.passOn({
    nonce: b.nonce, from: b.from, until: b.until, proof: "carry", pass: o.pass ?? 14,
    holder: Signer.single(strut.publicKey),
    terms: terms({ run_id: b.runId, agent: o.agent ?? STRUT_AGENT, max_usd_micros: Math.floor((o.ceiling ?? 10_000) * 1e6) }, o.second),
  });
  own.add(person.sign(own.message));
  const token = BaklavaToken.make(own, strut);
  return { macaroon: token.toText(), delegationId: b.runId, exp: new Date(Math.min(a.until, b.until) * 1000).toISOString(), token };
}

/** The formats Stadeum's gateway takes: a test that runs over them says both behave the same. */
export const FORMATS = [
  { name: "v2", v: 2, mint: mintDelegation },
  { name: "Baklava", v: 3, mint: mintDelegationBaklava },
] as const;

export function mintDelegationV1(o: MintOptions & { maxSteps?: number; agents?: string[]; attenuations?: Attenuation[] }) {
  const { iat, exp } = times(o.ttlMs);
  const agents = o.agents ?? [STRUT_AGENT];
  const delegationId = randomUUID();
  const ua = signUserAuthorizationSingle(
    { user_id: o.actor, user_pubkey: { alg: "ed25519", key: bytesToHex(ed25519PublicKey(o.userPriv)) }, agents, iat, exp, nonce: hex16() },
    o.orgPriv,
  );
  const inv = signInvocation(
    { agents, run_id: delegationId, max_cost_usd: o.ceiling ?? 10_000, max_steps: o.maxSteps ?? 0, iat, exp, nonce: hex16() },
    o.userPriv,
  );
  const m: Macaroon = { v: 1, org_id: "org_test", user_authorization: ua, invocation: inv, attenuations: o.attenuations ?? [] };
  return { macaroon: encodeMacaroon(m), delegationId, exp, m };
}
