/**
 * Self-serve web-to-Peel upgrade, account linking, reconciliation, and
 * linked-account keysend payouts (Item 1: backend-upgrade-and-link).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { inviteToken, upgradeOf, upgradeToken } from "../auth.js";
import { FakePayer, FakeWallet } from "./fake-wallet.js";
import { lightningCapability, LightningError } from "./lightning.js";
import { INVITE_SATS_MAX } from "./ledger.js";
import { NO_INVITES, type InviteStatus, type WalletInvite } from "./payer.js";
import { ORPHAN_AFTER_MS, PEEL_INVITE_ADDRESS_PREFIX, PEEL_INVITE_PENDING, PEEL_INVITE_STALE_MS, createPayouts, peelInviteCodeOf } from "./payouts.js";
import { MemoryLedgerStore } from "./ledger-memory.js";
import { SqliteLedgerStore } from "./ledger-sqlite.js";
import { DatabaseSync } from "node:sqlite";
import { KEYSEND_STALE_MS, createWithdrawals } from "./withdrawals.js";
import {
  computeUpgradeSats,
  PEEL_INVITE_FEE_MSAT,
  PEEL_INVITE_FEE_SATS,
  peelUpgradeCancelMessage,
  peelUpgradeMessage,
  upgradeAppUrl,
} from "./peel-upgrade.js";
import { WALLET_ENV } from "./settings.js";
import { lnSign, p256Key, p256Sign, setEnv } from "../test-util/public-door.js";

const KEY = "peel-upgrade-test-key";
const json = { "content-type": "application/json" };
const keyed = { authorization: `Bearer ${KEY}`, ...json };
const CLEARED = [...WALLET_ENV, "STRUT_RATE_URL", "STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"];
const RATE = { usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" };
const T0 = Date.parse("2026-12-23T12:00:00Z");
const HOUR = 3_600_000;
const ON = { on: true, minSats: 2_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 };
const APP_NAME = "strut/earnings";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** FakePayer extended with in-memory Sphinx daemon invite routes. */
class InviteFakePayer extends FakePayer {
  readonly made: WalletInvite[] = [];
  failNextInvite: Error | null = null;
  noInvitesRoute = false;
  cancelRefusesAsUsed = false;
  cancelDelayMs = 0;

  override invite = async ({ sats }: { sats: number }): Promise<WalletInvite> => {
    if (this.noInvitesRoute) throw new LightningError("wallet_refused", "daemon has no POST /invite", NO_INVITES);
    if (this.failNextInvite) {
      const err = this.failNextInvite;
      this.failNextInvite = null;
      throw err;
    }
    const code = randomBytes(16).toString("hex");
    const inv: WalletInvite = {
      code,
      link: `sphinx.chat://?action=i&d=test-invite-${code}&c=0`,
      sats,
      status: "ready",
      createdAt: new Date(T0).toISOString(),
    };
    this.made.push(inv);
    return { ...inv };
  };

  override invites = async (): Promise<WalletInvite[]> => {
    if (this.noInvitesRoute) throw new LightningError("wallet_refused", "daemon has no GET /invites", NO_INVITES);
    return this.made.map((i) => ({ ...i }));
  };

  override cancelInvite = async ({ code }: { code: string }): Promise<{ code: string; status: InviteStatus }> => {
    if (this.noInvitesRoute) throw new LightningError("wallet_refused", "daemon has no POST /invite/:code/cancel", NO_INVITES);
    if (this.cancelDelayMs > 0) await new Promise((r) => setTimeout(r, this.cancelDelayMs));
    const inv = this.made.find((i) => i.code === code);
    if (!inv) throw new LightningError("wallet_refused", `unknown invite ${code}`, "not_found");
    if (this.cancelRefusesAsUsed) {
      inv.status = "used";
      throw new LightningError("wallet_refused", "invite already used", "not_cancellable");
    }
    if (inv.status === "ready") inv.status = "cancelled";
    return { code, status: inv.status };
  };

  setInviteStatus(code: string, status: InviteStatus) {
    const inv = this.made.find((i) => i.code === code);
    if (inv) inv.status = status;
  }
}

