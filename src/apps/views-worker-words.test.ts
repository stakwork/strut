import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LANGS } from "@strut/kit/folds";
import { WORKER_WORDS } from "./views/src/lib/worker-words.js";

describe("worker words", () => {
  it("every supported language has every message English has", () => {
    const enKeys = Object.keys(WORKER_WORDS.en).sort();
    for (const lang of LANGS) {
      assert.deepEqual(Object.keys(WORKER_WORDS[lang]).sort(), enKeys, lang);
    }
  });

  it("withdraw confirmation and status copy parameterize destination by host wallet name, defaulting to Peel (EN + ES)", () => {
    assert.equal(WORKER_WORDS.en.withdrawConfirmTitle("5,000 sats"), "Withdraw 5,000 sats?");
    assert.equal(WORKER_WORDS.es.withdrawConfirmTitle("5,000 sats"), "¿Retirar 5,000 sats?");

    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody("5,000 sats", "Sphinx"),
      "This will withdraw 5,000 sats directly to your Sphinx balance.",
    );
    assert.equal(
      WORKER_WORDS.en.withdrawConfirmBody("5,000 sats"),
      "This will withdraw 5,000 sats directly to your Peel balance.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody("5,000 sats", "Sphinx"),
      "Esto retirará 5,000 sats directamente a tu saldo de Sphinx.",
    );
    assert.equal(
      WORKER_WORDS.es.withdrawConfirmBody("5,000 sats"),
      "Esto retirará 5,000 sats directamente a tu saldo de Peel.",
    );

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

  it("levels mention reputation and pay info explains earnings per unit (all 5 languages)", () => {
    assert.equal(WORKER_WORDS.en.level(2), "Reputation Level 2");
    assert.equal(WORKER_WORDS.es.level(2), "Nivel de reputación 2");
    assert.equal(WORKER_WORDS.de.level(2), "Reputationsstufe 2");
    assert.equal(WORKER_WORDS["zh-Hans"].level(2), "信誉等级 2");
    assert.equal(WORKER_WORDS["zh-Hant"].level(2), "信譽等級 2");
    assert.equal(WORKER_WORDS.en.payPerUnit("50 sats (≈ $0.03)", "page"), "Pays 50 sats (≈ $0.03) per page.");
    assert.equal(WORKER_WORDS.es.payPerUnit("50 sats (≈ US$0.03)", "página"), "Paga 50 sats (≈ US$0.03) por página.");
    assert.equal(WORKER_WORDS.de.payPerUnit("50 sats", "Seite"), "Zahlt 50 sats pro Seite.");
    assert.equal(WORKER_WORDS.de.defaultPayUnit, "Antwort");
    assert.equal(WORKER_WORDS["zh-Hans"].payPerUnit("50 sats", "页"), "每页奖励 50 sats。");
    assert.equal(WORKER_WORDS["zh-Hant"].payPerUnit("50 sats", "頁"), "每頁獎勵 50 sats。");
    for (const lang of ["es", "de", "zh-Hans", "zh-Hant"] as const) {
      for (const code of ["lease_expired", "unknown_task", "not_listed", "insufficient_funds", "group_done", "bad_request"]) {
        assert.ok(WORKER_WORDS[lang].refusal(code), `${lang} missing refusal for ${code}`);
      }
      assert.ok(WORKER_WORDS[lang].refusal("bad_answer", "an answer is required"), `${lang} bad_answer required`);
      assert.ok(WORKER_WORDS[lang].refusal("bad_answer", 'answer.same: expected a boolean, got string'), `${lang} bad_answer boolean`);
      assert.ok(WORKER_WORDS[lang].refusal("bad_answer", "task type x needs a file with each answer; this one has 0"), `${lang} bad_answer file`);
      assert.equal(WORKER_WORDS[lang].refusal("bad_answer", "This is a photo of a cup, not a book page."), undefined, `${lang} custom grader reason passes through`);
    }
  });

  it("active task label reads In progress (EN + ES + DE)", () => {
    assert.equal(WORKER_WORDS.en.inProgress, "In progress");
    assert.equal(WORKER_WORDS.es.inProgress, "En curso");
    assert.equal(WORKER_WORDS.de.inProgress, "In Arbeit");
  });
});
