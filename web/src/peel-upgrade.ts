// ── Self-serve web-to-Peel upgrade helpers ─────────────────────────────────
// Pure logic for the Account panel's "Move to Peel" section (AccountWidget.tsx),
// PeelUpgradeSheet.tsx, and ?upgrade_token= capture in Peel (AppHost.tsx /
// visitor-signin.ts). Kept pure so every state transition and edge case is
// unit-tested without a DOM.

import { HOST_WORDS, type HostWords } from "./words";

/** Mirror of `ActiveUpgradeInvite` in `src/payments/peel-upgrade.ts`. */
export interface ActiveUpgradeInvite {
  code: string;
  status: "sending" | "ready";
  sats: number;
  msat: number;
  feeMsat: number;
  chargedMsat: number;
  app: string;
  link?: string;
  shortLink?: string;
  createdAt?: string;
}

/** Mirror of `PeelUpgradeStatus` in `src/payments/peel-upgrade.ts`. */
export interface PeelUpgradeStatus {
  available: boolean;
  why?: "off" | "no_wallet" | "no_invites" | "not_browser_key" | "already_linked";
  linked: boolean;
  eligible: boolean;
  payoutOut: boolean;
  minSats: number;
  minMsat: number;
  maxSats: number;
  feeSats: number;
  feeMsat: number;
  withdrawableMsat: number;
  transferSats: number;
  transferMsat: number;
  chargedMsat: number;
  remainingMsat: number;
  active?: ActiveUpgradeInvite;
}

/** Mirror of `PeelUpgradeCreated` in `src/payments/peel-upgrade.ts`. */
export interface PeelUpgradeCreated extends ActiveUpgradeInvite {
  existing: boolean;
}

/** Mirror of `PeelUpgradeCancelResult` in `src/payments/peel-upgrade.ts`. */
export interface PeelUpgradeCancelResult {
  code: string;
  status: string;
  refunded: boolean;
}

/** Error returned by the upgrade / link routes, carrying the server's `code`. */
export class PeelUpgradeApiError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "PeelUpgradeApiError";
  }
}

/** Message signed by the browser P-256 key to create a Peel upgrade invite.
 *  Must stay identical to `peelUpgradeMessage` in `src/payments/peel-upgrade.ts`. */
export function peelUpgradeMessage(challenge: string, app: string, msat: number): string {
  return `strut-peel-upgrade:${challenge}:${app}:${msat}`;
}

/** Message signed by the browser P-256 key to cancel an unredeemed Peel upgrade invite.
 *  Must stay identical to `peelUpgradeCancelMessage` in `src/payments/peel-upgrade.ts`. */
export function peelUpgradeCancelMessage(challenge: string, code: string): string {
  return `strut-peel-upgrade-cancel:${challenge}:${code}`;
}

/** What the Account panel's "Move to Peel" section should render. */
export type PeelUpgradePanelView =
  | { kind: "hidden" }
  | { kind: "active"; active: ActiveUpgradeInvite }
  | { kind: "eligible"; transferMsat: number; feeMsat: number; remainingMsat: number }
  | { kind: "payout_out" }
  | { kind: "progress"; currentMsat: number; neededMsat: number; remainingMsat: number; percent: number };

/** Compute the Account panel's Move-to-Peel state. Hidden inside Peel, for
 *  non-`p256:` actors, when unavailable, or when already linked. */
export function peelUpgradePanelView(
  status: PeelUpgradeStatus | null | undefined,
  o: { actor?: string; walletName?: string },
): PeelUpgradePanelView {
  if (o.walletName?.trim() === "Peel") return { kind: "hidden" };
  if (!o.actor || !o.actor.startsWith("p256:")) return { kind: "hidden" };
  if (!status || !status.available || status.linked) return { kind: "hidden" };
  if (status.active) return { kind: "active", active: status.active };
  if (status.eligible && status.transferMsat > 0) {
    return {
      kind: "eligible",
      transferMsat: status.transferMsat,
      feeMsat: status.feeMsat,
      remainingMsat: status.remainingMsat,
    };
  }
  if (status.payoutOut) return { kind: "payout_out" };
  const neededMsat = Math.max(0, status.minMsat + status.feeMsat);
  const currentMsat = Math.max(0, status.withdrawableMsat);
  const remainingMsat = Math.max(0, neededMsat - currentMsat);
  const percent = neededMsat > 0 ? Math.min(100, Math.round((currentMsat / neededMsat) * 100)) : 0;
  return { kind: "progress", currentMsat, neededMsat, remainingMsat, percent };
}

export type PeelUpgradePlatform = "android" | "ios" | "desktop";

/** Detect platform for handoff presentation (Android / iOS / Desktop QR). */
export function detectUpgradePlatform(
  ua: string | undefined = typeof navigator !== "undefined" ? navigator.userAgent : undefined,
): PeelUpgradePlatform {
  const s = ua ?? "";
  if (/android/i.test(s)) return "android";
  if (/iphone|ipad|ipod/i.test(s)) return "ios";
  return "desktop";
}

/** Read `?upgrade_token=` from the host URL (placed there by `/public/join`'s `a=`). */
export function readUpgradeToken(
  href: string | undefined = typeof location !== "undefined" ? location.href : undefined,
): string | undefined {
  if (!href) return undefined;
  try {
    const token = new URL(href).searchParams.get("upgrade_token")?.trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/** Remove `upgrade_token` from the host URL without reloading the page.
 *  Returns true if the parameter was present and stripped. */
export function stripUpgradeToken(
  href: string | undefined = typeof location !== "undefined" ? location.href : undefined,
  historyObj: Pick<History, "replaceState"> | undefined = typeof history !== "undefined" ? history : undefined,
): boolean {
  if (!href || !historyObj) return false;
  try {
    const u = new URL(href);
    if (!u.searchParams.has("upgrade_token")) return false;
    u.searchParams.delete("upgrade_token");
    historyObj.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
    return true;
  } catch {
    return false;
  }
}

/** Translate a server/client upgrade error into a clear localized message. */
export function peelUpgradeErrorText(err: unknown, w: HostWords = HOST_WORDS.en): string {
  const code = err instanceof PeelUpgradeApiError ? err.code : undefined;
  switch (code) {
    case "already_linked":
      return w.peelErrAlreadyLinked;
    case "account_has_history":
      return w.peelErrAccountHasHistory;
    case "wallet_unavailable":
    case "wallet_short":
    case "wallet_refused":
    case "no_invites":
    case "no_pay_credential":
    case "payouts_off":
      return w.peelErrWalletUnavailable;
    case "below_minimum":
    case "over_balance":
      return w.peelErrBelowMin;
    case "payout_out":
      return w.peelErrPayoutOut;
    case "already_used":
      return w.peelErrAlreadyUsed;
    case "not_cancellable":
      return w.peelErrNotCancellable;
    case "no_browser_key":
      return w.peelErrNoBrowserKey;
    default:
      return err instanceof Error ? err.message : String(err);
  }
}
