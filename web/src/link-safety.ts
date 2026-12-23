// ── Web visitor link-safety & recovery helpers ─────────────────────────────
// Pure logic for the first-visit link-safety card (AppHost.tsx) and the
// quiet account-recovery section in AccountWidget.tsx.
//
// Two web sign-in modes (both `p256:` actors, never shown inside Peel):
//  - `invite`: opened with `?invite_code=...` (or stored under
//    `localStorage["strut.inviteCode:" + app]` by api.ts). The link is the
//    person's key: saving it recovers on any phone; sharing it exposes the
//    account and balance.
//  - `browser`: plain browser-key (`method: "key"`, no invite). Non-extractable
//    key in IndexedDB: stays in this browser only.

import qrcode from "qrcode-generator";

/** Same key `web/src/api.ts` persists on no-Peel invite sign-in. */
export const INVITE_CODE_KEY = "strut.inviteCode:";

/** Per-account dismissal marker for the first-visit link-safety card. */
export const LINK_SAFETY_DISMISSED_KEY = "strut.linkSafetyDismissed:";

export type WebAccountMode = "invite" | "browser";

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "setItem">;

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** The active invite code for `appName`: URL `?invite_code=` first, else
 *  `localStorage["strut.inviteCode:" + appName]`. */
export function inviteCodeOf(
  appName: string,
  href: string | undefined = typeof location !== "undefined" ? location.href : undefined,
  storage: ReadStorage | undefined = browserStorage(),
): string | undefined {
  if (href) {
    try {
      const inUrl = new URL(href).searchParams.get("invite_code")?.trim();
      if (inUrl) return inUrl;
    } catch {
      // Malformed href; fall through to storage.
    }
  }
  try {
    const stored = storage?.getItem(INVITE_CODE_KEY + appName)?.trim();
    if (stored) return stored;
  } catch {
    // Storage unavailable.
  }
  return undefined;
}

/** The app's URL with `invite_code` intact, for Copy link and Show QR.
 *  Undefined when no invite code is active or no base URL is available. */
export function inviteUrlOf(
  appName: string,
  href: string | undefined = typeof location !== "undefined" ? location.href : undefined,
  storage: ReadStorage | undefined = browserStorage(),
): string | undefined {
  const code = inviteCodeOf(appName, href, storage);
  if (!code || !href) return undefined;
  try {
    const u = new URL(href);
    u.searchParams.set("invite_code", code);
    return u.toString();
  } catch {
    return undefined;
  }
}

/** Which web link-safety mode applies to this visitor, or `null` when none
 *  should be shown (non-visitor, inside Peel, or not a `p256:` web actor). */
export function webAccountMode(o: {
  visitor: boolean;
  actor?: string;
  walletName?: string;
  inviteCode?: string;
}): WebAccountMode | null {
  if (!o.visitor) return null;
  if (o.walletName?.trim() === "Peel") return null;
  if (!o.actor || !o.actor.startsWith("p256:")) return null;
  return o.inviteCode ? "invite" : "browser";
}

function dismissedKey(actor: string, mode: WebAccountMode): string {
  return `${LINK_SAFETY_DISMISSED_KEY}${actor}:${mode}`;
}

/** Whether the first-visit link-safety card has already been dismissed for
 *  this browser account and mode. */
export function isLinkSafetyDismissed(
  actor: string,
  mode: WebAccountMode,
  storage: ReadStorage | undefined = browserStorage(),
): boolean {
  try {
    return storage?.getItem(dismissedKey(actor, mode)) === "1";
  } catch {
    return false;
  }
}

/** Persist dismissal of the first-visit link-safety card so it only shows on
 *  first visit. */
export function dismissLinkSafety(
  actor: string,
  mode: WebAccountMode,
  storage: WriteStorage | undefined = browserStorage(),
): void {
  try {
    storage?.setItem(dismissedKey(actor, mode), "1");
  } catch {
    // Storage unavailable.
  }
}

/** Whether to show the first-visit link-safety card right now, and in which
 *  mode (`"invite"` or `"browser"`), or `null` when suppressed/dismissed. */
export function shouldShowLinkSafety(o: {
  visitor: boolean;
  actor?: string;
  walletName?: string;
  inviteCode?: string;
  storage?: ReadStorage;
}): WebAccountMode | null {
  const mode = webAccountMode(o);
  if (!mode || !o.actor) return null;
  if (isLinkSafetyDismissed(o.actor, mode, o.storage)) return null;
  return mode;
}

/** Generate a real, scannable SVG QR code for any URL (Byte mode, error
 *  correction M, 4-module white quiet zone). */
export function urlQrSvg(url: string): string {
  const qr = qrcode(0, "M");
  qr.addData(url, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    }
  }
  const size = n + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** Copy text to the clipboard; returns true when the write succeeded. */
export async function copyText(
  text: string,
  clipboard: { writeText?: (s: string) => Promise<void> } | undefined = typeof navigator !== "undefined" ? navigator.clipboard : undefined,
): Promise<boolean> {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
