import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LANGS } from "@strut/kit/folds";
import {
  peelUpgradeCancelMessage as serverCancelMessage,
  peelUpgradeMessage as serverUpgradeMessage,
} from "../../src/payments/peel-upgrade";
import {
  detectUpgradePlatform,
  PeelUpgradeApiError,
  peelUpgradeCancelMessage,
  peelUpgradeErrorText,
  peelUpgradeMessage,
  peelUpgradePanelView,
  readUpgradeToken,
  stripUpgradeToken,
  type PeelUpgradeStatus,
} from "./peel-upgrade";
import { HOST_WORDS } from "./words";

function baseStatus(overrides: Partial<PeelUpgradeStatus> = {}): PeelUpgradeStatus {
  return {
    available: true,
    linked: false,
    eligible: true,
    payoutOut: false,
    minSats: 2000,
    minMsat: 2_000_000,
    maxSats: 100_000,
    feeSats: 10,
    feeMsat: 10_000,
    withdrawableMsat: 5_000_000,
    transferSats: 4990,
    transferMsat: 4_990_000,
    chargedMsat: 5_000_000,
    remainingMsat: 0,
    ...overrides,
  };
}

describe("signing message parity with backend", () => {
  it("matches src/payments/peel-upgrade.ts for upgrade and cancel messages", () => {
    assert.equal(
      peelUpgradeMessage("c123", "book-scanner-v2", 4_990_000),
      serverUpgradeMessage("c123", "book-scanner-v2", 4_990_000),
    );
    assert.equal(
      peelUpgradeCancelMessage("c456", "inv-abc"),
      serverCancelMessage("c456", "inv-abc"),
    );
  });
});

describe("Account panel Move-to-Peel states & Peel suppression", () => {
  it("hides inside Peel, for non-p256 actors, when unavailable, or when already linked", () => {
    const s = baseStatus();
    assert.deepEqual(peelUpgradePanelView(s, { actor: "p256:aa", walletName: "Peel" }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(s, { actor: "p256:aa", walletName: " Peel " }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(s, { actor: "secp:bb" }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(s, { actor: undefined }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(null, { actor: "p256:aa" }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(baseStatus({ available: false }), { actor: "p256:aa" }), { kind: "hidden" });
    assert.deepEqual(peelUpgradePanelView(baseStatus({ linked: true }), { actor: "p256:aa" }), { kind: "hidden" });
  });

  it("shows active invite state ('Continue moving to Peel') when an active invite exists", () => {
    const active = {
      code: "inv-1",
      status: "ready" as const,
      sats: 4990,
      msat: 4_990_000,
      feeMsat: 10_000,
      chargedMsat: 5_000_000,
      app: "book-scanner-v2",
      link: "https://s.example/public/join#action=i&d=1",
    };
    const view = peelUpgradePanelView(baseStatus({ eligible: false, payoutOut: true, active }), { actor: "p256:aa" });
    assert.deepEqual(view, { kind: "active", active });
  });

  it("shows eligible state when worker meets minSats and has no active invite", () => {
    const view = peelUpgradePanelView(baseStatus({ remainingMsat: 500_000 }), { actor: "p256:aa" });
    assert.deepEqual(view, {
      kind: "eligible",
      transferMsat: 4_990_000,
      feeMsat: 10_000,
      remainingMsat: 500_000,
    });
  });

  it("shows payout_out state when another withdrawal is in progress", () => {
    const view = peelUpgradePanelView(
      baseStatus({ eligible: false, payoutOut: true, transferSats: 0, transferMsat: 0 }),
      { actor: "p256:aa" },
    );
    assert.deepEqual(view, { kind: "payout_out" });
  });

  it("shows progress state toward minMsat + feeMsat when below minimum", () => {
    const view = peelUpgradePanelView(
      baseStatus({
        eligible: false,
        withdrawableMsat: 1_005_000,
        transferSats: 0,
        transferMsat: 0,
        minMsat: 2_000_000,
        feeMsat: 10_000,
      }),
      { actor: "p256:aa" },
    );
    assert.deepEqual(view, {
      kind: "progress",
      currentMsat: 1_005_000,
      neededMsat: 2_010_000,
      remainingMsat: 1_005_000,
      percent: 50,
    });
  });
});

describe("platform detection for handoff", () => {
  it("detects Android, iOS, and Desktop user agents", () => {
    assert.equal(detectUpgradePlatform("Mozilla/5.0 (Linux; Android 14; Pixel 8)"), "android");
    assert.equal(detectUpgradePlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)"), "ios");
    assert.equal(detectUpgradePlatform("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"), "ios");
    assert.equal(detectUpgradePlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"), "desktop");
    assert.equal(detectUpgradePlatform(""), "desktop");
  });
});

describe("?upgrade_token= capture and URL stripping", () => {
  it("reads upgrade_token from URL and strips only upgrade_token preserving other params and hash", () => {
    const url = "https://s.example/?app=book-scanner-v2&solo=1&upgrade_token=tok_abc123&lang=es#view";
    assert.equal(readUpgradeToken(url), "tok_abc123");

    const replaced: string[] = [];
    const ok = stripUpgradeToken(url, {
      replaceState: (_d, _t, next) => replaced.push(String(next)),
    });
    assert.equal(ok, true);
    assert.deepEqual(replaced, ["/?app=book-scanner-v2&solo=1&lang=es#view"]);
  });

  it("returns undefined / false when upgrade_token is absent or URL is malformed", () => {
    assert.equal(readUpgradeToken("https://s.example/?app=book-scanner-v2&solo=1"), undefined);
    assert.equal(readUpgradeToken("not a url"), undefined);
    assert.equal(stripUpgradeToken("https://s.example/?app=book-scanner-v2", { replaceState: () => {} }), false);
    assert.equal(stripUpgradeToken("https://s.example/?upgrade_token=x", undefined), false);
  });
});

describe("error code localization", () => {
  it("maps known server codes to localized messages and falls back to Error.message", () => {
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("already_linked", "raw"), HOST_WORDS.en),
      HOST_WORDS.en.peelErrAlreadyLinked,
    );
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("account_has_history", "raw"), HOST_WORDS.es),
      HOST_WORDS.es.peelErrAccountHasHistory,
    );
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("wallet_unavailable", "raw"), HOST_WORDS.de),
      HOST_WORDS.de.peelErrWalletUnavailable,
    );
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("wallet_short", "raw"), HOST_WORDS["zh-Hans"]),
      HOST_WORDS["zh-Hans"].peelErrWalletUnavailable,
    );
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("below_minimum", "raw"), HOST_WORDS["zh-Hant"]),
      HOST_WORDS["zh-Hant"].peelErrBelowMin,
    );
    assert.equal(
      peelUpgradeErrorText(new PeelUpgradeApiError("already_used", "raw"), HOST_WORDS.en),
      HOST_WORDS.en.peelErrAlreadyUsed,
    );
    assert.equal(
      peelUpgradeErrorText(new Error("network glitch"), HOST_WORDS.en),
      "network glitch",
    );
  });
});