describe("peel-upgrade unit helpers", () => {
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_SECRET_KEY: undefined });
  });
  afterEach(() => restoreEnv());

  it("upgradeToken signs and verifies { fromActor, code, exp } and is isolated from inviteToken", () => {
    const exp = Date.now() + 60_000;
    const tok = upgradeToken("p256:02abcd", "inv-123", exp);
    assert.ok(tok && tok.startsWith("strut-upgrade."));
    assert.deepEqual(upgradeOf(tok), { fromActor: "p256:02abcd", code: "inv-123", exp });
    assert.equal(upgradeOf(tok, exp + 1), undefined, "expired token is rejected");
    assert.equal(upgradeOf(`${tok}x`), undefined, "tampered token is rejected");
    const invTok = inviteToken("inv-123", APP_NAME, exp)!;
    assert.equal(upgradeOf(invTok), undefined, "inviteToken cannot pass as upgradeToken");
  });

  it("formats upgrade signing messages, payout address prefix, and host-level upgrade_token URL", () => {
    assert.equal(peelUpgradeMessage("ch1", "book-scanner", 5_000_000), "strut-peel-upgrade:ch1:book-scanner:5000000");
    assert.equal(peelUpgradeCancelMessage("ch2", "code99"), "strut-peel-upgrade-cancel:ch2:code99");
    assert.equal(peelInviteCodeOf(`${PEEL_INVITE_ADDRESS_PREFIX}abc123`), "abc123");
    assert.equal(peelInviteCodeOf("lnbc1..."), undefined);

    const url = new URL(upgradeAppUrl("https://box.example", "book-scanner", "strut-upgrade.tok"));
    assert.equal(url.searchParams.get("app"), "book-scanner");
    assert.equal(url.searchParams.get("upgrade_token"), "strut-upgrade.tok");
    assert.equal(url.searchParams.get("input"), null, "upgrade_token sits on the host query string, not inside input=");
  });

  it("computeUpgradeSats enforces minSats, deducts mixer fee, and caps at INVITE_SATS_MAX", () => {
    const caps = { workerLeftMsat: 1_000_000_000, serverLeftMsat: 10_000_000_000, minSats: 2_000 };
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 1_999_000 }), 0);
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 2_009_000 }), 0);
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 2_010_000 }), 2_000);
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 5_000_000 }), 4_990);
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 150_000_000 }), INVITE_SATS_MAX);
    assert.equal(computeUpgradeSats({ ...caps, withdrawableMsat: 50_000_000, workerLeftMsat: 10_000_000 }), 10_000);
  });
});

