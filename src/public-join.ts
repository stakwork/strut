/**
 * `GET /public/join` (plans/human-steps.md §5.8): the page a worker invite's
 * link opens, `https://<public view>/public/join#action=i&d=…&c=…&a=…`. One
 * static page, answered without the key like the rest of `/public/*`. The
 * invite rides after `#`, which a browser never sends, so no server — this
 * one included — sees it; the page's script reads it from `location.hash`.
 *
 * - **On Android** it shows "Open in Peel": the invite as Chrome's
 *   `intent://` form of `sphinx.chat://?action=i&…` for Peel's package. With
 *   Peel installed, Peel opens it (a new user signs up with the invite, then
 *   Peel opens the worker app named by `a=`; an existing user goes straight
 *   to it). Without, Chrome goes to `S.browser_fallback_url`: the newest APK
 *   on stakwork/peel-android's GitHub releases, which the page looks up
 *   (falling back to the releases page). Nothing carries an intent across an
 *   install, so each tap also COPIES the invite link (`sphinx.chat://?…`):
 *   a Peel opened with no account and no invite reads it off the clipboard
 *   (peel-android's onboarding), and a new worker goes from install to
 *   signup to the worker app without coming back here. There is one
 *   button: a Peel that missed the invite (too old to read the clipboard) is
 *   sent it by tapping the same button again. It is a link the person taps:
 *   Chrome opens an app from a page only on a gesture, and writes the
 *   clipboard only on one.
 * - **On an iPhone or iPad** (iPadOS reports as a Mac with touch points) it
 *   shows two links in the dock: "Get Peel" (Peel iOS is on TestFlight only,
 *   `PEEL_IOS_TESTFLIGHT`, with a hint that Apple's TestFlight app comes
 *   first) and "Open in Peel" (`peel://join?<q>`, the same query as Android's
 *   `sphinx.chat://?<q>`; Peel iOS does not use `sphinx.chat://` because the
 *   Sphinx iOS app registers it too). Both taps copy `sphinx.chat://?<q>`,
 *   exactly as Android's does, for a Peel with no account to read on first
 *   launch. Neither navigation is prevented.
 * - **Anywhere else** it says to open the link on a phone and draws
 *   a QR code of its own URL, invite included, with qrcode-generator's
 *   browser build served beside it (`/public/join/qrcode.js`).
 * - **In the worker's language** (plans/i18n.md): English or Spanish, the
 *   link's `?lang=`, else the `join_lang` cookie, else the browser's first
 *   `Accept-Language` — what `navigator.language` says, so the page speaks
 *   as the Worker app Peel opens next will. A two-button switcher
 *   ("English · Español", top right) sets that cookie (Path=/public/join, a
 *   year) and reloads the page with `?lang=`, the invite's `#…` kept. The
 *   words are the page's HTML alone; the script holds none, so one hash pins
 *   it in every language.
 * - **An invitation card**: the employer's initial (the server name's),
 *   "‹name› invites you", and on Android a dock pinned to the bottom with
 *   "Open in Peel" (on an iPhone, "Get Peel" and "Open in Peel"); elsewhere the QR code in
 *   the card.
 *
 * Chrome's `intent://` form (developer.chrome.com, "Android Intents with
 * Chrome"): `intent://<what follows the scheme's ://>#Intent;scheme=<the
 * scheme>;package=<app id>;S.browser_fallback_url=<URL, percent-encoded>;end`.
 * Android rebuilds the data URI as `<scheme>:` + everything between
 * `intent:` and `#Intent;`, so the invite's query goes in as it is (its
 * `a=` already percent-encoded, no `#` in it) and only the fallback URL,
 * a value inside the fragment's `;`-separated extras, is encoded. A fallback
 * is followed only when it is http(s).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

/** Mirror of `@strut/kit/folds`'s `LANGS`, `LANG_LABELS`, and `langOf`
 *  (engine code does not import `kit/` at runtime; `invites.test.ts` pins parity). */
