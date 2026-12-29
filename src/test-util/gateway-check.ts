// A token strut built, checked as Stadeum's gateway checks it (up to what it
// asks Redis), in both formats it takes. v2: gatekey's verifier. Baklava: its
// own Verifier with the gateway's rules, which are auth/baklava/app.ts in
// stakwork/mothership. What the layers say comes out the same for both, so one
// test body serves both.
import { AppSaysNo, asWhole, PublicKey, Refusal, Revoked, Signer, Trust, Verifier, type App, type Json, type Terms } from "@stakwork/baklava";
import { bytesToHex, decodeToken, ecdsaPublicKey, encodeToken, verify } from "gatekey";

export interface CheckedLayer {
  run_id: string;
  agent?: string;
  /** 0: none. */
  max_cost_usd: number;
  max_steps: number;
  exp: string;
}

export interface Checked {
  user_id: string;
  /** The last layer's run and agent: what is billed. */
  run_id: string;
  agent_name: string;
  lineage: string[];
  chain: CheckedLayer[];
}

/** What the gateway refuses one with. */
export class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const PREFIX = "bklv1_";

export function gatewayCheck(text: string, orgPriv: Uint8Array, now = new Date()): Checked {
  const org = bytesToHex(ecdsaPublicKey(orgPriv));
  if (text.startsWith(PREFIX)) return checkBaklava(text, org, Math.floor(now.getTime() / 1000));
  const c = verify(text, { type: "single", key: { alg: "ecdsa-secp256k1-sha256", key: org } }, now);
  const { blocks } = decodeToken(text);
  return {
    user_id: c.user_id,
    run_id: c.run_id,
    agent_name: c.agent_name,
    lineage: c.lineage,
    chain: c.chain.map((l, i) => {
      const { agent, exp } = blocks[i]!.caveats;
      return { run_id: l.run_id, ...(agent !== undefined ? { agent } : {}), max_cost_usd: l.max_cost_usd, max_steps: l.max_steps, exp };
    }),
  };
}

// ── The gateway's Baklava app ──────────────────────────────────────────────

interface LayerTerms {
  run_id: string;
  user_id?: string;
  agent?: string;
  agents?: string[];
  max_usd_micros?: number;
  max_steps?: number;
}

/** A name: 1 to 256 printable ASCII characters, no space and no `/`. */
const LABEL = /^[!-.0-~]{1,256}$/;
const label = (v: Json) => (typeof v === "string" && LABEL.test(v) ? v : undefined);
const labels = (v: Json) => (Array.isArray(v) && v.length > 0 && v.every((one) => label(one)) ? (v as string[]) : undefined);
const above0 = (v: Json) => asWhole(v) || undefined;

const app: App<LayerTerms, null> = {
  rules: { name: "mothership", algs: ["ed25519", "secp256k1"], types: {}, listBytes: 0 },
  terms(t: Terms): LayerTerms {
    const run_id = t.take("run_id", label);
    // `realms` is a term too: strut makes none, so here one is refused.
    const rest = {
      user_id: t.take("user_id", label),
      agent: t.take("agent", label),
      agents: t.take("agents", labels),
      max_usd_micros: t.take("max_usd_micros", above0),
      max_steps: t.take("max_steps", above0),
    };
    if (run_id === undefined) throw new Refusal("malformed", "a layer has a run_id");
    return { run_id, ...rest };
  },
  ask() {
    throw new AppSaysNo("this app takes no actions");
  },
  judge: () => true,
};

function checkBaklava(text: string, orgKey: string, now: number): Checked {
  try {
    const org = Signer.single(new PublicKey("secp256k1", orgKey));
    const verifier = new Verifier(app, Trust.first("org_test", org, org), ["mothership"]);
    const { layers } = verifier.token(text, null, now, new Revoked("org_test")).stack;
    layers.forEach(({ terms }, i) => {
      const allowed = layers[i - 1]?.terms.agents;
      if ((i === 0) !== (terms.user_id !== undefined)) throw new Refusal("malformed", "the first layer has a user_id, and no other");
      if (i === 0 && terms.run_id.includes(":")) throw new Refused("macaroon_malformed", "the first run_id has a colon");
      if (allowed && !allowed.includes(terms.agent ?? "")) throw new Refused("agent_not_permitted", `layer ${i + 1}`);
    });
    const lineage = layers.flatMap(({ terms }) => (terms.agent !== undefined ? [terms.agent] : []));
    return {
      user_id: layers[0]!.terms.user_id!,
      run_id: layers.at(-1)!.terms.run_id,
      agent_name: lineage.at(-1) ?? "",
      lineage,
      chain: layers.map(({ terms, until }) => ({
        run_id: terms.run_id,
        ...(terms.agent !== undefined ? { agent: terms.agent } : {}),
        max_cost_usd: (terms.max_usd_micros ?? 0) / 1e6,
        max_steps: terms.max_steps ?? 0,
        exp: new Date(until * 1000).toISOString(),
      })),
    };
  } catch (err) {
    if (err instanceof Refusal) throw new Refused(`baklava_${err.code}`, err.message);
    throw err;
  }
}

// ── What is written in a token, to compare or to tamper with ───────────────

/** A token's layers as they are in it, signatures and all. */
export function layersIn(text: string): any[] {
  return text.startsWith(PREFIX) ? readBaklava(text).grant.layers : decodeToken(text).blocks;
}

/** The token with its layers changed and its secret as it was: what a holder can make without another's key. */
export function withLayers(text: string, edit: (layers: any[]) => any[]): string {
  if (text.startsWith(PREFIX)) {
    const t = readBaklava(text);
    t.grant.layers = edit(t.grant.layers);
    return PREFIX + Buffer.from(JSON.stringify(t)).toString("base64url");
  }
  const t = structuredClone(decodeToken(text));
  return encodeToken({ ...t, blocks: edit(t.blocks) });
}

function readBaklava(text: string): { grant: { layers: any[] }; secret: string } {
  return JSON.parse(Buffer.from(text.slice(PREFIX.length), "base64url").toString("utf8"));
}
