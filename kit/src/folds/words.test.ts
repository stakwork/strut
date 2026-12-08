import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formats, langOf, wordsFor, localText, LANGS, LANG_LABELS, LOCALE_CAPABILITY, localeCapabilityOf, parseSetLocaleParams } from "./words.js";

// The languages strut's worker-facing screens speak (plans/i18n.md), and
// numbers, sats and times as a locale writes them.

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-18T12:00:00Z");

describe("words: the page's language", () => {
  it("a locale's language when strut speaks it, else English", () => {
    assert.deepEqual(LANGS, ["en", "es", "de", "zh-Hans", "zh-Hant"]);
    assert.deepEqual(LANG_LABELS, { en: "English", es: "Español", de: "Deutsch", "zh-Hans": "简体中文", "zh-Hant": "繁體中文" });
    for (const [tag, lang] of [
      ["es", "es"],
      ["es-MX", "es"],
      ["ES_es", "es"],
      ["de", "de"],
      ["de-DE", "de"],
      ["de-AT", "de"],
      ["de-CH", "de"],
      ["DE_de", "de"],
      ["en-GB", "en"],
      ["zh", "zh-Hans"],
      ["zh-CN", "zh-Hans"],
      ["zh_SG", "zh-Hans"],
      ["zh-MY", "zh-Hans"],
      ["zh-Hans", "zh-Hans"],
      ["zh-Hans-CN", "zh-Hans"],
      ["zh-Hans-HK", "zh-Hans"],
      ["zh-CHS", "zh-Hans"],
      ["zh-Hant", "zh-Hant"],
      ["zh-Hant-TW", "zh-Hant"],
      ["zh-Hant-CN", "zh-Hant"],
      ["zh-CHT", "zh-Hant"],
      ["zh-TW", "zh-Hant"],
      ["zh_HK", "zh-Hant"],
      ["zh-MO", "zh-Hant"],
      ["pt-BR", "en"],
      ["", "en"],
      [undefined, "en"],
      [null, "en"],
    ] as const) {
      assert.equal(langOf(tag), lang, String(tag));
    }
  });

  it("a screen's words in that language, English when it has none there", () => {
    const words = { en: { hi: "Hi" }, es: { hi: "Hola" }, de: { hi: "Hallo" }, "zh-Hans": { hi: "你好" }, "zh-Hant": { hi: "您好" } };
    assert.equal(wordsFor(words, "es-419").hi, "Hola");
    assert.equal(wordsFor(words, "de-AT").hi, "Hallo");
    assert.equal(wordsFor(words, "zh-CN").hi, "你好");
    assert.equal(wordsFor(words, "zh-TW").hi, "您好");
    assert.equal(wordsFor(words, "fr").hi, "Hi");
    assert.equal(wordsFor({ en: { hi: "Hi" } }, "zh-Hans").hi, "Hi", "a screen with English alone");
  });

  it("locale capability and strut/locale/set param validation", () => {
    assert.equal(localeCapabilityOf(undefined), false);
    assert.equal(localeCapabilityOf({ experimental: {} }), false);
    assert.equal(localeCapabilityOf({ experimental: { [LOCALE_CAPABILITY]: { v: 1 } } }), true);
    assert.deepEqual(parseSetLocaleParams({ locale: "zh-hans" }), { ok: true, locale: "zh-Hans" });
    assert.deepEqual(parseSetLocaleParams({ locale: "zh_TW" }), { ok: true, locale: "zh-TW" });
    assert.equal(parseSetLocaleParams({ locale: "not a tag!" }).ok, false);
    assert.equal(parseSetLocaleParams({ locale: "" }).ok, false);
    assert.equal(parseSetLocaleParams(null).ok, false);
  });
});