export const JOIN_LANGS = ["en", "es", "de", "zh-Hans", "zh-Hant"] as const;
export type JoinLang = (typeof JOIN_LANGS)[number];
export const JOIN_LANG_LABELS: Readonly<Record<JoinLang, string>> = {
  en: "English",
  es: "Español",
  de: "Deutsch",
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
};
function langOf(locale?: string | null): JoinLang {
  const parts = (locale ?? "").trim().replace(/_/g, "-").toLowerCase().split("-").filter(Boolean);
  const primary = parts[0] ?? "";
  if (primary === "es") return "es";
  if (primary === "de") return "de";
  if (primary === "en") return "en";
  if (primary === "zh") {
    const rest = parts.slice(1);
    if (rest.includes("hant") || rest.includes("cht")) return "zh-Hant";
    if (rest.includes("hans") || rest.includes("chs")) return "zh-Hans";
    if (rest.includes("tw") || rest.includes("hk") || rest.includes("mo")) return "zh-Hant";
    return "zh-Hans";
  }
  return "en";
}

/** Peel Android's application id. */
export const PEEL_ANDROID_PACKAGE = "com.sphinx.peel";
/** Where Peel Android ships: its GitHub releases, newest first. */
export const PEEL_ANDROID_RELEASES = "https://github.com/stakwork/peel-android/releases/latest";
/** The newest release's assets, read by the page (GitHub's API answers any origin). */
export const PEEL_ANDROID_LATEST_API = "https://api.github.com/repos/stakwork/peel-android/releases/latest";

/** Peel iPhone's public TestFlight link (needs Apple's TestFlight app first). */
export const PEEL_IOS_TESTFLIGHT = "https://testflight.apple.com/join/mFsg7Gkb";

/** The page's script: plain JS, run as it is in the browser (and in
 *  public-join.test.ts against a stand-in `document`). */
