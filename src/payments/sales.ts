/**
 * SALES: this server's PUBLIC PACKAGES sold for a fixed price in sats, paid
 * into its own wallet (the plan "Buy for N sats on index.stadeum.ai", item 1).
 * Buying unlocks nothing: install stays open to everyone, and a sale is a
 * way to pay the lister.
 *
 * - PRICES: whole sats per package, set by an admin (Selling's "Packages
 *   for sale"), kept on file (`<dataDir>/payments/prices.json`, plain JSON:
 *   a price is public). No price: not for sale. Only a package in this
 *   server's public catalog can have one, and only those are offered. A
 *   change tells `changed`, so the indexes that list this server read it
 *   again.
 * - THE INVOICE is made by the wallet's RECEIVE side at the moment of Buy,
 *   for the price on file (never the caller's), described `Buy
 *   <publisher/name>`, ten minutes. It is recorded in the ledger as it is
 *   made (`saleInvoice`), so a read by its payment hash knows its package.
 * - BOOKED once it settled (`saleSettled`, what settled): when the buyer's
 *   page reads it (`read`, the wallet's `lookup`), or by the SWEEP
 *   (`check`, every minute and before Earnings reads the books), which
 *   reads what the wallet `received` since the oldest open invoice, so a
 *   sale whose page closed early is still booked. Invoices never paid are
 *   forgotten a day past their expiry.
 * - Strangers ask for invoices: each address may ask `invoicesPerMinute`
 *   (the credit challenge's allowance), on top of the `/public` budget.
 *
 * Whose door each is (the `/public/buy` routes anyone's, prices an admin's)
 * is the routes'; this is the work.
 */

import { existsSync, mkdirSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkPaymentHash, isLightningError, MAX_RECEIVED, type LightningCapability } from "./lightning.js";
import type { LedgerStore, Sale } from "./ledger.js";

/** The prices, under the data directory. */
export const PRICES_FILE = join("payments", "prices.json");
/** How long a sale's invoice stays payable. */
export const SALE_EXPIRY_SECS = 10 * 60;
/** The most a package may cost: 0.1 bitcoin. */
export const PRICE_MAX_SATS = 10_000_000;
/** Invoices one address may ask for in a minute (the credit challenge's). */
export const SALE_INVOICES_PER_MINUTE = 20;
/** How often `start()` sweeps. */
export const SALE_CHECK_MS = 60_000;
/** An invoice never paid is forgotten this long past its expiry. */
export const SALE_FORGET_AFTER_MS = 24 * 60 * 60_000;
/** The most pages of `received` one sweep reads. */
const SWEEP_PAGES = 20;

/** What a sale's invoice says it is for. */
export const saleDescription = (pkg: string) => `Buy ${pkg}`;

export type SaleState = "pending" | "settled" | "expired";

/** `GET /public/buy`: what anyone may buy here. */
export interface SalesOffer {
  /** This server has a wallet to be paid into. */
  on: boolean;
  /** Its public packages that have a price. */
  packages: Array<{ package: string; sats: number }>;
}

/** `GET /packages/prices`: every public package, with its price when it has one. */
export interface PricesView {
  on: boolean;
  packages: Array<{ package: string; sats?: number }>;
}

/** `POST /public/buy`'s answer. */
export interface SaleInvoice {
  invoice: string;
  payment_hash: string;
  sats: number;
  /** ISO 8601. */
  expires: string;
}

/** `GET /public/buy/:payment_hash`'s answer. */
export interface SaleView {
  package: string;
  sats: number;
  state: SaleState;
}

export type SaleErrorCode = "bad_price" | "not_public" | "not_for_sale" | "unknown_sale" | "wallet_off" | "wallet_unavailable" | "too_many_invoices";

/** A refusal: the route answers `status` with `{ error, code }`. */
export class SaleError extends Error {
  constructor(
    readonly status: 400 | 404 | 429 | 503,
    readonly code: SaleErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "SaleError";
  }
}

export interface SalesDeps {
  /** The wallet's receive side now, or null with no wallet. */
  lightning: () => LightningCapability | null;
  /** The ledger, opened (made) for a sale. */
  ledger: () => Promise<LedgerStore>;
  /** The ledger only where one is: a read never makes the file. */
  ledgerIfAny: () => Promise<LedgerStore | null>;
  /** The packages this server made public (its public catalog's). */
  publicPackages: () => Promise<string[]>;
  /** Where the prices are kept; none → memory. */
  file?: string;
  /** Told after a price changed. */
  changed?: () => void;
  invoicesPerMinute?: number;
  now?: () => number;
}