describe("UI & i18n contracts", () => {
  const webRoot = path.resolve(import.meta.dirname);

  it("styles Move-to-Peel UI exclusively with strut /brand CSS variables (no hardcoded hex)", () => {
    const css = fs.readFileSync(path.join(webRoot, "styles/components.css"), "utf8");
    const start = css.indexOf(".account-peel {");
    const end = css.indexOf(".account-recovery {", start);
    assert.ok(start >= 0 && end > start, "Move-to-Peel CSS section exists");
    const section = css.slice(start, end);
    assert.doesNotMatch(section, /#[0-9a-fA-F]{3,8}\b/, "no hardcoded hex colors in Move-to-Peel styles");
    assert.match(section, /var\(--border\)/);
    assert.match(section, /var\(--surface-2\)/);
    assert.match(section, /var\(--accent\)/);
    assert.match(section, /var\(--text\)/);
  });

  it("keeps Move to Peel strictly inside AccountWidget & PeelUpgradeSheet (no proactive reminders)", () => {
    const widget = fs.readFileSync(path.join(webRoot, "components/AccountWidget.tsx"), "utf8");
    const sheet = fs.readFileSync(path.join(webRoot, "components/PeelUpgradeSheet.tsx"), "utf8");
    const host = fs.readFileSync(path.join(webRoot, "components/AppHost.tsx"), "utf8");

    assert.match(widget, /data-testid="account-peel"/);
    assert.match(widget, /data-testid="account-peel-start"/);
    assert.match(widget, /data-testid="account-peel-continue"/);
    assert.match(widget, /data-testid="account-peel-progress"/);

    assert.match(sheet, /data-testid="peel-upgrade-sheet"/);
    assert.match(sheet, /data-testid="peel-upgrade-confirm"/);
    assert.match(sheet, /data-testid="peel-upgrade-cancel-return"/);
    assert.match(sheet, /data-testid="peel-upgrade-warning"/);
    assert.match(sheet, /peelSheetCarryoverNote/);
    assert.match(sheet, /peelSheetPrivateWarning/);
    assert.match(sheet, /invite\?\.status === "ready"/);
    assert.match(sheet, /key="confirm-actions"/);
    assert.match(sheet, /key="handoff-actions"/);

    // AppHost only opens PeelUpgradeSheet via AccountWidget's onMoveToPeel callback.
    assert.match(host, /onMoveToPeel=\{\(status, rate\) => setPeelUpgrade/);
    assert.match(host, /readUpgradeToken\(\)/);
    assert.match(host, /stripUpgradeToken\(\)/);
  });

  it("localizes Move-to-Peel copy into all 5 supported languages (en, es, de, zh-Hans, zh-Hant)", () => {
    assert.deepEqual([...LANGS].sort(), ["de", "en", "es", "zh-Hans", "zh-Hant"]);
    for (const lang of LANGS) {
      const w = HOST_WORDS[lang];
      assert.ok(w.peelUpgradeTitle.length > 0, `${lang}.peelUpgradeTitle`);
      assert.ok(w.peelUpgradeContinue.length > 0, `${lang}.peelUpgradeContinue`);
      assert.ok(w.peelSheetCarryoverNote.length > 0, `${lang}.peelSheetCarryoverNote`);
      assert.ok(w.peelSheetPrivateWarning.length > 0, `${lang}.peelSheetPrivateWarning`);
      assert.ok(w.peelSheetCancelReturn.length > 0, `${lang}.peelSheetCancelReturn`);
      assert.ok(w.peelUpgradeActiveBody("2,000 sats").includes("2,000 sats"), `${lang}.peelUpgradeActiveBody`);
      assert.ok(w.peelUpgradeProgressNote("500 sats").includes("500 sats"), `${lang}.peelUpgradeProgressNote`);
    }
  });
});
