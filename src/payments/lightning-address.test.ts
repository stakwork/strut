/**
 * A Lightning address, read and asked for an invoice (plans/browser-workers.md).
 * The checks on what its server answers are src/tasks/browser-withdraw.test.ts's,
 * through the route; here, what counts as an address and what is asked.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeBolt11 } from "./bolt11.js";
import { invoiceFromLightningAddress, LightningAddressError, parseLightningAddress } from "./lightning-address.js";

describe("a Lightning address (LUD-16)", () => {
  it("is name@domain, lowercased; anything else is not one", () => {
    assert.deepEqual(parseLightningAddress("  Ana.B+tips@Wallet.Example "), { name: "ana.b+tips", domain: "wallet.example", address: "ana.b+tips@wallet.example" });
    assert.deepEqual(parseLightningAddress("lightning:ana@wallet.example")?.address, "ana@wallet.example");
    for (const bad of ["", "ana", "ana@", "@wallet.example", "ana@localhost", "ana@10.0.0.1", "ana@wallet", "a na@wallet.example", "ana@wallet.example/x", "ana@wallet.example:8080", "ana@-wallet.example", 7, null]) {
      assert.equal(parseLightningAddress(bad), undefined, JSON.stringify(bad));
    }
  });

  it("asks the address's own domain over https, then its callback for the amount, and answers the invoice that matches both", async () => {
    const metadata = JSON.stringify([["text/plain", "Pay ana"]]);
    const hash = createHash("sha256").update(metadata).digest("hex");
    const pr = encodeBolt11({ msat: 2_000_000, paymentHash: "a".repeat(64), descriptionHash: hash, expirySecs: 600 });
    const asked: string[] = [];
    const http = async (url: string) => {
      asked.push(url);
      const body = url.includes("/.well-known/") ? { tag: "payRequest", callback: "https://pay.wallet.example/cb", minSendable: 1000, maxSendable: 3_000_000, metadata } : { pr };
      return { status: 200, ok: true, headers: {}, body };
    };
    assert.deepEqual(await invoiceFromLightningAddress(http, "Ana@Wallet.Example", 2_000_000), { invoice: pr, address: "ana@wallet.example" });
    assert.deepEqual(asked, ["https://wallet.example/.well-known/lnurlp/ana", "https://pay.wallet.example/cb?amount=2000000"]);
    await assert.rejects(invoiceFromLightningAddress(http, "ana@wallet.example", 4_000_000), (e: unknown) => e instanceof LightningAddressError && /no more than 3000 sats/.test(e.message));
    await assert.rejects(invoiceFromLightningAddress(http, "ana@wallet.example", 500), /no less than 1 sats/);
    await assert.rejects(invoiceFromLightningAddress(async () => { throw new Error("blocked: a private address"); }, "ana@wallet.example", 2_000_000), /could not be reached: blocked: a private address/);
    await assert.rejects(invoiceFromLightningAddress(http, "not one", 2_000_000), /not a Lightning address/);
  });
});