export interface Sales {
  /** Every public package with its price: an admin's view. */
  prices(): Promise<PricesView>;
  /** Set a public package's price in whole sats, or take it off sale (null). */
  setPrice(pkg: string, sats: number | null): Promise<PricesView>;
  /** What anyone may buy here. */
  offer(): Promise<SalesOffer>;
  /** An invoice for a package's price, from `who` (an address). */
  buy(pkg: string, who: string): Promise<SaleInvoice>;
  /** Where one sale stands, by its payment hash; booked once it settled. */
  read(paymentHash: string): Promise<SaleView>;
  /** Book every open sale the wallet received; forget the long expired. */
  check(): Promise<{ booked: number; forgotten: number }>;
  /** Run `check()` every `ms` while the process lives. */
  start(ms?: number): void;
  stop(): void;
}

/** A whole number of sats from 1 to `PRICE_MAX_SATS`, or a sentence why not. */
export function priceProblem(sats: unknown): string | undefined {
  if (typeof sats !== "number" || !Number.isSafeInteger(sats) || sats <= 0) return "sats is a whole number of sats above 0, or null to take it off sale";
  if (sats > PRICE_MAX_SATS) return `sats is at most ${PRICE_MAX_SATS.toLocaleString("en-US")} (0.1 bitcoin)`;
  return undefined;
}

/** The most packages read from another server's offer. */
export const OFFER_MAX = 1000;

/** Another server's `GET /public/buy` as a stranger's answer, checked:
 *  `on` a boolean, and each package a name with a price `priceProblem`
 *  accepts (the rest left out). Undefined when it is no offer at all. */
export function salesOfferOf(raw: unknown): SalesOffer | undefined {
  const o = raw as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object" || typeof o["on"] !== "boolean" || !Array.isArray(o["packages"])) return undefined;
  const packages: SalesOffer["packages"] = [];
  for (const p of (o["packages"] as unknown[]).slice(0, OFFER_MAX)) {
    const item = p as Record<string, unknown> | null;
    const pkg = item?.["package"];
    const sats = item?.["sats"];
    if (typeof pkg === "string" && pkg.length <= 200 && !priceProblem(sats)) packages.push({ package: pkg, sats: sats as number });
  }
  return { on: o["on"], packages };
}