export const JOIN_SCRIPT = `(function () {
  var PKG = ${JSON.stringify(PEEL_ANDROID_PACKAGE)};
  var RELEASES = ${JSON.stringify(PEEL_ANDROID_RELEASES)};
  var TESTFLIGHT = ${JSON.stringify(PEEL_IOS_TESTFLIGHT)};
  var LATEST = ${JSON.stringify(PEEL_ANDROID_LATEST_API)};
  var ALLOWED_LANGS = ${JSON.stringify(JOIN_LANGS)};
  var show = function (id) { document.getElementById(id).hidden = false; };
  // The language switcher: remember the choice, then reload with it, the hash kept.
  var sel = document.getElementById("lang-select");
  if (sel) {
    sel.onchange = function () {
      var l = sel.value;
      if (ALLOWED_LANGS.indexOf(l) < 0) return;
      document.cookie = "join_lang=" + l + "; Path=/public/join; Max-Age=31536000; SameSite=Lax";
      var keep = location.search.slice(1).split("&").filter(function (p) { return p && !/^lang=/.test(p); });
      keep.push("lang=" + l);
      location.replace(location.pathname + "?" + keep.join("&") + location.hash);
    };
  }
  // The invite, as the app takes it after "sphinx.chat://?".
  var q = location.hash.slice(1).replace(/^sphinx\\.chat:\\/\\/\\?/i, "");
  if (!/^action=i&/.test(q) || !/(^|&)d=[^&]+/.test(q) || /[#\\s]/.test(q)) { document.getElementById("card").hidden = true; show("bad"); return; }
  // The page's language rides along into the worker app's link: the invite's single a= section is
  // that app's URL, whose locale is ?lang= else the browser's. An explicit en selection
  // (?lang=en or join_lang=en cookie) also rides along so Peel on a non-en phone keeps en;
  // an auto-detected en page leaves it to Peel's own locale.
  var lang = document.documentElement && document.documentElement.lang;
  var explicitEn = lang === "en" && (/(?:^|[?&])lang=en(?:[-_][^&]*)?(?:&|$)/i.test(location.search || "") || /(?:^|;\\s*)join_lang=en(?:;|$)/.test(document.cookie || ""));
  if (lang && (lang !== "en" || explicitEn)) {
    try {
      var parts = q.split("&");
      var at = -1, n = 0;
      for (var j = 0; j < parts.length; j++) if (/^a=/.test(parts[j])) { n++; at = j; }
      if (n === 1) {
        var app = decodeURIComponent(parts[at].slice(2));
        var u = new URL(app);
        if (!u.searchParams.has("lang")) {
          u.searchParams.append("lang", lang);
          parts[at] = "a=" + encodeURIComponent(u.toString());
          q = parts.join("&");
        }
      }
    } catch (e) {}
  }
  // A tap that gets or opens the app also hands it the invite, through the clipboard.
  var copy = function () {
    try { navigator.clipboard.writeText("sphinx.chat://?" + q).catch(function () {}); } catch (e) {}
  };
  // Visible fallbacks: buttons that copy text, with execCommand when the clipboard API
  // is missing or refuses. Labels come in data attributes (this script is the same in
  // every language, its hash is the CSP's).
  var wireCopy = function (btn, text) {
    if (!btn) return;
    var labelEl = btn.querySelector ? (btn.querySelector("span") || btn) : btn;
    var label = labelEl.textContent;
    var done = function () {
      labelEl.textContent = btn.getAttribute("data-copied") || label;
      setTimeout(function () { labelEl.textContent = label; }, 2000);
    };
    var old = function () {
      try {
        var inp = document.createElement("input");
        inp.readOnly = true;
        inp.value = text;
        inp.style.position = "absolute";
        inp.style.left = "-9999px";
        document.body.appendChild(inp);
        inp.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(inp);
        if (ok) done();
      } catch (e) {}
    };
    btn.onclick = function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, old);
        else old();
      } catch (e) { old(); }
    };
  };
  wireCopy(document.getElementById("copy"), "sphinx.chat://?" + q);
  wireCopy(document.getElementById("copy-link"), location.href);
  if (/Android/i.test(navigator.userAgent)) {
    var point = function (fallback) {
      var href = "intent://?" + q + "#Intent;scheme=sphinx.chat;package=" + PKG + ";S.browser_fallback_url=" + encodeURIComponent(fallback) + ";end";
      document.getElementById("open").href = href;
    };
    point(RELEASES);
    document.getElementById("open").onclick = copy;
    show("android");
    // The newest APK itself, so no app yet is one tap to download.
    fetch(LATEST, { headers: { accept: "application/vnd.github+json" }, credentials: "omit", referrerPolicy: "no-referrer" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (rel) {
        var assets = (rel && rel.assets) || [];
        for (var i = 0; i < assets.length; i++) {
          var url = assets[i] && assets[i].browser_download_url;
          if (typeof url === "string" && /^https:\\/\\/github\\.com\\/stakwork\\/peel-android\\/releases\\/download\\/[^?#]+\\.apk$/.test(url)) { point(url); return; }
        }
      })
      .catch(function () {});
  } else if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    document.getElementById("testflight").href = TESTFLIGHT;
    document.getElementById("open-ios").href = "peel://join?" + q;
    document.getElementById("testflight").onclick = copy;
    document.getElementById("open-ios").onclick = copy;
    show("ios");
  } else {
    show("elsewhere");
    var s = document.createElement("script");
    s.src = "join/qrcode.js";
    s.onload = function () {
      var qr = qrcode(0, "M");
      qr.addData(location.href);
      qr.make();
      document.getElementById("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
    };
    document.head.appendChild(s);
  }
})();`;

