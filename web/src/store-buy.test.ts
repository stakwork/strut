import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { browserWalletOf, buyLabel, invoiceOf, notAnswering, saleStateOf } from "./store-buy";

// The store's Buy sheet, its pure parts (./store-buy): the button's words,
// the box's answers read into what the sheet shows, and the browser's wallet.

const who = { pkg: "acme/voxel", publisher: "acme" };
const HASH = "ab".repeat(32);

describe("the store's Buy sheet", () => {
  it("says Buy for the price in sats, and never anything else", () => {
    assert.equal(buyLabel(1000), "Buy for 1,000 sats");
    assert.equal(buyLabel(10), "Buy for 10 sats");
    assert.doesNotMatch(buyLabel(1000), /tip/i);
  });

  it("takes the box's invoice at the box's price", () => {
    const got = invoiceOf(200, { invoice: "lnbc10u1pfake", payment_hash: HASH, sats: 1200, expires: "2026-12-02T23:10:00.000Z" }, who);
    assert.deepEqual(got, { invoice: { invoice: "lnbc10u1pfake", payment_hash: HASH, sats: 1200, expires: "2026-12-02T23:10:00.000Z" } });
  });

  it("says the box isn't answering when it is down, or answers with no invoice", () => {
    const down = { error: notAnswering("acme"), down: true };
    assert.equal(notAnswering("acme"), "acme's server isn't answering right now.");
    assert.deepEqual(invoiceOf(0, null, who), down, "no answer at all (a network failure)");
    assert.deepEqual(invoiceOf(502, "<html>bad gateway</html>", who), down);
    assert.deepEqual(invoiceOf(200, { invoice: "not an invoice", payment_hash: HASH, sats: 1 }, who), down);
    assert.deepEqual(invoiceOf(200, { invoice: "lnbc1", payment_hash: "short", sats: 1 }, who), down);
  });

  it("says why the box refused", () => {
    assert.deepEqual(invoiceOf(404, { code: "not_for_sale" }, who), { error: "acme/voxel isn't for sale right now.", down: false });
    assert.deepEqual(invoiceOf(503, { code: "wallet_off" }, who), { error: "acme's server has no wallet to be paid into right now.", down: false });
    assert.deepEqual(invoiceOf(503, { code: "wallet_unavailable" }, who), { error: "acme's wallet isn't answering right now.", down: true });
    assert.equal((invoiceOf(429, { code: "too_many_invoices" }, who) as { down: boolean }).down, false);
  });

  it("reads where a purchase stands, or nothing when the box did not say", () => {
    assert.equal(saleStateOf(200, { package: "acme/voxel", sats: 1000, state: "pending" }), "pending");
    assert.equal(saleStateOf(200, { state: "settled" }), "settled");
    assert.equal(saleStateOf(200, { state: "expired" }), "expired");
    assert.equal(saleStateOf(200, { state: "paid" }), undefined);
    assert.equal(saleStateOf(404, { code: "unknown_sale" }), undefined);
    assert.equal(saleStateOf(502, null), undefined);
  });

  it("finds a WebLN wallet in the browser, and only a whole one", () => {
    const webln = { enable: async () => undefined, sendPayment: async () => ({ preimage: "00" }) };
    assert.equal(browserWalletOf({ webln }), webln);
    assert.equal(browserWalletOf({ webln: { enable: async () => undefined } }), undefined);
    assert.equal(browserWalletOf({}), undefined);
    assert.equal(browserWalletOf(undefined), undefined);
  });
});
