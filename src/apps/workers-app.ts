/**
 * The box's WORKERS APP (plans/human-steps.md §9): the admin's page over the
 * task store. Strut ships none since 2026-12 (it shipped `strut/workers`
 * until then); it is an installed PACKAGE's `admin: true` app whose manifest
 * says `workers: true`, at a version the package installed (a fork's carried
 * forward, as the app door reads a package's own admin app). With several,
 * the first by name. `workers: true` on any other app — one a model wrote,
 * one made on this server — means nothing. With none, a box has no Workers
 * app: its human steps still run, and `/tasks` serves an admin.
 *
 * Strut finds it in four places: Support keeps its tables in its SQLite
 * (src/steps/lib/support/_shared.ts; `db/001-support.sql`, the tables strut's
 * `support/*` steps write, is in the test package
 * `src/apps/__fixtures__/workers-package/`), so the engine's payout and
 * welcome lines go there and a run it launches sends as Support; the Sphinx
 * daemon's push names `strut/workers` (or `strut/staff`) and reaches it; and
 * strut's UI opens a waiting task in it (`GET /apps` marks it).
 *
 * Taking strut/workers' place: a box that ran strut's own still has its
 * database and viewers' state under `strut/workers`. The install's publish
 * of the package's app takes them before its own migrations run, when it has
 * none of its own (`takesWorkersPlace`, createStrut's `beforeMigrate`), so
 * the package carries `db/001-support.sql` as it is: one already applied is
 * skipped, one whose file changed is a warning. The same from one package's
 * Workers app to another's: on a box with none of strut/workers' left, an
 * install's publish of one that comes before the box's Workers app of now
 * by name takes that one's database and state (`takesOverFrom`). And the CUSTOMERS strut's
 * task store kept from 2026-12-01 until then: a boot copies them into the
 * Workers app's own tables once, while those are empty, and leaves strut's
 * as they were (`takeCustomers`).
 */
import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Upstream } from "../workspace.js";
import type { AppVersionManifest } from "./apps.js";
import { appDir, appsRoot, isFirstPartyName } from "./files.js";
import type { AppManifest } from "./manifest.js";
import { APP_STATE_DIR } from "./state.js";

/** Strut's own Workers app until 2026-12: the name the Sphinx daemon still
 *  pushes to (and `strut/staff`, ./renamed.ts), and where a box that ran it
 *  keeps the database and state a package's Workers app takes. */
export const WORKERS_APP = "strut/workers";

/** An admin's app whose manifest says it is a Workers app. */
export const saysWorkers = (m: AppManifest | undefined): boolean => m?.workers === true && m.admin === true;

/** May `name`, at the version read (`found`), be the box's Workers app? A
 *  package's own admin app that says so. */
export function mayBeWorkersApp(name: string, found: Pick<AppVersionManifest, "manifest" | "package"> | null | undefined): boolean {
  return !!found && saysWorkers(found.manifest) && !isFirstPartyName(name) && !!found.package;
}

/** The box's Workers app among the apps `names`, the first by name; null
 *  when none may be. */
export async function workersAppOf(names: Iterable<string>, manifestOf: (name: string) => Promise<AppVersionManifest | null>): Promise<string | null> {
  for (const name of [...names].sort()) {
    if (mayBeWorkersApp(name, await manifestOf(name).catch(() => null))) return name;
  }
  return null;
}

/** Does this publish make `name` a package's Workers app, taking
 *  strut/workers' place? An install's (its `upstream`) of an app under
 *  that package's prefix whose manifest says so. */
export function takesWorkersPlace(name: string, manifest: AppManifest, upstream: Upstream | null | undefined): boolean {
  const pkg = upstream?.package;
  return !!pkg && name.startsWith(`${pkg}/`) && !isFirstPartyName(name) && saysWorkers(manifest);
}

/** The Workers app of now (`current`, another package's) that `name`, a
 *  package's Workers app being installed, takes over from: when `name`
 *  comes before it by name, `workersAppOf`'s order, so `name` is the box's
 *  Workers app once published. Null otherwise — an app that comes after it
 *  never takes its database, so a release of the old package after the
 *  move never takes Support back. */
