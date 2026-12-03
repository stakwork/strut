// ── What a worker typed into the withdraw sheet (plans/browser-workers.md) ──
//
// One field takes a Lightning address or an invoice. This reads it as the
// server will: an invoice's amount is the withdrawal's; an address is paid
// the amount the page asked for, else the most one may ask now. Pure: the
// sheet (components/WithdrawSheet.tsx) draws what this says, and the server
// checks all of it again (src/payments/payouts.ts).
import { decodeBolt11 } from "../../src/payments/bolt11.js";
import { defaultMaxFeeMsat } from "../../src/payments/fee.js";
import { parseLightningAddress } from "../../src/payments/lightning-address.js";
import type { PayoutDestination } from "./visitor-signin";

export type WithdrawRead =
  /** Nothing typed yet. */
  | { kind: "empty" }
  /** A withdrawal of `msat` that can go, and the most its fee may come to;
   *  `address` when it is a Lightning address, to remember. */
  | { kind: "ready"; to: PayoutDestination; msat: number; feeMsat: number; address?: string }
  /** Why it can't: not an address or an invoice, an invoice with no amount
   *  or one that ran out, or an amount over the most or under the least. */
  | { kind: "bad"; why: "unknown" | "no_amount" | "expired" | "over" | "under" };

export function readWithdrawTo(text: string, o: { maxMsat: number; minMsat: number; msat?: number; now?: number }): WithdrawRead {
  const typed = text.trim();
  if (!typed) return { kind: "empty" };
  const amount = (msat: number, to: PayoutDestination, address?: string): WithdrawRead =>
    msat > o.maxMsat ? { kind: "bad", why: "over" } : msat < o.minMsat ? { kind: "bad", why: "under" } : { kind: "ready", to, msat, feeMsat: defaultMaxFeeMsat(msat), ...(address ? { address } : {}) };
  const a = parseLightningAddress(typed);
  if (a) {
    const msat = Math.min(typeof o.msat === "number" && o.msat > 0 ? o.msat : o.maxMsat, o.maxMsat);
    return amount(msat, { address: a.address, msat }, a.address);
  }
  let inv;
  try {
    inv = decodeBolt11(typed);
  } catch {
    return { kind: "bad", why: "unknown" };
  }
  if (inv.msat === undefined) return { kind: "bad", why: "no_amount" };
  if (inv.expiresAt * 1000 <= (o.now ?? Date.now())) return { kind: "bad", why: "expired" };
  return amount(inv.msat, { invoice: inv.invoice });
}
