/**
 * REPORTS AND TAKEDOWNS (plans/store-keeps-the-file.md, item 2; rulings d3,
 * q3): anyone reports a package on the store, and the index's owner takes
 * down a release, a package or a whole publisher.
 *
 * A REPORT is open (`POST /index/reports`, budgeted per address): a package
 * the store shows, the release the reporter saw when they name one, and why
 * in a sentence. The owner reads them in the Index tab (`GET /index/reports`)
 * and dismisses each once dealt with. At most `REPORTS_MAX` wait: past that
 * the store takes no more (`report_busy`) until the owner has read them.
 *
 * A TAKEDOWN is the owner's (`POST /index/kept/:key/takedown`): a publisher
 * key, and a package of it or one release of that package, or neither (the
 * whole publisher), with the reason. From that moment what it covers is
 * hidden from the store's search, its pages and its Concept pages
 * (./index.ts), the files the store keeps for it answer `410
 * kept_taken_down` with the reason (./index-kept.ts), and a publisher taken
 * down sends the store nothing more. Copies already installed are never
 * touched: nothing here reaches another strut. After `days`
 * (`STRUT_INDEX_TAKEDOWN_DAYS`, 30) its kept files are deleted (`sweep`); the
 * takedown stays, so what it covers stays hidden. `restore` lifts it: within
 * the days everything is as it was; after them the files come back with the
 * publisher's next send.
 *
 * CLOSING: `close()` waits for a sweep under way (it stops before its next
 * takedown) and the changes being written, and no sweep starts after, so
 * nothing is deleted once it returns; the index's own `close()` calls it.
 *
 * An owner's DELIST of a kept row (`DELETE /index/:prefix`, ./index.ts
 * `removeRow`) is a takedown of its publisher when it was the key's last
 * kept row, with the reason `delisted`: its kept files go after the same
 * days, and the key, listed again, stays hidden until the owner restores it.
 *
 * On disk under `<indexDir>/`: `reports.json` and `takedowns.json`, each
 * written whole, one change at a time.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Z32_KEY } from "./card.js";
import { PACKAGE_DIGEST, PACKAGE_NAME } from "./format.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The days a takedown's kept files are kept before they are deleted (ruling q3). */
export const TAKEDOWN_DAYS = 30;
/** Reports from one address a minute. */
export const REPORTS_PER_MINUTE = 10;
/** Reports waiting for the owner, at most. */
export const REPORTS_MAX = 500;
/** A report's body, at most. */
export const REPORT_MAX_BYTES = 2048;
/** A reason, a sentence: at most this many characters. */
export const REASON_MAX = 500;

/** `STRUT_INDEX_TAKEDOWN_DAYS`, in days (decimals allowed, 0 deletes at the
 *  next sweep); a value that is not a number of 0 or more throws, as the
 *  index's other settings do at boot. */
export function takedownDaysFromEnv(env: Record<string, string | undefined>): number | undefined {
  const raw = env["STRUT_INDEX_TAKEDOWN_DAYS"]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`STRUT_INDEX_TAKEDOWN_DAYS is a number of days, 0 or more, not ${JSON.stringify(raw)}`);
  return n;
}

export interface Report {
  id: string;
  package: string;
  /** The publisher key the store showed it under when it was reported. */
  key: string;
  /** The release the reporter saw. */
  digest?: string;
  reason: string;
  at: string;
}

/** What a takedown covers: a publisher, a package of it, or one release of that package. */
export interface TakedownTarget {
  key: string;
  package?: string;
  digest?: string;
}

export interface Takedown extends TakedownTarget {
  reason: string;
  at: string;
  by?: string;
  /** When its kept files are deleted. */
  until: string;
  /** When they were. */
  deletedAt?: string;
}

/** The takedown that covers a publisher (key alone), a package or a release, if any. */
export type TakedownOf = (key: string, pkg?: string, digest?: string) => Takedown | undefined;

/** Error code → HTTP status for the report and takedown routes. */
export const TAKEDOWN_ERROR_STATUS: Record<string, 400 | 404 | 429> = {
  report_invalid: 400,
  report_unknown: 404,
  report_busy: 429,
  takedown_invalid: 400,
  takedown_unknown: 404,
};

