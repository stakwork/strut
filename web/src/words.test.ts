import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LANGS } from "@strut/kit/folds";
import { getHostLocale, HOST_WORDS, LOCALE_STORAGE_KEY, pageLocale, setHostLocale, subscribeHostLocale } from "./words";
import { signInNote } from "./native-pay";

// The words strut draws around a visitor's app (plans/i18n.md).

function memStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    dump: () => Object.fromEntries(map),
  };
}

describe("the page's locale", () => {
  it("the language picked here, then the link's lang=, then the browser's, then en-US", () => {
    const picked = memStorage({ [LOCALE_STORAGE_KEY]: "zh-Hant" });
    assert.equal(pageLocale("https://s.example/?app=strut/tasks&solo=1&lang=es", "en-US", picked), "zh-Hant", "a pick beats the link's lang= (an invite's link Peel reopens)");
    assert.equal(pageLocale("https://s.example/?app=strut/tasks", "en-US", picked), "zh-Hant", "and the browser's");

    const none = memStorage();
    assert.equal(pageLocale("https://s.example/?app=strut/tasks&solo=1&lang=zh-Hans", "en-US", none), "zh-Hans");
    assert.deepEqual(none.dump(), {}, "a link's lang= is not kept");

    const bad = memStorage({ [LOCALE_STORAGE_KEY]: "not a tag!" });
    assert.equal(pageLocale("https://s.example/?lang=es", "en-US", bad), "es", "a bad kept value is ignored");

    assert.equal(pageLocale("https://s.example/?app=strut/tasks&lang=es-MX", "en-US"), "es-MX");
    assert.equal(pageLocale("https://s.example/?app=strut/tasks", "es-AR"), "es-AR");
    assert.equal(pageLocale("https://s.example/?lang=not%20a%20tag!", "es-AR"), "es-AR");
    assert.equal(pageLocale("https://s.example/?lang=", "es-AR"), "es-AR");
    assert.equal(pageLocale(undefined, undefined), "en-US");
  });

  it("reactive host locale store persists and notifies subscribers", () => {
    const store = memStorage();
    const seen: string[] = [];
    const off = subscribeHostLocale(() => seen.push(getHostLocale()));
    try {
      setHostLocale("zh-hant", store);
      assert.equal(getHostLocale(), "zh-Hant");
      assert.equal(store.getItem(LOCALE_STORAGE_KEY), "zh-Hant");
      setHostLocale("zh-Hant", store);
      assert.deepEqual(seen, ["zh-Hant"], "unchanged locale does not re-notify");
      setHostLocale("en-US", store);
      assert.deepEqual(seen, ["zh-Hant", "en-US"]);
      assert.throws(() => setHostLocale("not a tag!", store));
    } finally {
      off();
    }
  });
});

describe("the host's words", () => {
  it("every supported language has every message English has", () => {
    const enKeys = Object.keys(HOST_WORDS.en).sort();
    for (const lang of LANGS) {
      assert.deepEqual(Object.keys(HOST_WORDS[lang]).sort(), enKeys, lang);
    }
  });

  it("the sign-in sheet's note after a wallet did not sign them in, in either language", () => {
    const declined = { outcome: "refused", declined: true, code: "USER_REJECTED", message: "no" } as const;
    const tap = { outcome: "refused", declined: false, code: "RESTRICTED", message: "a fresh tap" } as const;
    assert.equal(signInNote(declined, "Peel"), "You declined in Peel.", "English by default");
    assert.equal(signInNote(declined, "Peel", HOST_WORDS.es), "Lo rechazaste en Peel.");
    assert.equal(signInNote(tap, undefined, HOST_WORDS.es), "Tu billetera no inició tu sesión (a fresh tap). Toca Iniciar sesión con tu billetera para confirmarlo allí.");
  });

  it("withdraw hint and status copy name the host wallet when present, defaulting to Peel in EN and ES", () => {
    assert.equal(HOST_WORDS.en.withdrawHint("Sphinx"), "Withdraws to your Sphinx balance.");
    assert.equal(HOST_WORDS.en.withdrawHint(), "Withdraws to your Peel balance.");
    assert.equal(HOST_WORDS.es.withdrawHint("Sphinx"), "Se retira a tu saldo de Sphinx.");
    assert.equal(HOST_WORDS.es.withdrawHint(), "Se retira a tu saldo de Peel.");

    assert.equal(HOST_WORDS.en.withdrawn("Sphinx"), "Sent to your Sphinx balance.");
    assert.equal(HOST_WORDS.en.withdrawn(), "Sent to your Peel balance.");
    assert.equal(HOST_WORDS.es.withdrawn("Sphinx"), "Enviado a tu saldo de Sphinx.");
    assert.equal(HOST_WORDS.es.withdrawn(), "Enviado a tu saldo de Peel.");

    assert.equal(HOST_WORDS.en.withdrawPending("Sphinx"), "On its way to your Sphinx balance.");
    assert.equal(HOST_WORDS.en.withdrawPending(), "On its way to your Peel balance.");
    assert.equal(HOST_WORDS.es.withdrawPending("Sphinx"), "Va en camino a tu saldo de Sphinx.");
    assert.equal(HOST_WORDS.es.withdrawPending(), "Va en camino a tu saldo de Peel.");

    assert.equal(HOST_WORDS.en.onTheWay("2,000 sats", "Sphinx"), "2,000 sats on the way to your Sphinx balance. You can withdraw again once it arrives.");
    assert.equal(HOST_WORDS.en.onTheWay("2,000 sats"), "2,000 sats on the way to your Peel balance. You can withdraw again once it arrives.");
    assert.equal(HOST_WORDS.es.onTheWay("2,000 sats", "Sphinx"), "Tu retiro de 2,000 sats va en camino a tu saldo de Sphinx. Podrás retirar de nuevo cuando llegue.");
    assert.equal(HOST_WORDS.es.onTheWay("2,000 sats"), "Tu retiro de 2,000 sats va en camino a tu saldo de Peel. Podrás retirar de nuevo cuando llegue.");
  });
});