describe("words: formats", () => {
  it("when: minutes ago within the hour, the time of day today, else the day with its time", () => {
    const f = formats("en-US");
    const now = new Date(2026, 10, 25, 15, 0).getTime();
    assert.equal(f.when(now - 5 * 60_000, now), "5 min. ago");
    assert.match(f.when(new Date(2026, 10, 25, 9, 7).getTime(), now), /^9:07\sAM$/);
    assert.match(f.when(new Date(2026, 10, 20, 14, 32).getTime(), now), /^Nov 20, 2:32\sPM$/);
    assert.match(f.when(new Date(2025, 10, 20, 14, 32).getTime(), now), /^Nov 20, 2025, 2:32\sPM$/);
  });
  it("sats grouped as the locale groups them, the rest of a sat dropped", () => {
    assert.equal(formats("en-US").sats(1_234_999), "1,234 sats");
    assert.equal(formats("es-MX").sats(1_234_000), "1,234 sats");
    assert.equal(formats("es").sats(12_345_000), "12.345 sats");
    assert.equal(formats("es").sats(1_000), "1 sat");
    assert.equal(formats().sats(0), "0 sats", "no locale: English");
  });

  it("how long ago and until, by the minute, the hour, then the day", () => {
    const en = formats("en-US");
    const es = formats("es");
    assert.equal(en.ago(NOW - 10_000, NOW), "now");
    assert.equal(es.ago(NOW - 10_000, NOW), "ahora");
    assert.equal(es.ago(NOW - 5 * MIN, NOW), "hace 5 min");
    assert.equal(es.ago(NOW - 3 * HOUR - MIN, NOW), "hace 3 h");
    assert.equal(es.until(NOW + 3 * HOUR - MIN, NOW), "dentro de 3 h");
    assert.equal(es.until(NOW + 10_000, NOW), "dentro de 1 min", "never in 0 minutes");
    assert.match(en.until(NOW + 3 * HOUR, NOW), /^in 3 hr/);
    assert.equal(es.ago(NOW - 3 * 24 * HOUR, NOW), es.day(NOW - 3 * 24 * HOUR), "past a day: the day");
  });

  it("a tag Intl refuses writes as English", () => {
    assert.equal(formats("not a tag!").locale, "en-US");
    assert.equal(formats("es_MX").locale, "es-MX");
  });
});

describe("localText", () => {
  it("picks a map's language, then English, then any", () => {
    assert.equal(localText({ en: "Scan book", es: "Escanear libro" }, "es-MX"), "Escanear libro");
    assert.equal(localText({ en: "Scan book", es: "Escanear libro" }, "fr"), "Scan book");
    assert.equal(localText({ es: "Escanear libro" }, "en"), "Escanear libro");
    assert.equal(localText({ en: " " }, "en"), undefined);
    assert.equal(localText(undefined), undefined);
  });
  it("resolves Chinese map keys by canonical match, matching script/region, then bare zh", () => {
    assert.equal(localText({ en: "Scan", "zh-Hans": "扫描", "zh-Hant": "掃描" }, "zh-CN"), "扫描");
    assert.equal(localText({ en: "Scan", "zh-Hans": "扫描", "zh-Hant": "掃描" }, "zh-TW"), "掃描");
    assert.equal(localText({ en: "Scan", "zh-CN": "扫描" }, "zh-Hans"), "扫描");
    assert.equal(localText({ en: "Scan", "zh-TW": "掃描" }, "zh-HK"), "掃描");
    assert.equal(localText({ en: "Scan", zh: "扫描" }, "zh-TW"), "扫描");
    assert.equal(localText({ en: "Scan", zh: "通用", "zh-CN": "简体" }, "zh-SG"), "简体");
    assert.equal(localText({ en: "Scan", "zh-CN": "简体" }, "zh-TW"), "Scan");
  });
  it("keeps plain strings, trimmed", () => {
    assert.equal(localText("  Scan book ", "es"), "Scan book");
    assert.equal(localText("", "es"), undefined);
  });
  it("shows one half of the legacy English / Spanish pattern, either order", () => {
    assert.equal(localText("Photo of the next page. / Foto de la siguiente página.", "es"), "Foto de la siguiente página.");
    assert.equal(localText("Photo of the next page. / Foto de la siguiente página.", "en"), "Photo of the next page.");
    assert.equal(localText("Escanear libro / Scan book", "en"), "Scan book");
    assert.equal(localText("Escanear libro / Scan book", "es"), "Escanear libro");
    assert.equal(localText("Page 52 - pending review / Página 52 - pendiente de revisión", "en"), "Page 52 - pending review");
    assert.equal(localText("Cover / Portada", "es"), "Portada");
  });
  it("leaves other slashes alone", () => {
    for (const t of ["Yes / No", "Cats / Dogs", "a / b / c", "Photo / Foto / Photo", "Open / "]) assert.equal(localText(t, "es"), t.trim());
  });
});