export interface TakedownsDeps {
  /** `<indexDir>`. */
  dir: string;
  days: number;
  /** The key a package is shown under on the store (with that release among
   *  its releases, when one is named), or nothing: only what it shows is reported. */
  keyOf(pkg: string, digest?: string): Promise<string | undefined>;
  /** Whether the key holds a row here or keeps files here. */
  known(key: string): Promise<boolean>;
  /** Delete the kept files a takedown covers. */
  deleteFiles(target: TakedownTarget): Promise<void>;
  /** A takedown was lifted: read the key's catalog again. */
  onRestore?(key: string): void;
  now?: () => number;
}

export interface Takedowns {
  /** The days a takedown's files are kept. */
  readonly days: number;
  /** Anyone's report of a package the store shows. */
  report(body: unknown): Promise<Report>;
  /** The owner's view: the reports waiting, newest first, and every takedown, newest first. */
  list(): Promise<{ reports: Report[]; takedowns: Takedown[]; days: number }>;
  /** The owner has dealt with a report. */
  dismiss(id: string): Promise<boolean>;
  /** The takedowns now, as a lookup. */
  of(): Promise<TakedownOf>;
  /** Take down a publisher, a package or a release; again on the same target replaces it. */
  takeDown(target: TakedownTarget & { reason: string; by?: string }): Promise<Takedown>;
  /** Lift the takedown of exactly that target. */
  restore(target: TakedownTarget): Promise<Takedown>;
  /** Delete the kept files of every takedown past its days; returns those swept. None after `close`. */
  sweep(): Promise<Takedown[]>;
  /** Wait for a sweep under way and the changes being written, and start no sweep after. */
  close(): Promise<void>;
}

const sameTarget = (a: TakedownTarget, b: TakedownTarget) => a.key === b.key && a.package === b.package && a.digest === b.digest;

/** A target as sent, checked; `code` names the error. */
function targetOf(raw: Record<string, unknown>, code: string): TakedownTarget {
  const { key, package: pkg, digest } = raw;
  if (typeof key !== "string" || !Z32_KEY.test(key)) throw new Error(`${code}: the key is a publisher's public key in z-base-32 (52 characters)`);
  if (pkg !== undefined && (typeof pkg !== "string" || !PACKAGE_NAME.test(pkg))) throw new Error(`${code}: package is a package's name, publisher/name`);
  if (digest !== undefined && (typeof digest !== "string" || !PACKAGE_DIGEST.test(digest))) throw new Error(`${code}: digest is a release's digest, sha256:<64 hex>`);
  if (digest !== undefined && pkg === undefined) throw new Error(`${code}: a release is named with its package`);
  return { key, ...(pkg !== undefined ? { package: pkg } : {}), ...(digest !== undefined ? { digest } : {}) };
}

/** A reason as sent: a sentence, trimmed. */
function reasonOf(raw: unknown, code: string): string {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (!reason || reason.length > REASON_MAX) throw new Error(`${code}: reason is why, in a sentence of at most ${REASON_MAX} characters`);
  return reason;
}

/** What a takedown covers, in words: `<key>`, `acme/linear`, `acme/linear at sha256:…`. */
export function takedownWords(t: TakedownTarget): string {
  return t.package ? (t.digest ? `${t.package} at ${t.digest}` : t.package) : `the publisher ${t.key}`;
}