export function createSales(deps: SalesDeps): Sales {
  const now = deps.now ?? Date.now;
  const perMinute = deps.invoicesPerMinute ?? SALE_INVOICES_PER_MINUTE;
  let memory: Record<string, number> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<{ booked: number; forgotten: number }> | null = null;
  const inflight = new Map<string, Promise<SaleView>>();
  const asks = new Map<string, { minute: number; n: number }>();

  const load = async (): Promise<Record<string, number>> => {
    if (memory) return memory;
    if (!deps.file || !existsSync(deps.file)) return (memory = {});
    try {
      const parsed = JSON.parse(await readFile(deps.file, "utf8")) as unknown;
      memory = {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [pkg, sats] of Object.entries(parsed)) if (!priceProblem(sats)) memory[pkg] = sats as number;
      }
    } catch (err) {
      console.warn(`[sales] ${deps.file} could not be read (${err instanceof Error ? err.message : String(err)}); nothing is for sale`);
      memory = {};
    }
    return memory;
  };
  const save = (next: Record<string, number>): Promise<void> => {
    memory = next;
    if (!deps.file) return Promise.resolve();
    const file = deps.file;
    const done = writes.then(async () => {
      const dir = dirname(file);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, JSON.stringify(memory, null, 2), { mode: 0o600 });
      await rename(tmp, file);
    });
    writes = done.catch(() => {});
    return done;
  };

  /** Public packages with a price, by name. */
  const forSale = async (): Promise<Map<string, number>> => {
    const prices = await load();
    const out = new Map<string, number>();
    for (const pkg of (await deps.publicPackages()).sort()) if (prices[pkg] !== undefined) out.set(pkg, prices[pkg]!);
    return out;
  };

  /** One more invoice for `who` this minute: within the allowance? */
  const mayAsk = (who: string): boolean => {
    const minute = Math.floor(now() / 60_000);
    const at = asks.get(who);
    if (!at || at.minute !== minute) {
      if (asks.size > 10_000) for (const [k, v] of asks) if (v.minute !== minute) asks.delete(k);
      asks.set(who, { minute, n: 1 });
      return true;
    }
    return ++at.n <= perMinute;
  };

  const viewOf = (s: Sale, state: SaleState): SaleView => ({ package: s.package, sats: Math.floor(s.msat / 1000), state });
  const byClock = (s: Sale): SaleView => viewOf(s, now() >= s.expires ? "expired" : "pending");

  const readOnce = async (hash: string): Promise<SaleView> => {
    const unknown = () => new SaleError(404, "unknown_sale", `no sale ${hash} here`);
    const ledger = await deps.ledgerIfAny();
    const sale = ledger ? await ledger.saleOf(hash) : undefined;
    if (!ledger || !sale) throw unknown();
    if (sale.settled !== undefined) return viewOf(sale, "settled");
    const lightning = deps.lightning();
    if (!lightning) return byClock(sale);
    try {
      const found = await lightning.lookup(hash);
      if (found.state === "settled") {
        const settledAt = found.settled_at ? Date.parse(found.settled_at) : NaN;
        const booked = await ledger.saleSettled({ paymentHash: hash, msat: found.msat && found.msat > 0 ? found.msat : sale.msat, at: Number.isFinite(settledAt) ? settledAt : now() });
        return viewOf(booked, "settled");
      }
      if (found.state === "expired") return viewOf(sale, "expired");
      return byClock(sale);
    } catch {
      // The wallet cannot say now (or no longer knows it): the clock does.
      return byClock(sale);
    }
  };

  const service: Sales = {
    async prices() {
      const prices = await load();
      const packages = (await deps.publicPackages()).sort().map((pkg) => ({ package: pkg, ...(prices[pkg] !== undefined ? { sats: prices[pkg] } : {}) }));
      return { on: deps.lightning() !== null, packages };
    },

    async setPrice(pkg, sats) {
      if (sats !== null) {
        const problem = priceProblem(sats);
        if (problem) throw new SaleError(400, "bad_price", problem);
      }
      if (!(await deps.publicPackages()).includes(pkg)) throw new SaleError(404, "not_public", `${pkg} is not one of this server's public packages: make it public before you sell it`);
      const prices = await load();
      if ((prices[pkg] ?? null) !== sats) {
        const next = { ...prices };
        if (sats === null) delete next[pkg];
        else next[pkg] = sats;
        await save(next);
        deps.changed?.();
      }
      return service.prices();
    },

    async offer() {
      return { on: deps.lightning() !== null, packages: [...(await forSale())].map(([pkg, sats]) => ({ package: pkg, sats })) };
    },

    async buy(pkg, who) {
      const sats = (await forSale()).get(pkg);
      if (sats === undefined) throw new SaleError(404, "not_for_sale", `${pkg} is not for sale here`);
      const lightning = deps.lightning();
      if (!lightning) throw new SaleError(503, "wallet_off", "this server has no wallet to be paid into");
      if (!mayAsk(who)) throw new SaleError(429, "too_many_invoices", `too many invoices: ${perMinute} a minute`);
      let inv;
      try {
        inv = await lightning.makeInvoice({ msat: sats * 1000, description: saleDescription(pkg), expirySecs: SALE_EXPIRY_SECS });
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new SaleError(503, "wallet_unavailable", `the server's wallet cannot make an invoice just now (${why.replace(/^wallet_unavailable: /, "")})`);
      }
      const at = now();
      const parsed = Date.parse(inv.expires);
      const expires = Number.isFinite(parsed) ? parsed : at + SALE_EXPIRY_SECS * 1000;
      await (await deps.ledger()).saleInvoice({ paymentHash: inv.payment_hash, package: pkg, msat: sats * 1000, at, expires });
      return { invoice: inv.invoice, payment_hash: inv.payment_hash, sats, expires: new Date(expires).toISOString() };
    },

    read(paymentHash) {
      let hash: string;
      try {
        hash = checkPaymentHash(paymentHash);
      } catch {
        return Promise.reject(new SaleError(404, "unknown_sale", "a sale is named by its payment hash, 64 hex characters"));
      }
      const going = inflight.get(hash);
      if (going) return going;
      const run = readOnce(hash).finally(() => inflight.delete(hash));
      inflight.set(hash, run);
      return run;
    },

    async check() {
      if (checking) return checking;
      checking = (async () => {
        const ledger = await deps.ledgerIfAny();
        if (!ledger) return { booked: 0, forgotten: 0 };
        const open = await ledger.openSales();
        let booked = 0;
        const lightning = deps.lightning();
        if (open.length && lightning) {
          const want = new Set(open.map((s) => s.paymentHash));
          let since = new Date(Math.min(...open.map((s) => s.at))).toISOString();
          try {
            for (let page = 0; page < SWEEP_PAGES && want.size; page++) {
              const got = await lightning.received({ since, limit: MAX_RECEIVED });
              for (const p of got) {
                if (!want.has(p.payment_hash)) continue;
                const at = Date.parse(p.at);
                await ledger.saleSettled({ paymentHash: p.payment_hash, msat: p.msat, at: Number.isFinite(at) ? at : now() });
                want.delete(p.payment_hash);
                booked++;
              }
              if (got.length < MAX_RECEIVED) break;
              since = got[got.length - 1]!.at;
            }
          } catch (err) {
            if (!isLightningError(err) || err.code !== "wallet_unavailable") console.warn(`[sales] the wallet's payments could not be read: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const forgotten = await ledger.forgetSales({ before: now() - SALE_FORGET_AFTER_MS });
        return { booked, forgotten };
      })();
      try {
        return await checking;
      } finally {
        checking = null;
      }
    },

    start(ms = SALE_CHECK_MS) {
      if (timer) return;
      timer = setInterval(() => void service.check().catch(() => {}), ms);
      timer.unref?.();
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
  return service;
}
