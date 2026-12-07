/**
 * An app's DB INDEXES, carried with it (export / publish of a package).
 *
 * An app's SQLite schema is its `db/*.sql` migrations (src/apps/data.ts), and
 * those already travel with the app's sources and run at install. What they
 * do not hold is an index made on the live database after the fact (an
 * `sqlite/exec` the app's page or a workflow ran). `appIndexMigration` finds
 * those: every index the app's live database has that the migrations, run on
 * an empty database, do not make — and writes them as one more migration,
 * `CREATE INDEX IF NOT EXISTS …`, so an install (or a second install over the
 * first) recreates them and never fails for one that is already there.
 *
 * Only an index on a table the migrations create is carried: one on a table
 * made at run time has no table to stand on at install, and is said instead.
 * The migration's name holds a hash of its text, so a changed set is a new
 * migration (one that was applied never runs again) rather than an edit.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_DIR } from "../apps/data.js";

export interface IndexMigration {
  /** The path in the app: `db/zz-indexes-<hash>.sql`. */
  file: string;
  sql: string;
}

interface IndexRow {
  name: string;
  tbl_name: string;
  sql: string;
}

const LIVE = "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name";

/** `CREATE [UNIQUE] INDEX name …` as `CREATE [UNIQUE] INDEX IF NOT EXISTS name …`. */
export function idempotentIndexSql(sql: string): string {
  return sql.replace(/^(\s*CREATE\s+(?:UNIQUE\s+)?INDEX)\s+(?!IF\s+NOT\s+EXISTS)/i, "$1 IF NOT EXISTS ");
}

/**
 * The migration holding the indexes `live` has beyond the app's own
 * migrations, or none. `files` are the app's source files by path;
 * `open` makes the empty database the migrations are run on.
 */
export function appIndexMigration(
  live: DatabaseSync,
  files: ReadonlyMap<string, Buffer>,
  open: () => DatabaseSync,
): { migration?: IndexMigration; warnings: string[] } {
  const warnings: string[] = [];
  const prefix = `${MIGRATIONS_DIR}/`;
  const names = [...files.keys()].filter((f) => f.startsWith(prefix) && f.slice(prefix.length).endsWith(".sql") && !f.slice(prefix.length).includes("/")).sort();
  const base = open();
  try {
    try {
      for (const f of names) base.exec(files.get(f)!.toString("utf8"));
    } catch (e) {
      // Migrations that do not apply on an empty database are the build's to say (AppDatabases.check).
      return { warnings: [`the app's indexes were not read: its migrations do not apply on an empty database (${e instanceof Error ? e.message : String(e)})`] };
    }
    const tables = new Set((base.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
    const have = new Set((base.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name));
    const extra: string[] = [];
    for (const r of live.prepare(LIVE).all() as unknown as IndexRow[]) {
      if (have.has(r.name)) continue;
      if (!tables.has(r.tbl_name)) {
        warnings.push(`the index ${r.name} is on ${r.tbl_name}, a table no migration makes, so it is not carried`);
        continue;
      }
      extra.push(`${idempotentIndexSql(r.sql).trim().replace(/;$/, "")};`);
    }
    if (!extra.length) return { warnings };
    const sql = `-- Indexes the app's live database has beyond its migrations (added at export).\n${extra.join("\n")}\n`;
    const hash = createHash("sha256").update(sql).digest("hex").slice(0, 8);
    return { migration: { file: `${prefix}zz-indexes-${hash}.sql`, sql }, warnings };
  } finally {
    base.close();
  }
}