describe("web-to-Peel upgrade & account linking integration", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let wallet: FakeWallet;
  let payer: InviteFakePayer;
  let now: number;

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-peel-upgrade-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    restoreEnv = setEnv({ ...Object.fromEntries(CLEARED.map((k) => [k, undefined])), STRUT_API_KEY: KEY });
    now = T0;
    wallet = new FakeWallet({ startMsat: 500_000_000 });
    payer = new InviteFakePayer();
    payer.wallet = wallet;
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      autoResume: false,
      services: { lightning: lightningCapability(wallet) } as never,
      payments: { rate: async () => RATE, payer, now: () => now },
    });
    await (await strut.ledger()).deposit({ msat: 500_000_000, paymentHash: "seed", at: T0 - HOUR });
    const view = await req("/public-view", {
      method: "PUT",
      headers: keyed,
      body: JSON.stringify({
        apps: [{ name: APP_NAME }],
        visitors: { signIn: ["key", "sphinx"] },
      }),
    });
    assert.equal(view.status, 200, await view.clone().text());
    const on = await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify(ON) });
    assert.equal(on.status, 200, await on.clone().text());
  });

  afterEach(async () => {
    await strut.close();
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
  });

  const earned = async (msat: number, worker: string) => {
    const lease = randomUUID();
    await (await strut.ledger()).pay({ lease, task: `t-${lease}`, worker, type: "scan", msat, at: now - HOUR, releases: now });
  };

  const balanceOf = async (worker: string) => (await strut.ledger()).payeeBalance(worker, { now });

  const challenge = async () => ((await (await req("/visitors/challenge")).json()) as { challenge: string }).challenge;

  const browserSignIn = async (msat = 5_000_000) => {
    const key = await p256Key();
    const c = await challenge();
    const res = await req("/visitors/session", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ challenge: c, method: "key", ...(await p256Sign(key, c)) }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const { actor, token } = (await res.json()) as { actor: string; token: string };
    if (msat > 0) await earned(msat, actor);
    return { key, actor, token };
  };

  const sphinxSignInWith = async (priv: Uint8Array, extra: { upgradeToken?: string; name?: string } = {}) => {
    const pub = hex(secp256k1.getPublicKey(priv, true));
    const address = `${pub}_03${"ab".repeat(32)}_1099511627776`;
    const c = await challenge();
    const res = await req("/visitors/session", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        challenge: c,
        method: "sphinx",
        key: pub,
        sig: hex(lnSign(priv, c)),
        address,
        ...extra,
      }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any>, pub, address };
  };

  const postUpgrade = async (
    who: { key: CryptoKeyPair; token?: string },
    o: { app?: string; msat: number; challenge?: string; signer?: CryptoKeyPair; signApp?: string; signMsat?: number },
  ) => {
    const c = o.challenge ?? (await challenge());
    const app = o.app ?? APP_NAME;
    const signed = await p256Sign(o.signer ?? who.key, peelUpgradeMessage(c, o.signApp ?? app, o.signMsat ?? o.msat));
    const res = await req("/visitors/upgrade-to-peel", {
      method: "POST",
      headers: { ...json, ...(who.token ? { authorization: `Bearer ${who.token}` } : {}) },
      body: JSON.stringify({ challenge: c, ...signed, app, msat: o.msat }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const deleteUpgrade = async (
    who: { key: CryptoKeyPair; token?: string },
    o: { code: string; challenge?: string; signer?: CryptoKeyPair; signCode?: string },
  ) => {
    const c = o.challenge ?? (await challenge());
    const signed = await p256Sign(o.signer ?? who.key, peelUpgradeCancelMessage(c, o.signCode ?? o.code));
    const res = await req("/visitors/upgrade-to-peel", {
      method: "DELETE",
      headers: { ...json, ...(who.token ? { authorization: `Bearer ${who.token}` } : {}) },
      body: JSON.stringify({ challenge: c, ...signed, code: o.code }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** Extract the `upgrade_token` query parameter from a `/public/join#…&a=<appUrl>` link. */
  const tokenFromJoinLink = (link: string): string => {
    const hash = new URL(link).hash.slice(1);
    const a = new URLSearchParams(hash).get("a");
    assert.ok(a, `join link missing a=: ${link}`);
    const tok = new URL(a).searchParams.get("upgrade_token");
    assert.ok(tok, `app URL missing upgrade_token: ${a}`);
    return tok;
  };

  it("GET /visitors/upgrade-to-peel reports availability, minSats, cap at INVITE_SATS_MAX, and refuses unauthenticated", async () => {
    const unauth = await req("/visitors/upgrade-to-peel");
    assert.equal(unauth.status, 401);

    // Under minSats (2,000)
    const poor = await browserSignIn(1_500_000);
    const sPoor = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${poor.token}` } })).json()) as Record<string, any>;
    assert.equal(sPoor.available, true);
    assert.equal(sPoor.eligible, false);
    assert.equal(sPoor.minSats, 2_000);
    assert.equal(sPoor.feeSats, PEEL_INVITE_FEE_SATS);
    assert.equal(sPoor.transferSats, 0);

    // Eligible (5,000 sats -> 4,990 sats net + 10 sats fee)
    const ok = await browserSignIn(5_000_000);
    const sOk = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${ok.token}` } })).json()) as Record<string, any>;
    assert.equal(sOk.available, true);
    assert.equal(sOk.eligible, true);
    assert.equal(sOk.transferSats, 4_990);
    assert.equal(sOk.transferMsat, 4_990_000);
    assert.equal(sOk.chargedMsat, 5_000_000);
    assert.equal(sOk.remainingMsat, 0);

    // Excess over INVITE_SATS_MAX (150,000 sats -> 100,000 sats invite + 10 sats fee, 49,990 sats stay)
    const rich = await browserSignIn(150_000_000);
    const sRich = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${rich.token}` } })).json()) as Record<string, any>;
    assert.equal(sRich.eligible, true);
    assert.equal(sRich.transferSats, INVITE_SATS_MAX);
    assert.equal(sRich.chargedMsat, (INVITE_SATS_MAX + PEEL_INVITE_FEE_SATS) * 1000);
    assert.equal(sRich.remainingMsat, 49_990_000);

    // Sphinx visitor cannot upgrade
    const sph = await sphinxSignInWith(secp256k1.utils.randomPrivateKey());
    assert.equal(sph.status, 200);
    const sSph = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${sph.body.token}` } })).json()) as Record<string, any>;
    assert.equal(sSph.available, false);
    assert.equal(sSph.why, "not_browser_key");

    // Payouts turned off
    await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify({ ...ON, on: false }) });
    const sOff = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${ok.token}` } })).json()) as Record<string, any>;
    assert.equal(sOff.available, false);
    assert.equal(sOff.why, "off");
  });

  it("POST /visitors/upgrade-to-peel requires valid P-256 signature, reserves balance, is idempotent, and refunds on daemon failure", async () => {
    const w = await browserSignIn(5_000_000);
    const otherKey = await p256Key();

    // Missing session, wrong key, tampered msat -> 401
    assert.equal((await postUpgrade({ key: w.key }, { msat: 4_990_000 })).status, 401);
    assert.equal((await postUpgrade(w, { msat: 4_990_000, signer: otherKey })).status, 401);
    assert.equal((await postUpgrade(w, { msat: 4_990_000, signMsat: 3_000_000 })).status, 401);

    // Daemon failure immediately refunds the reserve
    payer.failNextInvite = new LightningError("wallet_unavailable", "daemon offline");
    const failed = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(failed.status, 502);
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 5_000_000, "reserve refunded on daemon error");

    // Happy path
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.existing, false);
    assert.equal(created.body.sats, 4_990);
    assert.equal(created.body.feeMsat, PEEL_INVITE_FEE_MSAT);
    assert.equal(created.body.chargedMsat, 5_000_000);
    assert.ok(typeof created.body.link === "string" && created.body.link.includes("/public/join#"));
    const tok = tokenFromJoinLink(created.body.link);
    const claims = upgradeOf(tok);
    assert.equal(claims?.fromActor, w.actor);
    assert.equal(claims?.code, created.body.code);

    // Balance reserved and payout recorded with peel-invite:<code>
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 0);
    const payouts = await (await strut.ledger()).payouts({ worker: w.actor });
    assert.equal(payouts[0]?.state, "out");
    assert.equal(payouts[0]?.address, `${PEEL_INVITE_ADDRESS_PREFIX}${created.body.code}`);

    // Idempotent: second POST returns the same invite without charging again
    const again = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(again.status, 200);
    assert.equal(again.body.existing, true);
    assert.equal(again.body.code, created.body.code);
    assert.equal(payer.made.length, 1);

    // GET reflects active invite
    const status = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${w.token}` } })).json()) as Record<string, any>;
    assert.equal(status.active?.code, created.body.code);
    assert.equal(status.eligible, false);
  });

  it("DELETE /visitors/upgrade-to-peel cancels a ready invite and refunds reserved sats", async () => {
    const w = await browserSignIn(5_000_000);
    const other = await browserSignIn(5_000_000);
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 0);

    // Wrong key -> 401; another worker -> 404
    assert.equal((await deleteUpgrade(w, { code: created.body.code, signer: other.key })).status, 401);
    assert.equal((await deleteUpgrade(other, { code: created.body.code })).status, 404);

    // Cancel succeeds and refunds full 5,000 sats
    const cancelled = await deleteUpgrade(w, { code: created.body.code });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.deepEqual(cancelled.body, { code: created.body.code, status: "cancelled", refunded: true });
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 5_000_000);
  });

  it("payouts.sweep() keeps sending/ready peel-invite payouts past ORPHAN_AFTER_MS, settles used, and refunds cancelled/failed", async () => {
    const ledger = new MemoryLedgerStore();
    await ledger.setPayoutSettings({ ...ON, at: now });
    const w1 = "p256:02" + "11".repeat(32);
    const w2 = "p256:02" + "22".repeat(32);
    await ledger.pay({ lease: "l1", task: "t1", worker: w1, type: "scan", msat: 5_000_000, at: now - HOUR, releases: now });
    await ledger.pay({ lease: "l2", task: "t2", worker: w2, type: "scan", msat: 5_000_000, at: now - HOUR, releases: now });

    const k1 = "1".repeat(64);
    const k2 = "2".repeat(64);
    const inv1 = await payer.invite({ sats: 4_990 });
    const inv2 = await payer.invite({ sats: 4_990 });
    await ledger.reservePayout({ key: k1, worker: w1, address: `${PEEL_INVITE_ADDRESS_PREFIX}${inv1.code}`, msat: 4_990_000, maxFeeMsat: PEEL_INVITE_FEE_MSAT, flatFee: true, at: now });
    await ledger.reservePayout({ key: k2, worker: w2, address: `${PEEL_INVITE_ADDRESS_PREFIX}${inv2.code}`, msat: 4_990_000, maxFeeMsat: PEEL_INVITE_FEE_MSAT, flatFee: true, at: now });

    const withdrawals = createWithdrawals({ payer: async () => payer, ledger: async () => ledger, usdPerBtc: async () => 100_000 });
    const payoutsSvc = createPayouts({
      ledger: async () => ledger,
      ledgerIfAny: async () => ledger,
      withdrawals,
      payer: async () => payer,
      lightning: () => lightningCapability(wallet),
      now: () => now,
    });

    // Advance past ORPHAN_AFTER_MS: ready invites must NOT be dropped
    now += ORPHAN_AFTER_MS + 600_000;
    assert.equal(await payoutsSvc.sweep(), 0);
    assert.equal((await ledger.payoutOf(k1))?.state, "out");
    assert.equal((await ledger.payoutOf(k2))?.state, "out");

    // inv1 becomes used -> sweep settles it; inv2 becomes failed -> sweep refunds it
    payer.setInviteStatus(inv1.code, "used");
    payer.setInviteStatus(inv2.code, "failed");
    assert.equal(await payoutsSvc.sweep(), 1);

    const p1 = (await ledger.payoutOf(k1))!;
    assert.equal(p1.state, "paid");
    assert.equal(p1.feeMsat, PEEL_INVITE_FEE_MSAT);
    assert.equal((await ledger.payeeBalance(w1, { now })).totalMsat, 0);

    const p2 = (await ledger.payoutOf(k2))!;
    assert.equal(p2.state, "failed");
    assert.equal((await ledger.payeeBalance(w2, { now })).withdrawableMsat, 5_000_000);
  });

  it("GET /visitors/upgrade-to-peel reconciles used and failed upgrade invites against payer.invites()", async () => {
    const w = await browserSignIn(5_000_000);
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 0);

    // Daemon marks invite as failed -> GET reconciles and refunds balance
    payer.setInviteStatus(created.body.code, "failed");
    const s = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${w.token}` } })).json()) as Record<string, any>;
    assert.equal(s.active, undefined);
    assert.equal(s.eligible, true);
    assert.equal(s.withdrawableMsat, 5_000_000);
    assert.equal((await (await strut.ledger()).payouts({ worker: w.actor }))[0]?.state, "failed");
  });

  it("end-to-end upgrade: brand-new Peel links to p256 actor, returning Peel resolves automatically, and linked keysend payout works", async () => {
    // Worker has 120,000 sats: 100,000 moves into Peel (+ 10 fee), 19,990 stays on account
    const w = await browserSignIn(120_000_000);
    const created = await postUpgrade(w, { msat: 100_000_000 });
    assert.equal(created.status, 200);
    const tok = tokenFromJoinLink(created.body.link);

    // Brand-new Peel redeems the invite
    payer.setInviteStatus(created.body.code, "used");
    const peelPriv = secp256k1.utils.randomPrivateKey();
    const linked = await sphinxSignInWith(peelPriv, { upgradeToken: tok, name: "Ana" });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.equal(linked.body.actor, w.actor, "Peel signs in as the original p256 actor");

    // Background reconcile settles the invite payout automatically
    await new Promise((r) => setTimeout(r, 20));
    const payoutsAfter = await (await strut.ledger()).payouts({ worker: w.actor });
    assert.equal(payoutsAfter[0]?.state, "paid");
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 19_990_000);

    // Returning Peel sign-in WITHOUT upgradeToken resolves automatically to p256 actor
    const returning = await sphinxSignInWith(peelPriv);
    assert.equal(returning.status, 200);
    assert.equal(returning.body.actor, w.actor);

    // Linked-account one-tap keysend payout works in Peel for remaining balance
    const door = strut.payouts.of(w.actor, returning.address);
    const view = await door.view();
    assert.equal(view.payout.on, true);
    assert.equal(view.payout.to, undefined, "no lightning-invoice fallback when linked Sphinx address is present");
    const paid = await door.withdraw({ msat: 10_000_000 });
    assert.equal(paid.state, "settled");
    assert.equal(paid.msat, 10_000_000);

    // Unlinked Sphinx address is still refused for this p256 actor
    const strangerPub = hex(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true));
    const strangerAddr = `${strangerPub}_03${"ab".repeat(32)}_1099511627776`;
    await assert.rejects(strut.payouts.of(w.actor, strangerAddr).withdraw({ msat: 2_000_000 }), /no_address:/);

    // GET /visitors/upgrade-to-peel now reports already linked
    const afterStatus = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${w.token}` } })).json()) as Record<string, any>;
    assert.equal(afterStatus.linked, true);
    assert.equal(afterStatus.available, false);
    assert.equal(afterStatus.why, "already_linked");
  });

  it("existing empty Peel account links cleanly, cancels unused invite, and refunds sats for one-tap keysend withdrawal", async () => {
    const w = await browserSignIn(5_000_000);
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    const tok = tokenFromJoinLink(created.body.link);

    // Existing Peel account ignored the invite (still `ready` at daemon) and has no history here
    const peelPriv = secp256k1.utils.randomPrivateKey();
    const res = await sphinxSignInWith(peelPriv, { upgradeToken: tok });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.actor, w.actor);

    // Background reconcile cancels unused invite and refunds full 5,000 sats to withdrawable balance
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(payer.made.find((i) => i.code === created.body.code)?.status, "cancelled");
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 5_000_000);

    // Worker can now withdraw via one-tap keysend in Peel
    const paid = await strut.payouts.of(w.actor, res.address).withdraw({ msat: 4_000_000 });
    assert.equal(paid.state, "settled");
  });

  it("cancelled or failed upgrade links are revoked and cannot link an attacker's Sphinx key", async () => {
    const victim = await browserSignIn(5_000_000);
    const created = await postUpgrade(victim, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    const tok = tokenFromJoinLink(created.body.link);

    // Victim cancels the upgrade invite and gets their sats back
    const cancelled = await deleteUpgrade(victim, { code: created.body.code });
    assert.equal(cancelled.status, 200);
    assert.equal((await balanceOf(victim.actor)).withdrawableMsat, 5_000_000);

    // Attacker presents the previously copied, still-HMAC-valid upgradeToken
    const attackerPriv = secp256k1.utils.randomPrivateKey();
    const takeover = await sphinxSignInWith(attackerPriv, { upgradeToken: tok });
    assert.equal(takeover.status, 401, JSON.stringify(takeover.body));
    assert.equal(takeover.body.code, "unauthorized");

    // Attacker signing in normally is NOT linked to victim
    const normal = await sphinxSignInWith(attackerPriv);
    assert.equal(normal.status, 200);
    assert.notEqual(normal.body.actor, victim.actor);

    // Also verify a daemon-failed invite (without explicit DELETE) is rejected
    const created2 = await postUpgrade(victim, { msat: 4_990_000 });
    assert.equal(created2.status, 200);
    const tok2 = tokenFromJoinLink(created2.body.link);
    payer.setInviteStatus(created2.body.code, "failed");
    const failedLink = await sphinxSignInWith(attackerPriv, { upgradeToken: tok2 });
    assert.equal(failedLink.status, 401, JSON.stringify(failedLink.body));
    assert.equal(failedLink.body.code, "unauthorized");
    assert.equal((await balanceOf(victim.actor)).withdrawableMsat, 5_000_000);
  });

  it("linkSession does not block POST /visitors/session on a slow daemon cancelInvite (no 20s stall)", async () => {
    const w = await browserSignIn(5_000_000);
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    const tok = tokenFromJoinLink(created.body.link);

    // Simulate slow daemon cancelReady (would be up to 20s in production on brand-new Peel signup)
    payer.cancelDelayMs = 400;
    const peelPriv = secp256k1.utils.randomPrivateKey();
    const t0 = Date.now();
    const res = await sphinxSignInWith(peelPriv, { upgradeToken: tok });
    const elapsedMs = Date.now() - t0;

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.actor, w.actor);
    assert.ok(elapsedMs < 250, `expected non-blocking sign-in (<250ms), took ${elapsedMs}ms`);
    // Wait for background task to settle before afterEach closes strut
    await new Promise((r) => setTimeout(r, 450));
  });

  it("peel-invite: payouts use a 30-day stale window (not 24h) and accurate payout_out wording", async () => {
    const ledger = new MemoryLedgerStore();
    await ledger.setPayoutSettings({ ...ON, at: now });
    const w = "p256:02" + "33".repeat(32);
    await ledger.pay({ lease: "l-stale", task: "t-stale", worker: w, type: "scan", msat: 10_000_000, at: now - HOUR, releases: now });

    const key = "3".repeat(64);
    const inv = await payer.invite({ sats: 4_990 });
    await ledger.reservePayout({
      key,
      worker: w,
      address: `${PEEL_INVITE_ADDRESS_PREFIX}${inv.code}`,
      msat: 4_990_000,
      maxFeeMsat: PEEL_INVITE_FEE_MSAT,
      flatFee: true,
      at: now,
    });

    const withdrawals = createWithdrawals({ payer: async () => payer, ledger: async () => ledger, usdPerBtc: async () => 100_000 });
    const payoutsSvc = createPayouts({
      ledger: async () => ledger,
      ledgerIfAny: async () => ledger,
      withdrawals,
      payer: async () => payer,
      lightning: () => lightningCapability(wallet),
      now: () => now,
    });

    // At 25h (past 24h KEYSEND_STALE_MS): still NOT stale
    now += KEYSEND_STALE_MS + HOUR;
    const list25h = await payoutsSvc.list({ state: "stale" });
    assert.equal(list25h.payouts.length, 0, "peel-invite reserve must not be stale after 24h");
    const view25h = await payoutsSvc.view(w, { balance: await ledger.payeeBalance(w, { now }) });
    assert.equal(view25h.out?.stale, false);

    // Refusal wording while open is accurate for Move to Peel (never "its invoice has run out")
    await assert.rejects(
      payoutsSvc.pay(w, { address: `${"02" + "44".repeat(32)}_03${"ab".repeat(32)}_1`, msat: 2_000_000 }),
      /no_address:/,
    );
    // Test payout_out refusal directly via a linked address
    const linkedPub = "02" + "44".repeat(32);
    const linkedAddr = `${linkedPub}_03${"ab".repeat(32)}_1`;
    const linkedPayoutsSvc = createPayouts({
      ledger: async () => ledger,
      ledgerIfAny: async () => ledger,
      withdrawals,
      payer: async () => payer,
      lightning: () => lightningCapability(wallet),
      now: () => now,
      addressLinked: async (actor, pub) => actor === w && pub === linkedPub,
    });
    await assert.rejects(
      linkedPayoutsSvc.pay(w, { address: linkedAddr, msat: 2_000_000 }),
      (err: Error) => {
        assert.match(err.message, /payout_out:.*Move to Peel invite/);
        assert.doesNotMatch(err.message, /invoice has run out/);
        return true;
      },
    );

    // Past 30d (PEEL_INVITE_STALE_MS): now flagged stale with 30-day Peel invite wording
    now = T0 + PEEL_INVITE_STALE_MS + HOUR;
    const list30d = await linkedPayoutsSvc.list({ state: "stale" });
    assert.equal(list30d.payouts.length, 1);
    assert.equal(list30d.payouts[0]?.key, key);
    assert.equal(list30d.payouts[0]?.stale, true);
    await assert.rejects(
      linkedPayoutsSvc.pay(w, { address: linkedAddr, msat: 2_000_000 }),
      (err: Error) => {
        assert.match(err.message, /payout_out:.*waiting over 30 days/);
        assert.doesNotMatch(err.message, /invoice has run out/);
        return true;
      },
    );
  });

  it("existing Peel account with history is refused (account_has_history) and unused invite is refunded", async () => {
    const w = await browserSignIn(5_000_000);
    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200);
    const tok = tokenFromJoinLink(created.body.link);

    // Existing Peel account already has earnings on this server
    const peelPriv = secp256k1.utils.randomPrivateKey();
    const existingPeel = await sphinxSignInWith(peelPriv);
    assert.equal(existingPeel.status, 200);
    await earned(3_000_000, existingPeel.body.actor);

    const conflict = await sphinxSignInWith(peelPriv, { upgradeToken: tok });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "account_has_history");

    // Unused invite cancelled & refunded to browser account; Peel account unchanged
    assert.equal(payer.made.find((i) => i.code === created.body.code)?.status, "cancelled");
    assert.equal((await balanceOf(w.actor)).withdrawableMsat, 5_000_000);
    const stillOwn = await sphinxSignInWith(peelPriv);
    assert.equal(stillOwn.body.actor, existingPeel.body.actor);
  });

  it("already-linked Peel account is refused (already_linked) without overwriting", async () => {
    const w1 = await browserSignIn(5_000_000);
    const w2 = await browserSignIn(5_000_000);
    const inv1 = await postUpgrade(w1, { msat: 4_990_000 });
    const inv2 = await postUpgrade(w2, { msat: 4_990_000 });
    assert.equal(inv1.status, 200);
    assert.equal(inv2.status, 200);

    const peelPriv = secp256k1.utils.randomPrivateKey();
    payer.setInviteStatus(inv1.body.code, "used");
    const first = await sphinxSignInWith(peelPriv, { upgradeToken: tokenFromJoinLink(inv1.body.link) });
    assert.equal(first.status, 200);
    assert.equal(first.body.actor, w1.actor);

    // Attempting to link the same Peel account to w2 is refused
    const second = await sphinxSignInWith(peelPriv, { upgradeToken: tokenFromJoinLink(inv2.body.link) });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "already_linked");

    // Link still points to w1
    const check = await sphinxSignInWith(peelPriv);
    assert.equal(check.body.actor, w1.actor);
  });

  it("sending invite omits handoff link until daemon marks it ready", async () => {
    const w = await browserSignIn(5_000_000);
    const origInvite = payer.invite;
    payer.invite = async ({ sats }) => {
      const inv = await origInvite({ sats });
      inv.status = "sending";
      const stored = payer.made.find((m) => m.code === inv.code);
      if (stored) stored.status = "sending";
      return inv;
    };

    const created = await postUpgrade(w, { msat: 4_990_000 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.status, "sending");
    assert.equal(created.body.link, undefined, "sending invite must omit link even if daemon returned one early");
    assert.equal(created.body.shortLink, undefined);

    // Once daemon transitions to ready, GET /visitors/upgrade-to-peel returns the handoff link
    payer.setInviteStatus(created.body.code, "ready");
    const status = (await (await req("/visitors/upgrade-to-peel", { headers: { authorization: `Bearer ${w.token}` } })).json()) as Record<string, any>;
    assert.equal(status.active?.status, "ready");
    assert.ok(typeof status.active?.link === "string" && status.active.link.includes("/public/join#"));
  });
});

