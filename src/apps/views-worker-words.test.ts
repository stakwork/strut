import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORKER_WORDS } from "./views/src/lib/worker-words.js";

describe("worker words", () => {
  it("Spanish has every message English has", () => {
    assert.deepEqual(Object.keys(WORKER_WORDS.es).sort(), Object.keys(WORKER_WORDS.en).sort());
  });

  it("withdraw confirmation and status copy parameterize destination by host wallet name, defaulting to Peel (EN + ES)", () => {
    const a = { balance: "5,000 sats", fee: "25 sats", receive: "4,975 sats" };
    assert.equal(WORKER_WORDS.en.withdrawConfirmTitle, "Withdraw your balance?");
    assert.equal(WORKER_WORDS.es.withdrawConfirmTitle, "¿Retirar tu saldo?");

    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody(a, "Sphinx"),
      "You're withdrawing your balance minus a routing fee: 5,000 sats less up to 25 sats. You'll receive 4,975 sats in your Sphinx balance. Whatever the fee doesn't use stays in your balance.",
    );
    assert.match(WORKER_WORDS.en.withdrawConfirmBody(a), /in your Peel balance/);
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody(a, "Sphinx"),
      "Vas a retirar tu saldo menos una comisión de enrutamiento: 5,000 sats menos hasta 25 sats. Recibirás 4,975 sats en tu saldo de Sphinx. Lo que la comisión no use se queda en tu saldo.",
    );
    assert.match(WORKER_WORDS.es.withdrawConfirmBody(a), /saldo de Peel/);

    assert.equal(WORKER_WORDS.en.withdrawSent("Sphinx"), "Sent to your Sphinx balance.");
    assert.equal(WORKER_WORDS.en.withdrawSent(), "Sent to your Peel balance.");
    assert.equal(WORKER_WORDS.es.withdrawSent("Sphinx"), "Enviado a tu saldo de Sphinx.");
    assert.equal(WORKER_WORDS.es.withdrawSent(), "Enviado a tu saldo de Peel.");

    assert.equal(WORKER_WORDS.en.withdrawPending("Sphinx"), "On its way to your Sphinx balance.");
    assert.equal(WORKER_WORDS.en.withdrawPending(), "On its way to your Peel balance.");
    assert.equal(WORKER_WORDS.es.withdrawPending("Sphinx"), "Va en camino a tu saldo de Sphinx.");
    assert.equal(WORKER_WORDS.es.withdrawPending(), "Va en camino a tu saldo de Peel.");

    assert.equal(
      WORKER_WORDS.en.withdrawOut("2,000 sats", "Sphinx"),
      "2,000 sats on the way to your Sphinx balance. You can withdraw again once it arrives.",
    );
    assert.equal(
      WORKER_WORDS.en.withdrawOut("2,000 sats"),
      "2,000 sats on the way to your Peel balance. You can withdraw again once it arrives.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawOut("2,000 sats", "Sphinx"),
      "Tu retiro de 2,000 sats va en camino a tu saldo de Sphinx. Podrás retirar de nuevo cuando llegue.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawOut("2,000 sats"),
      "Tu retiro de 2,000 sats va en camino a tu saldo de Peel. Podrás retirar de nuevo cuando llegue.",
    );
  });
});
