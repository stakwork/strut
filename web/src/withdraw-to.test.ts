import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { encodeBolt11 } from "../../src/payments/bolt11.js";
import { defaultMaxFeeMsat } from "../../src/payments/fee.js";
import { payoutMessage as serverMessage } from "../../src/payments/payouts.js";
import { payoutMessage } from "./visitor-signin";
import { readWithdrawTo } from "./withdraw-to";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const invoice = (msat?: number, o: { timestamp?: number; expirySecs?: number } = {}) =>
  encodeBolt11({ ...(msat !== undefined ? { msat } : {}), paymentHash: createHash("sha256").update(randomBytes(32)).digest("hex"), timestamp: Math.floor(NOW / 1000), expirySecs: 3600, ...o });
const LIMITS = { minMsat: 1_000_000, maxMsat: 5_000_000, now: NOW };

describe("what a worker typed into the withdraw sheet (plans/browser-workers.md)", () => {
  it("an invoice's amount is the withdrawal's, with the fee cap the server will reserve", () => {
    const inv = invoice(2_000_000);
    assert.deepEqual(readWithdrawTo(`  lightning:${inv.toUpperCase()} `, LIMITS), { kind: "ready", to: { invoice: inv }, msat: 2_000_000, feeMsat: defaultMaxFeeMsat(2_000_000) });
  });

  it("a Lightning address is paid what the page asked, else the most one may ask now, and is remembered", () => {
    assert.deepEqual(readWithdrawTo("Ana@Wallet.Example", LIMITS), { kind: "ready", to: { address: "ana@wallet.example", msat: 5_000_000 }, msat: 5_000_000, feeMsat: 25_000, address: "ana@wallet.example" });
    assert.deepEqual(readWithdrawTo("ana@wallet.example", { ...LIMITS, msat: 2_000_000 }), { kind: "ready", to: { address: "ana@wallet.example", msat: 2_000_000 }, msat: 2_000_000, feeMsat: 10_000, address: "ana@wallet.example" });
    const capped = readWithdrawTo("ana@wallet.example", { ...LIMITS, msat: 9_000_000 });
    assert.equal(capped.kind === "ready" && capped.msat, 5_000_000, "never more than the most");
  });

  it("says why it can't go: nothing typed, neither one, no amount, run out, over the most, under the least", () => {
    assert.deepEqual(readWithdrawTo("   ", LIMITS), { kind: "empty" });
    assert.deepEqual(readWithdrawTo("ana at wallet", LIMITS), { kind: "bad", why: "unknown" });
    assert.deepEqual(readWithdrawTo(invoice(), LIMITS), { kind: "bad", why: "no_amount" });
    assert.deepEqual(readWithdrawTo(invoice(2_000_000, { timestamp: Math.floor(NOW / 1000) - 7200 }), LIMITS), { kind: "bad", why: "expired" });
    assert.deepEqual(readWithdrawTo(invoice(6_000_000), LIMITS), { kind: "bad", why: "over" });
    assert.deepEqual(readWithdrawTo(invoice(500_000), LIMITS), { kind: "bad", why: "under" });
    assert.deepEqual(readWithdrawTo("ana@wallet.example", { ...LIMITS, msat: 500_000 }), { kind: "bad", why: "under" });
  });

  it("signs what the server checks: the page's message is the server's", () => {
    for (const to of [{ invoice: "lnbc1abc" }, { address: "ana@wallet.example", msat: 2_000_000 }]) assert.equal(payoutMessage("strut-visitor.a.b", to), serverMessage("strut-visitor.a.b", to));
  });
});