describe("SqliteLedgerStore payouts_end_once trigger & migration for Peel upgrade", () => {
  let dir: string;
  beforeEach(async () => {
    dir = join(tmpdir(), `strut-peel-sqlite-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("allows setPayoutAddress from peel-invite:pending to peel-invite:<code> on fresh and migrated DBs, and rejects other mutations", async () => {
    const dbPath = join(dir, "ledger.sqlite");
    const worker = "p256:02" + "aa".repeat(32);
    const key1 = "a".repeat(64);
    const key2 = "b".repeat(64);

    // 1. Fresh SqliteLedgerStore: reserve peel-invite:pending -> setPayoutAddress -> settle
    const store1 = SqliteLedgerStore.open(dbPath);
    await store1.setPayoutSettings({ ...ON, at: T0 });
    await store1.pay({ lease: "l1", task: "t1", worker, type: "scan", msat: 5_000_000, at: T0 - HOUR, releases: T0 });
    const r1 = await store1.reservePayout({
      key: key1,
      worker,
      address: `${PEEL_INVITE_ADDRESS_PREFIX}${PEEL_INVITE_PENDING}`,
      msat: 4_990_000,
      maxFeeMsat: PEEL_INVITE_FEE_MSAT,
      flatFee: true,
      at: T0,
    });
    assert.equal(r1.ok, true);
    await store1.setPayoutAddress(key1, `${PEEL_INVITE_ADDRESS_PREFIX}invcode123`);
    assert.equal((await store1.payoutOf(key1))?.address, `${PEEL_INVITE_ADDRESS_PREFIX}invcode123`);

    // Second address change (not from pending) must be rejected by trigger
    await assert.rejects(
      store1.setPayoutAddress(key1, `${PEEL_INVITE_ADDRESS_PREFIX}othercode`),
      /a payout changes only from out to paid or failed, once/,
    );
    await store1.payoutFailed({ key: key1, why: "cancelled", at: T0 + 1000 });
    store1.close();

    // 2. Simulate an existing DB with the legacy strict payouts_end_once trigger, then re-open
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      drop trigger if exists payouts_end_once;
      create trigger payouts_end_once before update on payouts
        when old.state is not 'out' or new.state not in ('paid', 'failed')
          or new.key is not old.key or new.worker is not old.worker or new.address is not old.address
          or new.msat is not old.msat or new.max_fee_msat is not old.max_fee_msat
          or new.at is not old.at or new.day is not old.day
        begin select raise(abort, 'a payout changes only from out to paid or failed, once'); end;
    `);
    raw.close();

    const store2 = SqliteLedgerStore.open(dbPath);
    const r2 = await store2.reservePayout({
      key: key2,
      worker,
      address: `${PEEL_INVITE_ADDRESS_PREFIX}${PEEL_INVITE_PENDING}`,
      msat: 4_990_000,
      maxFeeMsat: PEEL_INVITE_FEE_MSAT,
      flatFee: true,
      at: T0 + 2000,
    });
    assert.equal(r2.ok, true);
    await store2.setPayoutAddress(key2, `${PEEL_INVITE_ADDRESS_PREFIX}migratedcode456`);
    assert.equal((await store2.payoutOf(key2))?.address, `${PEEL_INVITE_ADDRESS_PREFIX}migratedcode456`);
    await store2.payoutSettled({ key: key2, feeMsat: PEEL_INVITE_FEE_MSAT, at: T0 + 3000 });
    assert.equal((await store2.payoutOf(key2))?.state, "paid");
    store2.close();
  });
});