export function takesOverFrom(name: string, current: string | null): string | null {
  return current && current !== name && name < current ? current : null;
}

/** `from`'s viewers' state moved into `to`'s folder, unless `to` has its
 *  own. Whether it moved. */
export async function moveAppState(dataDir: string, from: string, to: string): Promise<boolean> {
  const src = join(appDir(appsRoot(dataDir), from), APP_STATE_DIR);
  const dst = join(appDir(appsRoot(dataDir), to), APP_STATE_DIR);
  if (!existsSync(src) || existsSync(dst)) return false;
  await mkdir(dirname(dst), { recursive: true });
  await rename(src, dst);
  return true;
}

/** The customer tables, by the columns both sides have. */
const CUSTOMER_TABLES = {
  customers: ["id", "name", "status", "contact_name", "contact_email", "billing_address", "self_serve", "note", "created_at", "changed_at", "changed_by"],
  customer_deposits: ["id", "customer_id", "amount_msat", "kind", "reference", "note", "created_at", "created_by"],
  customer_requests: ["id", "customer_id", "title", "description", "status", "task_type", "budget_sats", "created_at", "changed_at", "changed_by"],
} as const;

const hasTable = (db: DatabaseSync, name: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const count = (db: DatabaseSync, table: string): number => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);

export type TakeCustomers = { copied: { customers: number; deposits: number; requests: number; types: number } } | { skipped: "none" | "no_tables" | "has_its_own" };

/**
 * The customers in the task store's file (`from`: `customers`,
 * `customer_deposits`, `customer_requests`, and a task type's
 * `customer_id`) copied into the Workers app's database (`to`: the same
 * three tables, and `customer_types` for the types) in one transaction —
 * only while the app's four tables are empty, so it happens once. A row the
 * app's schema refuses rolls the whole copy back and throws: strut's rows
 * stay where they are, and the next boot tries again.
 */
export function takeCustomers(from: DatabaseSync, to: DatabaseSync): TakeCustomers {
  if (!hasTable(from, "customers") || count(from, "customers") === 0) return { skipped: "none" };
  const targets = [...Object.keys(CUSTOMER_TABLES), "customer_types"];
  if (!targets.every((t) => hasTable(to, t))) return { skipped: "no_tables" };
  if (targets.some((t) => count(to, t) > 0)) return { skipped: "has_its_own" };
  const rows = (table: string, cols: readonly string[]) =>
    hasTable(from, table) ? (from.prepare(`SELECT ${cols.join(", ")} FROM ${table}`).all() as Array<Record<string, SQLInputValue>>) : [];
  const typeCols = (from.prepare("SELECT name FROM pragma_table_info('task_types')").all() as Array<{ name: string }>).map((c) => c.name);
  const types = typeCols.includes("customer_id")
    ? (from.prepare("SELECT name AS type, customer_id, changed_at, changed_by FROM task_types WHERE customer_id IS NOT NULL").all() as Array<Record<string, SQLInputValue>>)
    : [];
  const put = (table: string, cols: readonly string[], list: Array<Record<string, SQLInputValue>>) => {
    const insert = to.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
    for (const r of list) insert.run(...cols.map((c) => r[c] ?? null));
    return list.length;
  };
  to.exec("BEGIN IMMEDIATE");
  try {
    const copied = {
      customers: put("customers", CUSTOMER_TABLES.customers, rows("customers", CUSTOMER_TABLES.customers)),
      deposits: put("customer_deposits", CUSTOMER_TABLES.customer_deposits, rows("customer_deposits", CUSTOMER_TABLES.customer_deposits)),
      requests: put("customer_requests", CUSTOMER_TABLES.customer_requests, rows("customer_requests", CUSTOMER_TABLES.customer_requests)),
      types: put("customer_types", ["type", "customer_id", "changed_at", "changed_by"], types),
    };
    to.exec("COMMIT");
    return { copied };
  } catch (err) {
    to.exec("ROLLBACK");
    throw err;
  }
}
