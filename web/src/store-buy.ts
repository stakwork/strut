// ── The store's Buy sheet, its pure parts ──────────────────────────────────
//
// A package the index says is for sale — `buy: { at, sats }` on its page,
// read off the box that lists it (src/packages/index.ts) — shows "Buy for N
// sats" beside Install. The sheet asks THE BOX for an invoice (`POST
// <at>/public/buy`, src/payments/sales.ts), from the visitor's browser with
// no credential: the price is the box's, and the invoice it makes is what is
// paid, so where the box and the index disagree the box wins. The sats go to
// the box's own wallet. The sheet then asks the box every `BUY_CHECK_MS`
// until the invoice is paid. Buying unlocks nothing: install stays open to
// everyone.
//
// Pure, so the root test run covers it (store-buy.test.ts);
// ./components/BuySheet wires it.

import { formatSats } from "./visitor-pay";

/** How often the sheet asks the box whether the invoice is paid. */
export const BUY_CHECK_MS = 3000;
/** Checks in a row the box did not answer before the sheet says so. */
export const BUY_QUIET_CHECKS = 2;

/** The button. */
export const buyLabel = (sats: number): string => `Buy for ${formatSats(sats)}`;

/** Who sells it, for the sheet's words. */
export interface BuyWho {
  /** The package, `publisher/name`. */
  pkg: string;
  publisher: string;
}

/** A box's invoice for one package. */
export interface BuyInvoice {
  invoice: string;
  payment_hash: string;
  sats: number;
  expires?: string;
}

export const notAnswering = (publisher: string): string => `${publisher}'s server isn't answering right now.`;

/** The box's answer to `POST /public/buy` (status 0: no answer at all),
 *  read: the invoice, or what to tell the buyer — `down` when the box (or
 *  its wallet) cannot be reached, so trying again later may work. */
export function invoiceOf(status: number, body: unknown, who: BuyWho): { invoice: BuyInvoice } | { error: string; down: boolean } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (status === 200) {
    const invoice = b["invoice"];
    const hash = b["payment_hash"];
    const sats = b["sats"];
    if (typeof invoice === "string" && /^ln\w+$/i.test(invoice) && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && typeof sats === "number" && Number.isSafeInteger(sats) && sats > 0) {
      return { invoice: { invoice, payment_hash: hash, sats, ...(typeof b["expires"] === "string" ? { expires: b["expires"] } : {}) } };
    }
    return { error: notAnswering(who.publisher), down: true };
  }
  const code = typeof b["code"] === "string" ? b["code"] : "";
  if (status === 404 && code === "not_for_sale") return { error: `${who.pkg} isn't for sale right now.`, down: false };
  if (status === 503 && code === "wallet_off") return { error: `${who.publisher}'s server has no wallet to be paid into right now.`, down: false };
  if (status === 503 && code === "wallet_unavailable") return { error: `${who.publisher}'s wallet isn't answering right now.`, down: true };
  if (status === 429) return { error: "Too many invoices were asked from here. Try again in a minute.", down: false };
  return { error: notAnswering(who.publisher), down: true };
}

export type BuyState = "pending" | "settled" | "expired";

/** The box's answer to `GET /public/buy/:payment_hash`, read: where the
 *  purchase stands, or undefined when the box did not say (ask again). */
export function saleStateOf(status: number, body: unknown): BuyState | undefined {
  if (status !== 200 || !body || typeof body !== "object") return undefined;
  const state = (body as Record<string, unknown>)["state"];
  return state === "pending" || state === "settled" || state === "expired" ? state : undefined;
}

/** A Lightning wallet in the browser (WebLN), when there is one. */
export interface BrowserWallet {
  enable(): Promise<unknown>;
  sendPayment(invoice: string): Promise<unknown>;
}
export function browserWalletOf(win: unknown): BrowserWallet | undefined {
  const w = (win as { webln?: Record<string, unknown> } | null | undefined)?.webln;
  return w && typeof w["enable"] === "function" && typeof w["sendPayment"] === "function" ? (w as unknown as BrowserWallet) : undefined;
}
