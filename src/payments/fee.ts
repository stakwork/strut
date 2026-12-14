/**
 * The routing-fee cap a withdrawal is paid with (plans/paid-runs.md §8).
 * Pure and browser-safe: the Withdraw dialog shows the same figure the
 * route sends (payer.ts re-exports it).
 */

/** The Sphinx LSP's own routing-fee limit for an invoice of `msat` (CLN
 *  `pay`'s defaults, sphinx `wasm/daemon/src/wallet.ts` `lspFeeCapMsat`):
 *  0.5% of the amount, or 5 sats when that is more. The daemon refuses a
 *  `max_fee_msat` below it (`max_fee_too_low`). */
export function lspFeeFloorMsat(msat: number): number {
  return Math.max(5000, Math.floor(msat * 0.005));
}

/** The cap a withdrawal is paid with when the person names none: the LSP's
 *  own limit, which is also the most the daemon's LSP ever charges, so a
 *  higher one would buy nothing. An NWC wallet is shown the same figure. */
export function defaultMaxFeeMsat(msat: number): number {
  return lspFeeFloorMsat(msat);
}

/** The cap a worker's payout is keysent with when their Sphinx address is on
 *  the wallet's own LSP: paid inside its mixer, which charges no routing
 *  fee, so the daemon takes any cap (sphinx `wasm/daemon`, `POST /keysend`).
 *  None, where elsewhere it is `defaultMaxFeeMsat`: the worker takes out all
 *  of it. (1 sat was held back at first, and left 1 sat behind every time,
 *  under the minimum, since the fee is 0.) */
export const OWN_LSP_FEE_MSAT = 0;
