import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  INVITE_CODE_KEY,
  LINK_SAFETY_DISMISSED_KEY,
  copyText,
  dismissLinkSafety,
  inviteCodeOf,
  inviteUrlOf,
  isLinkSafetyDismissed,
  shouldShowLinkSafety,
  urlQrSvg,
  webAccountMode,
} from "./link-safety";
import { HOST_WORDS } from "./words";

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

const brokenStorage = {
  getItem: () => {
    throw new Error("storage disabled");
  },
  setItem: () => {
    throw new Error("storage disabled");
  },
};

describe("invite-link detection and URL construction", () => {
  it("reads invite_code from the URL first, then localStorage['strut.inviteCode:' + app]", () => {
    const store = memStorage({ [`${INVITE_CODE_KEY}book-scanner-v2`]: "stored-code" });
    assert.equal(
      inviteCodeOf("book-scanner-v2", "https://strut.example/?app=book-scanner-v2&public=1&invite_code=url-code", store),
      "url-code",
      "URL invite_code wins over stored code",
    );
    assert.equal(
      inviteCodeOf("book-scanner-v2", "https://strut.example/?app=book-scanner-v2&public=1", store),
      "stored-code",
      "falls back to localStorage['strut.inviteCode:' + app]",
    );
    assert.equal(
      inviteCodeOf("other-app", "https://strut.example/?app=other-app&public=1", store),
      undefined,
      "does not leak another app's stored invite code",
    );
  });

  it("builds a full invite URL with invite_code intact even when recovered from localStorage", () => {
    const store = memStorage({ [`${INVITE_CODE_KEY}book-scanner-v2`]: "k7m9p2x4" });
    assert.equal(
      inviteUrlOf("book-scanner-v2", "https://strut.example/?app=book-scanner-v2&public=1", store),
      "https://strut.example/?app=book-scanner-v2&public=1&invite_code=k7m9p2x4",
    );
    assert.equal(
      inviteUrlOf("book-scanner-v2", "https://strut.example/?app=book-scanner-v2&public=1&invite_code=fresh", store),
      "https://strut.example/?app=book-scanner-v2&public=1&invite_code=fresh",
    );
    assert.equal(
      inviteUrlOf("other-app", "https://strut.example/?app=other-app&public=1", store),
      undefined,
    );
  });

  it("handles unavailable storage and malformed URLs without throwing", () => {
    assert.equal(inviteCodeOf("book-scanner-v2", "not a url", brokenStorage), undefined);
    assert.equal(inviteUrlOf("book-scanner-v2", "not a url", brokenStorage), undefined);
  });
});

describe("web account mode and Peel suppression", () => {
  const webActor = "p256:04abcd1234";

  it("identifies invite-link mode vs plain browser-key mode for p256: web visitors", () => {
    assert.equal(webAccountMode({ visitor: true, actor: webActor, inviteCode: "k7m9p2x4" }), "invite");
    assert.equal(webAccountMode({ visitor: true, actor: webActor }), "browser");
  });

  it("suppresses everything inside Peel (walletName === 'Peel')", () => {
    assert.equal(webAccountMode({ visitor: true, actor: webActor, walletName: "Peel", inviteCode: "k7m9p2x4" }), null);
    assert.equal(webAccountMode({ visitor: true, actor: webActor, walletName: "Peel" }), null);
    assert.equal(webAccountMode({ visitor: true, actor: webActor, walletName: " Peel " }), null);
    assert.equal(
      shouldShowLinkSafety({ visitor: true, actor: webActor, walletName: "Peel", inviteCode: "k7m9p2x4", storage: memStorage() }),
      null,
    );
  });

  it("suppresses for non-visitors, signed-out visitors, and non-p256 actors (e.g. sphinx)", () => {
    assert.equal(webAccountMode({ visitor: false, actor: webActor, inviteCode: "k7m9p2x4" }), null);
    assert.equal(webAccountMode({ visitor: true, actor: undefined, inviteCode: "k7m9p2x4" }), null);
    assert.equal(webAccountMode({ visitor: true, actor: "sphinx:02abcdef", inviteCode: "k7m9p2x4" }), null);
    assert.equal(webAccountMode({ visitor: true, actor: "nostr:npub1xyz" }), null);
  });
});

describe("first-visit dismissal persistence", () => {
  const actor = "p256:04deadbeef";

  it("shows once per actor + mode and stays hidden after dismissal", () => {
    const store = memStorage();
    assert.equal(shouldShowLinkSafety({ visitor: true, actor, inviteCode: "abc", storage: store }), "invite");
    assert.equal(isLinkSafetyDismissed(actor, "invite", store), false);

    dismissLinkSafety(actor, "invite", store);
    assert.equal(isLinkSafetyDismissed(actor, "invite", store), true);
    assert.equal(store.getItem(`${LINK_SAFETY_DISMISSED_KEY}${actor}:invite`), "1");
    assert.equal(shouldShowLinkSafety({ visitor: true, actor, inviteCode: "abc", storage: store }), null);

    // Another account on the same browser still sees its own first-visit card.
    assert.equal(shouldShowLinkSafety({ visitor: true, actor: "p256:04other", inviteCode: "xyz", storage: store }), "invite");
    // Plain browser-key mode tracks its own dismissal separately.
    assert.equal(shouldShowLinkSafety({ visitor: true, actor, storage: store }), "browser");
    dismissLinkSafety(actor, "browser", store);
    assert.equal(shouldShowLinkSafety({ visitor: true, actor, storage: store }), null);
  });

  it("degrades safely when localStorage throws", () => {
    assert.equal(isLinkSafetyDismissed(actor, "invite", brokenStorage), false);
    assert.doesNotThrow(() => dismissLinkSafety(actor, "invite", brokenStorage));
  });
});

