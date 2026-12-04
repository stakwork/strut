// What the steps this page calls answer (specs/API.md §17.1, §18–§19), as it reads them.
import type { SellingSurface } from "@strut/kit/folds";

export interface PublicView {
  surface: SellingSurface;
  missing?: { workflows?: string[]; apps?: string[] };
}

export interface EarningsRow {
  key: string;
  calls: number;
  failed: number;
  earned: number;
  cost: number;
  margin: number;
}

export interface EarningsByItem {
  rows: EarningsRow[];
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

/** An app on this server (`selling/apps`). */
export interface AppChoice {
  name: string;
  title: string;
  description?: string;
  /** An admin's app: never one to make public. */
  admin?: true;
  /** The page anyone opens, once the app is public. */
  link?: string;
}

/** The first day of this month, UTC: the rows' "this month". */
export function monthStart(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/** The ledger's row for a workflow. */
export const rowFor = (view: EarningsByItem | undefined, name: string): EarningsRow | undefined => view?.rows.find((r) => r.key === `workflow:${name}`);