const STYLE = `
:root { color-scheme: light dark; --fg: #1c1917; --bg: #fafaf9; --muted: #78716c; --accent: #ea580c; --line: #e7e5e4; --card: #fff; }
@media (prefers-color-scheme: dark) { :root { --fg: #fafaf9; --bg: #0c0a09; --muted: #a8a29e; --accent: #fb923c; --line: #292524; --card: #1c1917; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 24rem; min-height: 100vh; margin: 0 auto; padding: 3.5rem 1rem 0; display: flex; flex-direction: column; gap: 1rem; }
.lang { position: absolute; top: 0.75rem; right: 0.75rem; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.25rem; font-size: 0.8rem; }
.lang select { font: inherit; color: var(--fg); background: var(--card); border: 1px solid var(--line); padding: 0.25rem 0.5rem; border-radius: 0.5rem; cursor: pointer; }
.lang a { font: inherit; color: var(--muted); background: none; border: 0; padding: 0.2rem 0.4rem; border-radius: 0.4rem; cursor: pointer; text-decoration: none; }
.lang a[aria-current="true"] { color: var(--fg); font-weight: 700; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 20px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08); text-align: center; padding: 28px 22px 22px; overflow: hidden; }
.avatar { width: 64px; height: 64px; margin: 0 auto 14px; border-radius: 50%; background: linear-gradient(135deg, var(--accent), #be123c); color: #fff; font-size: 1.7rem; font-weight: 700; display: flex; align-items: center; justify-content: center; }
h1 { font-size: 1.6rem; line-height: 1.2; margin: 0.25rem 0; }
p { margin: 0; }
a { color: var(--accent); text-underline-offset: 2px; }
.muted { color: var(--muted); font-size: 0.9rem; }
#qr { width: 170px; margin: 1.25rem auto 0.75rem; }
#qr svg { width: 100%; height: auto; background: #fff; border-radius: 0.5rem; }
.perf { border-top: 2px dashed var(--line); margin: 1.25rem -22px 1rem; }
.meta { font-size: 0.8rem; color: var(--muted); }
.link-fallback { margin-top: 1.35rem; padding-top: 1rem; border-top: 1px solid var(--line); font-size: 0.84rem; color: var(--muted); display: flex; align-items: center; justify-content: center; gap: 0.35rem; flex-wrap: wrap; }
.copy-link { appearance: none; background: none; border: 0; padding: 0.15rem 0.3rem; margin: -0.15rem -0.15rem; border-radius: 6px; font: inherit; font-weight: 500; color: var(--fg); cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem; text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 3px; }
.copy-link:hover { color: var(--accent); text-decoration-color: var(--accent); }
#elsewhere:not([hidden]) ~ .mobile-only { display: none; }
#bad { text-align: center; }
#android, #ios { position: sticky; bottom: 0; margin-top: auto; padding: 2rem 0 1.25rem; text-align: center; background: linear-gradient(to bottom, transparent, var(--bg) 40%); display: flex; flex-direction: column; gap: 0.6rem; }
.copy { display: inline-block; padding: 0.45rem 1.1rem; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--fg); font: inherit; font-size: 0.875rem; font-weight: 500; cursor: pointer; }
.copy:hover { border-color: var(--muted); }
.button { display: block; padding: 17px; border-radius: 999px; background: var(--accent); color: #fff; font-weight: 700; text-decoration: none; }
.cta { margin-top: 1.25rem; }
[hidden] { display: none !important; }
`;

/** TestFlight's App Store page, linked from the hint. */
const IOS_TESTFLIGHT_APP = "https://apps.apple.com/app/testflight/id899247664";

/** The page's words, per language: English the type, so a missing or
 *  misshaped Spanish message fails tsc. Plain text, put in as it is. */
