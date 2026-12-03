// What the steps this page calls answer (specs/API.md §17.1, §18–§19), as it reads them.
import type { SellingSurface } from "@strut/kit/folds";

export interface PublicView {
  surface: SellingSurface;
  missing?: { workflows?: string[] };
}

export interface EarningsRow {
  key: string;
  calls: number;
  failed: number;
  earned: number;
  cost: number;
  margin: number;
}

/** A package's sales in sats (`earnings/read`'s `sold.packages`). */
export interface SoldPackage {
  package: string;
  count: number;
  msat: number;
}

export interface EarningsByItem {
  rows: EarningsRow[];
  sold?: { packages: SoldPackage[] };
}

/** `selling/prices` and `selling/set-price`: every public package, with its
 *  price in sats when it is for sale. */
export interface PricesView {
  on: boolean;
  packages: Array<{ package: string; sats?: number }>;
}

export interface WalletInfo {
  provider: "sphinx" | "nwc" | null;
  receive: boolean;
  host?: boolean;
}

export interface WorkflowChoice {
  name: string;
  description?: string;
}

/** The first day of this month, UTC: the rows' "this month". */
export function monthStart(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/** The ledger's row for a workflow. */
export const rowFor = (view: EarningsByItem | undefined, name: string): EarningsRow | undefined => view?.rows.find((r) => r.key === `workflow:${name}`);