export function createTakedowns(deps: TakedownsDeps): Takedowns {
  const reportsFile = join(deps.dir, "reports.json");
  const takedownsFile = join(deps.dir, "takedowns.json");
  const now = () => deps.now?.() ?? Date.now();

  const readList = async <T>(file: string): Promise<T[]> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as T[];
    } catch (err: any) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
  };
  const writeList = async (file: string, list: unknown[]) => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify(list));
    await rename(tmp, file);
  };

  // Read once, then kept in memory: this process is the files' one writer.
  let reports: Promise<Report[]> | undefined;
  let takedowns: Promise<Takedown[]> | undefined;
  const allReports = () => (reports ??= readList<Report>(reportsFile));
  const allTakedowns = () => (takedowns ??= readList<Takedown>(takedownsFile));

  // One change at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const lookup = (list: Takedown[]): TakedownOf => (key, pkg, digest) =>
    list.find((t) => t.key === key && !t.package) ??
    (pkg !== undefined ? list.find((t) => t.key === key && t.package === pkg && !t.digest) : undefined) ??
    (pkg !== undefined && digest !== undefined ? list.find((t) => t.key === key && t.package === pkg && t.digest === digest) : undefined);

  let sweeping: Promise<Takedown[]> | undefined;
  let closed = false;

  return {
    days: deps.days,

    async report(body) {
      const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const pkg = raw["package"];
      const digest = raw["digest"];
      if (typeof pkg !== "string" || !PACKAGE_NAME.test(pkg)) throw new Error("report_invalid: package is a package's name, publisher/name");
      if (digest !== undefined && (typeof digest !== "string" || !PACKAGE_DIGEST.test(digest))) throw new Error("report_invalid: digest is a release's digest, sha256:<64 hex>");
      const reason = reasonOf(raw["reason"], "report_invalid");
      const key = await deps.keyOf(pkg, digest as string | undefined);
      if (!key) throw new Error(`report_unknown: the store shows no ${pkg}${digest ? ` at ${digest}` : ""}`);
      return serial(async () => {
        const list = await allReports();
        if (list.length >= REPORTS_MAX) throw new Error(`report_busy: ${REPORTS_MAX} reports already wait for this store's owner — try again later`);
        const report: Report = { id: randomBytes(8).toString("hex"), package: pkg, key, ...(digest !== undefined ? { digest: digest as string } : {}), reason, at: new Date(now()).toISOString() };
        const next = [report, ...list];
        await writeList(reportsFile, next);
        reports = Promise.resolve(next);
        return report;
      });
    },

    async list() {
      return { reports: [...(await allReports())], takedowns: [...(await allTakedowns())], days: deps.days };
    },

    dismiss: (id) =>
      serial(async () => {
        const list = await allReports();
        const next = list.filter((r) => r.id !== id);
        if (next.length === list.length) return false;
        await writeList(reportsFile, next);
        reports = Promise.resolve(next);
        return true;
      }),

    of: async () => lookup(await allTakedowns()),

    async takeDown(raw) {
      const target = targetOf(raw as unknown as Record<string, unknown>, "takedown_invalid");
      const reason = reasonOf(raw.reason, "takedown_invalid");
      if (!(await deps.known(target.key))) throw new Error(`takedown_unknown: nothing of ${target.key} is on this store`);
      return serial(async () => {
        const at = now();
        const takedown: Takedown = { ...target, reason, at: new Date(at).toISOString(), ...(raw.by ? { by: raw.by } : {}), until: new Date(at + deps.days * DAY_MS).toISOString() };
        const next = [takedown, ...(await allTakedowns()).filter((t) => !sameTarget(t, target))];
        await writeList(takedownsFile, next);
        takedowns = Promise.resolve(next);
        return takedown;
      });
    },

    async restore(raw) {
      const target = targetOf(raw as unknown as Record<string, unknown>, "takedown_invalid");
      const lifted = await serial(async () => {
        const list = await allTakedowns();
        const found = list.find((t) => sameTarget(t, target));
        if (!found) throw new Error(`takedown_unknown: ${takedownWords(target)} is not taken down here`);
        const next = list.filter((t) => t !== found);
        await writeList(takedownsFile, next);
        takedowns = Promise.resolve(next);
        return found;
      });
      deps.onRestore?.(target.key);
      return lifted;
    },

    sweep() {
      if (closed) return Promise.resolve([]);
      sweeping ??= (async () => {
        const swept: Takedown[] = [];
        for (const due of (await allTakedowns()).filter((t) => !t.deletedAt && Date.parse(t.until) <= now())) {
          if (closed) break;
          await deps.deleteFiles(due);
          // Marked only if it is still the takedown: a restore in between leaves it lifted.
          const marked = await serial(async () => {
            const list = await allTakedowns();
            if (!list.includes(due)) return undefined;
            const done: Takedown = { ...due, deletedAt: new Date(now()).toISOString() };
            const next = list.map((t) => (t === due ? done : t));
            await writeList(takedownsFile, next);
            takedowns = Promise.resolve(next);
            return done;
          });
          if (marked) swept.push(marked);
        }
        return swept;
      })().finally(() => {
        sweeping = undefined;
      });
      return sweeping;
    },

    async close() {
      closed = true;
      await sweeping?.catch(() => undefined);
      await chain;
    },
  };
}
