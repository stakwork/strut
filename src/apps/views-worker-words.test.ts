import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORKER_WORDS } from "./views/src/lib/worker-words.js";

describe("worker words", () => {
  it("Spanish has every message English has", () => {
    assert.deepEqual(Object.keys(WORKER_WORDS.es).sort(), Object.keys(WORKER_WORDS.en).sort());
  });

  it("withdraw confirmation and status copy parameterize destination by host wallet name, defaulting to Peel (EN + ES)", () => {
    assert.equal(WORKER_WORDS.en.withdrawConfirmTitle, "Withdraw your balance?");
    assert.equal(WORKER_WORDS.es.withdrawConfirmTitle, "¿Retirar tu saldo?");

    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody("5,000 sats", "Sphinx"),
      "You're withdrawing your whole balance, 5,000 sats, to your Sphinx balance. You'll receive all of it minus any routing fee, which is usually none.",
    );
    assert.match(WORKER_WORDS.en.withdrawConfirmBody("5,000 sats"), /to your Peel balance/);
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody("5,000 sats", "Sphinx"),
      "Vas a retirar todo tu saldo, 5,000 sats, a tu saldo de Sphinx. Recibirás todo menos la comisión de enrutamiento, que normalmente es ninguna.",
    );
    assert.match(WORKER_WORDS.es.withdrawConfirmBody("5,000 sats"), /saldo de Peel/);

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