const en = {
  invited: "You're invited",
  invites: (name: string) => `${name} invites you`,
  withThem: "to join their team on Peel.",
  generic: "to join a team on Peel.",
  desktopHint: "Open this invite on your phone to get started with Peel.",
  from: "From",
  open: "Open in Peel",
  installs: "No Peel yet? This button downloads it and keeps your invite.",
  getPeel: "Get Peel",
  tfHint: "Peel for iPhone needs Apple's TestFlight app first:",
  tfApp: "get TestFlight",
  haveIt: "Already have Peel? Open it with your invite.",
  scan: "Scan with your phone",
  qr: "A QR code of this invite's link",
  bad: "This link has no invite in it. Ask whoever sent it for a new one.",
  expired: "Invite link expired",
  expiredHint: "This invite link is no longer valid. Ask whoever sent it for a new one.",
  claimed: "Invite already claimed",
  claimedHint: "This invite has already been used. If you already accepted it, open Peel to continue. Otherwise, ask whoever sent it for a new invite.",
  openPeel: "Open Peel",
  pwaClaimedHint: "This invite has already been used. If you already accepted it, open Tasks to continue. Otherwise, ask whoever sent it for a new invite.",
  openTasks: "Open Tasks",
  language: "Language",
  noCamera: "No camera?",
  copyLink: "Copy link",
  copiedLink: "Copied",
  copyInvite: "Copy invite",
  copied: "Copied",
};
type JoinWords = typeof en;
/** Neutral Latin American Spanish, `tú` (plans/i18n.md). */
const es: JoinWords = {
  invited: "Tienes una invitación",
  invites: (name) => `${name} te invita`,
  withThem: "a unirte a su equipo en Peel.",
  generic: "para unirte a un equipo en Peel.",
  desktopHint: "Abre esta invitación en tu teléfono para comenzar con Peel.",
  from: "De",
  open: "Abrir en Peel",
  installs: "¿Aún no tienes Peel? Este botón lo descarga y guarda tu invitación.",
  getPeel: "Obtener Peel",
  tfHint: "Peel para iPhone necesita primero la app TestFlight de Apple:",
  tfApp: "obtener TestFlight",
  haveIt: "¿Ya tienes Peel? Ábrelo con tu invitación.",
  scan: "Escanea el código con tu teléfono",
  qr: "Un código QR del enlace de esta invitación",
  bad: "Este enlace no tiene ninguna invitación. Pídele uno nuevo a quien te lo envió.",
  expired: "Enlace de invitación vencido",
  expiredHint: "Este enlace de invitación ya no es válido. Pídele uno nuevo a quien te lo envió.",
  claimed: "Invitación ya reclamada",
  claimedHint: "Esta invitación ya fue usada. Si ya la aceptaste, abre Peel para continuar. Si no, pídele una nueva invitación a quien te la envió.",
  openPeel: "Abrir Peel",
  pwaClaimedHint: "Esta invitación ya fue usada. Si ya la aceptaste, abre Tasks para continuar. Si no, pídele una nueva invitación a quien te la envió.",
  openTasks: "Abrir Tasks",
  language: "Idioma",
  noCamera: "¿Sin cámara?",
  copyLink: "Copiar enlace",
  copiedLink: "Copiado",
  copyInvite: "Copiar invitación",
  copied: "Copiada",
};
const zhHans: JoinWords = {
  invited: "你收到了一份邀请",
  invites: (name) => `${name} 邀请你`,
  withThem: "加入他们在 Peel 上的团队。",
  generic: "加入 Peel 上的团队。",
  desktopHint: "请在手机上打开此邀请以开始使用 Peel。",
  from: "来自",
  open: "在 Peel 中打开",
  installs: "还没有 Peel？点击此按钮下载并保留你的邀请。",
  getPeel: "获取 Peel",
  tfHint: "iPhone 版 Peel 需要先安装 Apple 的 TestFlight 应用：",
  tfApp: "获取 TestFlight",
  haveIt: "已有 Peel？使用你的邀请打开它。",
  scan: "用手机扫描二维码",
  qr: "此邀请链接的二维码",
  bad: "此链接中没有邀请信息。请向发送者索要新链接。",
  expired: "邀请链接已过期",
  expiredHint: "此邀请链接已失效。请向发送者索要新链接。",
  claimed: "邀请已被领取",
  claimedHint: "此邀请已被使用。如果你已接受，请打开 Peel 继续。否则，请向发送者索要新邀请。",
  openPeel: "打开 Peel",
  pwaClaimedHint: "此邀请已被使用。如果你已接受，请打开 Tasks 继续。否则，请向发送者索要新邀请。",
  openTasks: "打开 Tasks",
  language: "语言",
  noCamera: "没有相机？",
  copyLink: "复制链接",
  copiedLink: "已复制",
  copyInvite: "复制邀请",
  copied: "已复制",
};
const zhHant: JoinWords = {
  invited: "你收到了一份邀請",
  invites: (name) => `${name} 邀請你`,
  withThem: "加入他們在 Peel 上的團隊。",
  generic: "加入 Peel 上的團隊。",
  desktopHint: "請在手機上開啟此邀請以開始使用 Peel。",
  from: "來自",
  open: "在 Peel 中開啟",
  installs: "還沒有 Peel？點擊此按鈕下載並保留你的邀請。",
  getPeel: "取得 Peel",
  tfHint: "iPhone 版 Peel 需要先安裝 Apple 的 TestFlight 應用程式：",
  tfApp: "取得 TestFlight",
  haveIt: "已有 Peel？使用你的邀請開啟它。",
  scan: "用手機掃描 QR 碼",
  qr: "此邀請連結的 QR 碼",
  bad: "此連結中沒有邀請資訊。請向發送者索取新連結。",
  expired: "邀請連結已過期",
  expiredHint: "此邀請連結已失效。請向發送者索取新連結。",
  claimed: "邀請已被領取",
  claimedHint: "此邀請已被使用。如果你已接受，請開啟 Peel 繼續。否則，請向發送者索取新邀請。",
  openPeel: "開啟 Peel",
  pwaClaimedHint: "此邀請已被使用。如果你已接受，請開啟 Tasks 繼續。否則，請向發送者索取新邀請。",
  openTasks: "開啟 Tasks",
  language: "語言",
  noCamera: "沒有相機？",
  copyLink: "複製連結",
  copiedLink: "已複製",
  copyInvite: "複製邀請",
  copied: "已複製",
};
const de: JoinWords = {
  invited: "Du bist eingeladen",
  invites: (name) => `${name} lädt dich ein`,
  withThem: "ihrem Team auf Peel beizutreten.",
  generic: "einem Team auf Peel beizutreten.",
  desktopHint: "Öffne diese Einladung auf deinem Handy, um mit Peel loszulegen.",
  from: "Von",
  open: "In Peel öffnen",
  installs: "Noch kein Peel? Dieser Button lädt es herunter und behält deine Einladung.",
  getPeel: "Peel holen",
  tfHint: "Peel für iPhone benötigt zuerst Apples TestFlight-App:",
  tfApp: "TestFlight holen",
  haveIt: "Hast du Peel schon? Öffne es mit deiner Einladung.",
  scan: "Mit dem Handy scannen",
  qr: "Ein QR-Code für diesen Einladungslink",
  bad: "Dieser Link enthält keine Einladung. Bitte die Person, die ihn dir geschickt hat, um einen neuen.",
  expired: "Einladungslink abgelaufen",
  expiredHint: "Dieser Einladungslink ist nicht mehr gültig. Bitte die Person, die ihn dir geschickt hat, um einen neuen.",
  claimed: "Einladung bereits eingelöst",
  claimedHint: "Diese Einladung wurde bereits verwendet. Falls du sie schon angenommen hast, öffne Peel, um fortzufahren. Andernfalls bitte die Person, die sie dir geschickt hat, um eine neue Einladung.",
  openPeel: "Peel öffnen",
  pwaClaimedHint: "Diese Einladung wurde bereits verwendet. Falls du sie schon angenommen hast, öffne Tasks, um fortzufahren. Andernfalls bitte die Person, die sie dir geschickt hat, um eine neue Einladung.",
  openTasks: "Tasks öffnen",
  language: "Sprache",
  noCamera: "Keine Kamera?",
  copyLink: "Link kopieren",
  copiedLink: "Kopiert",
  copyInvite: "Einladung kopieren",
  copied: "Kopiert",
};
const JOIN_WORDS = { en, es, de, "zh-Hans": zhHans, "zh-Hant": zhHant } satisfies Record<JoinLang, JoinWords>;