describe("copy-link and QR code generation", () => {
  it("generates a real scannable SVG QR code for lowercase invite URLs", () => {
    const url = "https://strut.stakwork.com/?app=book-scanner-v2&public=1&invite_code=k7m9p2x4";
    const svg = urlQrSvg(url);
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '), "valid SVG root with viewBox");
    assert.ok(svg.includes('<rect width="') && svg.includes('fill="#fff"'), "white quiet-zone background");
    assert.ok(svg.includes('<path d="M') && svg.includes('fill="#000"'), "dark QR modules path");
    assert.notEqual(svg, urlQrSvg("https://strut.stakwork.com/?app=book-scanner-v2&public=1&invite_code=different"));
  });

  it("copies invite URL via clipboard API and reports false when unavailable or rejected", async () => {
    let copied = "";
    assert.equal(
      await copyText("https://strut.example/?invite_code=k7m9p2x4", {
        writeText: async (s) => {
          copied = s;
        },
      }),
      true,
    );
    assert.equal(copied, "https://strut.example/?invite_code=k7m9p2x4");
    assert.equal(await copyText("https://strut.example/", undefined), false);
    assert.equal(
      await copyText("https://strut.example/", {
        writeText: async () => {
          throw new Error("denied");
        },
      }),
      false,
    );
  });
});

describe("UI contracts: layering, copy, branding tokens, and component structure", () => {
  const webRoot = path.resolve(import.meta.dirname);

  it("first-visit card has no Copy link or Show QR buttons and uses strut brand CSS vars at z-index 5", () => {
    const cardSrc = fs.readFileSync(path.join(webRoot, "components/LinkSafetyCard.tsx"), "utf8");
    assert.ok(!cardSrc.includes("copyLink") && !cardSrc.includes("showQr") && !cardSrc.includes("urlQrSvg"), "first-visit card must not include Copy link or Show QR");
    assert.ok(cardSrc.includes("linkSafetyGotIt"), "first-visit card has single Got it button");

    const css = fs.readFileSync(path.join(webRoot, "styles/components.css"), "utf8");
    const backdropMatch = css.match(/\.link-safety-backdrop\s*\{[^}]*\}/);
    assert.ok(backdropMatch, "link-safety-backdrop rule exists");
    assert.ok(backdropMatch[0].includes("z-index: 5;"), "link-safety-backdrop sits at z-index: 5 (above AccountWidget 4, below CameraSheet 6)");
    assert.ok(backdropMatch[0].includes("backdrop-filter: blur("), "softly blurred backdrop");

    const cardRule = css.match(/\.link-safety-card\s*\{[^}]*\}/);
    assert.ok(cardRule, "link-safety-card rule exists");
    assert.ok(cardRule[0].includes("var(--surface)") && cardRule[0].includes("var(--border)") && cardRule[0].includes("var(--r-lg)"), "styled with strut brand CSS variables");
  });

  it("AccountWidget removes cluttered labels and includes quiet recovery section with Copy link and Show QR", () => {
    const widgetSrc = fs.readFileSync(path.join(webRoot, "components/AccountWidget.tsx"), "utf8");
    assert.ok(!widgetSrc.includes("words.held"), "Pending review / Held row removed");
    assert.ok(!widgetSrc.includes("words.withdrawable"), "Available to withdraw / Withdrawable row removed");
    assert.ok(!widgetSrc.includes("words.withdrawLightningHint"), "Pays to any Lightning wallet clutter removed");
    assert.ok(widgetSrc.includes('data-testid="account-balance"'), "clean balance card present");
    assert.ok(widgetSrc.includes('data-testid="account-recovery"'), "quiet recovery section present");
    assert.ok(widgetSrc.includes('data-testid="account-copy-link"'), "Copy link button present");
    assert.ok(widgetSrc.includes('data-testid="account-show-qr"'), "Show QR button present");
  });

  it("Spanish translations use natural phrasing for both modes and the Account panel", () => {
    assert.equal(HOST_WORDS.en.linkSafetyInviteTitle, "Keep your link safe");
    assert.equal(HOST_WORDS.en.linkSafetyInviteKeepTitle, "Save your link");
    assert.equal(HOST_WORDS.en.linkSafetyBrowserTitle, "Saved on this browser only");
    assert.equal(HOST_WORDS.es.linkSafetyInviteTitle, "Mantén tu enlace seguro");
    assert.equal(HOST_WORDS.es.linkSafetyInviteKeepTitle, "Guarda este enlace");
    assert.equal(HOST_WORDS.es.linkSafetyBrowserTitle, "Guardado solo en este navegador");
    assert.equal(HOST_WORDS.es.linkSafetyGotIt, "Entendido");
    assert.equal(HOST_WORDS.es.accountLinkTitle, "El enlace de tu cuenta");
    assert.equal(HOST_WORDS.es.copyLink, "Copiar enlace");
    assert.equal(HOST_WORDS.es.showQr, "Ver QR");
  });
});
