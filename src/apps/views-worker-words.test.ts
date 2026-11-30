import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORKER_WORDS } from "./views/src/lib/worker-words.js";

describe("worker words", () => {
  it("Spanish has every message English has", () => {
    assert.deepEqual(Object.keys(WORKER_WORDS.es).sort(), Object.keys(WORKER_WORDS.en).sort());
  });

  it("withdraw confirmation and status copy parameterize destination by host wallet name (EN + ES)", () => {
    assert.equal(WORKER_WORDS.en.withdrawConfirmTitle("5,000 sats"), "Withdraw 5,000 sats?");
    assert.equal(WORKER_WORDS.es.withdrawConfirmTitle("5,000 sats"), "¿Retirar 5,000 sats?");

    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody("5,000 sats", "Peel"),
      "This will withdraw 5,000 sats directly to your Peel balance.",
    );
    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody("5,000 sats"),
      "This will withdraw 5,000 sats directly to your Sphinx wallet.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody("5,000 sats", "Peel"),
      "Esto retirará 5,000 sats directamente a tu saldo de Peel.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody("5,000 sats"),
      "Esto retirará 5,000 sats directamente a tu billetera de Sphinx.",
    );

    assert.equal(WORKER_WORDS.en.withdrawSent("Peel"), "Sent to your Peel balance.");
    assert.equal(WORKER_WORDS.en.withdrawSent(), "Sent to your wallet.");
    assert.equal(WORKER_WORDS.es.withdrawSent("Peel"), "Enviado a tu saldo de Peel.");
    assert.equal(WORKER_WORDS.es.withdrawSent(), "Enviado a tu billetera.");

    assert.equal(WORKER_WORDS.en.withdrawPending("Peel"), "On its way to your Peel balance.");
    assert.equal(WORKER_WORDS.en.withdrawPending(), "On its way to your wallet.");
    assert.equal(WORKER_WORDS.es.withdrawPending("Peel"), "Va en camino a tu saldo de Peel.");
    assert.equal(WORKER_WORDS.es.withdrawPending(), "Va en camino a tu billetera.");

    assert.equal(
      WORKER_WORDS.en.withdrawOut("2,000 sats", "Peel"),
      "2,000 sats on the way to your Peel balance. You can withdraw again once it arrives.",
    );
    assert.equal(
      WORKER_WORDS.en.withdrawOut("2,000 sats"),
      "2,000 sats on the way to you. You can withdraw again once it arrives.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawOut("2,000 sats", "Peel"),
      "Tu retiro de 2,000 sats va en camino a tu saldo de Peel. Podrás retirar de nuevo cuando llegue.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawOut("2,000 sats"),
      "Tu retiro de 2,000 sats va en camino. Podrás retirar de nuevo cuando llegue.",
    );
  });
});