/** The page's language: the link's `?lang=`, else the `join_lang` cookie
 *  (the switcher's), else the browser's first choice in `Accept-Language`
 *  (its `navigator.language`); English when none is one the page speaks.
 *  `es-MX` → `es`, `zh-TW` → `zh-Hant`, `zh-CN` → `zh-Hans`.
 *  A bad `lang=` falls to English, a bad cookie is ignored. */
export function joinLang(lang?: string | null, acceptLanguage?: string | null, cookie?: string | null): JoinLang {
  if (lang?.trim()) return langOf(lang);
  const saved = /(?:^|;\s*)join_lang=([^;]*)/.exec(cookie ?? "")?.[1]?.trim();
  const fromCookie = saved && (JOIN_LANGS as readonly string[]).includes(saved) ? (saved as JoinLang) : undefined;
  return fromCookie ?? langOf(acceptLanguage?.split(",")[0]?.split(";")[0]);
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Crisp envelope icon for the neutral avatar (consistent sizing across fonts/OSes). */
const ENVELOPE_SVG = `<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`;
/** Subtle copy icon for the desktop link fallback. */
const COPY_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;

/** The page for a server with a name (its brand's, src/brand.ts): "Acme
 *  invites you", HTML-escaped, in its title and heading; without one,
 *  "You're invited". In `lang`'s words, its three faces hidden until the
 *  script picks one. The script is the same in each, so is its hash. */
export function joinPage(name?: string, lang: JoinLang = "en"): string {
  const w = JOIN_WORDS[lang];
  const n = name?.trim();
  const heading = n ? w.invites(escape(n)) : w.invited;
  const initial = n ? escape([...n][0]!.toUpperCase()) : ENVELOPE_SVG;
  const options = JOIN_LANGS.map((l) => `<option value="${l}"${l === lang ? " selected" : ""}>${JOIN_LANG_LABELS[l]}</option>`).join("");
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${heading}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="lang"><select id="lang-select" aria-label="${w.language}">${options}</select></div>
<main>
<div id="card" class="card">
<div class="avatar" aria-hidden="true">${initial}</div>
<h1>${heading}</h1>
<div id="elsewhere" hidden>
<p class="muted">${w.desktopHint}</p>
<div id="qr" role="img" aria-label="${w.qr}"></div>
<p><b>${w.scan}</b></p>
<div class="link-fallback"><span>${w.noCamera}</span><button type="button" id="copy-link" class="copy-link" data-copied="${w.copiedLink}">${COPY_ICON_SVG}<span>${w.copyLink}</span></button></div>
</div>
<div class="mobile-only">
<p class="muted">${n ? w.withThem : w.generic}</p>
<div class="perf"></div>
<button type="button" id="copy" class="copy" data-copied="${w.copied}">${w.copyInvite}</button>
</div>
</div>
<p id="bad" hidden>${w.bad}</p>
<div id="android" hidden>
<a id="open" class="button" href="#">${w.open}</a>
<p class="muted">${w.installs}</p>
</div>
<div id="ios" hidden>
<a id="testflight" class="button" href="#">${w.getPeel}</a>
<p class="muted">${w.tfHint} <a href="${IOS_TESTFLIGHT_APP}">${w.tfApp}</a></p>
<a id="open-ios" class="button" href="#">${w.open}</a>
<p class="muted">${w.haveIt}</p>
</div>
</main>
<script>${JOIN_SCRIPT}</script>
</body>
</html>
`;
}

/** The page in English, for a server with no name. */
export const JOIN_PAGE = joinPage();

/** Shared static card shell for `joinExpiredPage` and `joinClaimedPage`:
 *  matches `joinPage`'s invitation card, with no script (language switches by link). */
function joinStatusPage(o: { name?: string | undefined; lang: JoinLang; title: string; hint: string; cta?: { href: string; label: string } }): string {
  const w = JOIN_WORDS[o.lang];
  const n = o.name?.trim();
  const initial = n ? escape([...n][0]!.toUpperCase()) : ENVELOPE_SVG;
  const link = (l: JoinLang, label: string) =>
    `<a href="?lang=${l}"${l === o.lang ? ' aria-current="true"' : ""}>${label}</a>`;
  const meta = n ? `\n<div class="perf"></div>\n<div class="meta">${w.from} <b>${escape(n)}</b></div>` : "";
  const cta = o.cta ? `\n<a class="button cta" href="${escape(o.cta.href)}">${o.cta.label}</a>` : "";
  return `<!doctype html>
<html lang="${o.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${o.title}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="lang" role="group" aria-label="${w.language}">${JOIN_LANGS.map((l) => link(l, JOIN_LANG_LABELS[l])).join(" · ")}</div>
<main>
<div id="card" class="card">
<div class="avatar" aria-hidden="true">${initial}</div>
<h1>${o.title}</h1>
<p class="muted">${o.hint}</p>${meta}${cta}
</div>
</main>
</body>
</html>
`;
}

/** The page for an expired, cancelled or unknown invite link (`GET /public/i/:code`):
 *  matches `joinPage`'s invitation card, with no script (language switches by link). */
export function joinExpiredPage(name?: string, lang: JoinLang = "en"): string {
  const w = JOIN_WORDS[lang];
  return joinStatusPage({ name, lang, title: w.expired, hint: w.expiredHint });
}

/** The page for an already-claimed invite link (`GET /public/i/:code`):
 *  tells the worker the invite was used and links to Peel to continue. */
export function joinClaimedPage(name?: string, lang: JoinLang = "en", peelLink = "peel://"): string {
  const w = JOIN_WORDS[lang];
  return joinStatusPage({ name, lang, title: w.claimed, hint: w.claimedHint, cta: { href: peelLink, label: w.openPeel } });
}

/** The page for an already-claimed PWA invite link (`GET /i/:code`):
 *  tells the worker the invite was used and links directly to Tasks. */
export function joinPwaClaimedPage(name?: string, lang: JoinLang = "en", tasksLink = "/"): string {
  const w = JOIN_WORDS[lang];
  return joinStatusPage({ name, lang, title: w.claimed, hint: w.pwaClaimedHint, cta: { href: tasksLink, label: w.openTasks } });
}

/** Headers for `joinExpiredPage`: never cached, no script, language varies on Accept-Language and cookie. */
export const JOIN_EXPIRED_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  vary: "accept-language, cookie",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
});

/** The page's headers: its own inline script alone (by hash) and the QR
 *  library beside it; the one request it makes, GitHub's release lookup.
 *  Its language follows the cookie and `Accept-Language`, so a cache keys on both. */
export const JOIN_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-cache",
  vary: "accept-language, cookie",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": [
    "default-src 'none'",
    `script-src 'self' 'sha256-${createHash("sha256").update(JOIN_SCRIPT).digest("base64")}'`,
    "style-src 'unsafe-inline'",
    `connect-src ${new URL(PEEL_ANDROID_LATEST_API).origin}`,
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
});

let qrScript: Promise<string> | undefined;
/** qrcode-generator's browser build (a global `qrcode`), read once. */
export function joinQrScript(): Promise<string> {
  qrScript ??= readFile(createRequire(import.meta.url).resolve("qrcode-generator"), "utf8");
  return qrScript;
}
