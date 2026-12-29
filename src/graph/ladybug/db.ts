/**
 * The LadybugDB handle (plans/ladybug-backend.md §3.2): one embedded
 * database file holding the graph layer strut owns — the `Node` table (its
 * ontology among the rows, as `Schema` nodes: `ontology.ts`), one rel table
 * per edge type, the migration ledger — opened once per absolute path per
 * process.
 *
 * The generalization of `steps/lib/memory/_db.ts`'s `connection()`: a
 * registry on `globalThis` (a re-imported module shares the handle), the
 * folder created owner-only, the addon imported on first use with the
 * install hint on failure, a read connection and a write connection with a
 * queue — `withWrite(fn)` runs `fn` under BEGIN TRANSACTION … COMMIT /
 * ROLLBACK, one writer at a time — and `readOnly()` for the model's own
 * Cypher: a connection of its own whose every statement runs inside
 * `BEGIN TRANSACTION READ ONLY`, which the engine refuses writes in. (Not a
 * second `Database` opened read-only, as first planned: one reserves
 * `ladybugMaxDbSize()` of address space (max-size.ts) and `close()` never returns it — at the
 * addon's default of 8 TB the ninth open in a process failed with "Mmap for
 * size 8796093022208 failed".) On open: the
 * `vector` and `fts` extensions (REQUIRED, ruling 4:
 * an open without them fails with the hint), the DDL (§3.1; every column
 * `ALTER TABLE ADD IF NOT EXISTS`, so a new attribute in the seed lands on
 * the next open), the two indexes, the append-only `MIGRATIONS` and the
 * one-time ones (`renameCoreColumns`, `addSchemaRuleColumns`,
 * `moveToNamespaces`, `addDeletedSpan`, `writeEdgeRows`), then the
 * ontology seed (`registry.ts`), add-only, once per version of the seed
 * (its `Migration` stamp).
 *
 * A file an older engine wrote is copied aside before this one opens it
 * (`backUp`): it is in this engine's format from then on.
 *
 * A read running beside a CHECKPOINT, or on a connection as it closes,
 * crashes the addon and the process with it. So the engine's automatic
 * checkpoint, which runs inside a COMMIT beside whatever is reading, is off
 * once the file is open: the handle folds the WAL in itself, in the writes'
 * queue, with the reads held (`foldLog`). `close()` lets the queued writes
 * and the reads in hand end, refuses what is asked after, then folds it in.
 *
 * A failed statement inside a transaction ENDS it (the engine rolls back
 * and the next statement would run auto-commit), so a transaction that saw
 * one error refuses every later statement with that error.
 */
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GraphTx, Params, Row } from "../engine.js";
import { EDGE_COLUMNS, EDGE_CORE_COLUMNS, LADYBUG_EDGE_TYPES, edgeColumnsOf, nodeColumns, type ColumnType } from "./registry.js";
import { PRIVATE_NAMESPACE } from "./namespaces.js";
import { DEFAULT_NAMESPACE } from "../bolt.js";
import { bootEnv } from "../../env.js";
import { ladybugMaxDbSize } from "./max-size.js";
import { EDGE_ALIASES, SCHEMA_EDGE, SCHEMA_EDGE_DDL, SCHEMA_EDGE_RULE_COLUMNS, SCHEMA_EDGE_RULE_V2_COLUMNS, readCatalog, seedOntology } from "./ontology.js";
import { writeMissingEdgeRows } from "./temporal.js";
import { EDGE_TEXT_TYPE, SCHEMA_TYPE, ontologySeed } from "./registry.js";
import { OWN_CREATED_AT } from "../strut-schemas.js";
import { nodeTitleFor } from "../title.js";
import { EXTENSION_NAMES, LADYBUG_EXTENSION_PINS, pinnedExtensions, type ExtensionName, type PinnedExtensions, type PinnedOptions } from "./extensions.js";
import { graphQueried, ladybugPlan, waited } from "../../pulse.js";

export type Query = (cypher: string, params?: Params) => Promise<Row[]>;

export interface ReadOnlyHandle {
  query: Query;
  /** One statement with its column names and a row cap: the rows are read
   *  one at a time and the rest left unfetched once `maxRows` are in —
   *  what the model's `graph_query` needs (query.ts). `graphMetadata: true`
   *  preserves node/relationship identity and endpoint metadata in Neo4j's
   *  shape (`elementId`, `labels` / `type`, `startNodeElementId`,
   *  `endNodeElementId`, `properties`) for downstream graph visualization. */
  run(
    cypher: string,
    params?: Params,
    opts?: { maxRows?: number; graphMetadata?: boolean },
  ): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }>;
  close(): Promise<void>;
}

export interface ReadOnlyOptions {
  /** `Connection.setQueryTimeout`: a statement running longer is cancelled.
   *  Default `READ_ONLY_TIMEOUT_MS`: one that never ended would keep the WAL
   *  from being folded in. */
  queryTimeoutMs?: number;
}

const READ_ONLY_TIMEOUT_MS = 60_000;
/** The WAL's size from which it is folded into the file: the engine's own
 *  default for its automatic checkpoint. */
const CHECKPOINT_BYTES = 16 * 1024 * 1024;
/** How long new reads are held for the ones in hand to end before that is put
 *  off (`foldLog`); twice as long each time it has been. */
const CHECKPOINT_PATIENCE_MS = 100;

export interface LadybugHandle {
  readonly path: string;
  /** `Database.getVersion()`. */
  readonly version: string;
  /** One auto-commit statement on the read connection. */
  query: Query;
  /** One write transaction, in the writes' queue. Must not nest: a call
   *  from inside `fn` waits on the queue `fn` holds. */
  withWrite<T>(fn: (tx: GraphTx) => Promise<T>): Promise<T>;
  /** The writes' queue with no transaction around it: auto-commit writes,
   *  and what cannot run inside one (an index build, CHECKPOINT). Must not
   *  nest, as `withWrite`. */
  exclusive<T>(fn: (write: Query) => Promise<T>): Promise<T>;
  /** The model's Cypher (query.ts): a connection of its own on the same
   *  database, every statement inside a READ ONLY transaction — the engine
   *  refuses writes and catalog changes in it, and each statement sees
   *  what was committed before it began. Cheap: open one per call. */
  readOnly(opts?: ReadOnlyOptions): Promise<ReadOnlyHandle>;
  /** Ends the writes already queued and the reads in hand, then folds the
   *  WAL into the file and closes it. A write asked from here on, and a read
   *  asked once the queue is done, is refused ("the graph is closing"). */
  close(): Promise<void>;
}

export interface OpenOptions {
  /** Folder holding `libvector.lbug_extension` + `libfts.lbug_extension`
   *  (flat, or in `vector/` + `fts/` as the ladybug cache lays them out).
   *  Default `STRUT_LADYBUG_EXTENSION_DIR`; unset → strut's pinned copies,
   *  downloaded and verified on first use (extensions.ts), and with no pin
   *  for the loaded core or this platform, `INSTALL` (the download into
   *  `~/.lbdb`). */
  extensionDir?: string;
  /** Where the pinned copies come from and go (tests). */
  pinned?: PinnedOptions;
  /** The WAL's size from which it is folded into the file (tests). Default 16 MB. */
  checkpointBytes?: number;
}

export const REQUIRED_EXTENSIONS = EXTENSION_NAMES;

let warnedUnpinned = false;
/** Once per process: INSTALL takes whatever extension.ladybugdb.com serves
 *  under the extension version today, which may not load into this core. */
function warnUnpinned(why: string): void {
  if (warnedUnpinned) return;
  warnedUnpinned = true;
  console.warn(`[graph] ${why}: INSTALLing vector + fts from extension.ladybugdb.com, whose files change under the same version`);
}


// ── DDL ─────────────────────────────────────────────────────────────────────

const q = (s: string) => `\`${s}\``;
const cols = (map: Readonly<Record<string, ColumnType>>) =>
  Object.entries(map)
    .map(([k, t]) => `${q(k)} ${t}`)
    .join(", ");

/** The DDL, every statement idempotent: the tables with their primary keys
 *  and the columns the first version had, then one `ALTER TABLE ADD IF NOT
 *  EXISTS` per column, so a column added later lands on an older file. */
export function ddlStatements(): string[] {
  const out: string[] = [
    `CREATE NODE TABLE IF NOT EXISTS Node(${q("ref_id")} STRING PRIMARY KEY)`,
    `CREATE NODE TABLE IF NOT EXISTS Migration(${q("migration_id")} STRING PRIMARY KEY, ${q("executed_at")} INT64)`,
  ];
  for (const [k, t] of Object.entries(nodeColumns())) if (k !== "ref_id") out.push(`ALTER TABLE Node ADD IF NOT EXISTS ${q(k)} ${t}`);
  for (const edge of LADYBUG_EDGE_TYPES) {
    out.push(`CREATE REL TABLE IF NOT EXISTS ${q(edge)}(FROM Node TO Node, ${cols(edgeColumnsOf(edge))})`);
    for (const [k, t] of Object.entries(edgeColumnsOf(edge))) out.push(`ALTER TABLE ${q(edge)} ADD IF NOT EXISTS ${q(k)} ${t}`);
  }
  // The ontology's own edges (`ontology.ts`), apart from the data's.
  out.push(SCHEMA_EDGE_DDL);
  return out;
}

/** Changes to what the DDL above once created, in order: each safe to run
 *  again, all run on every open. Append, never edit one that has shipped. */
export const MIGRATIONS: readonly string[] = [
  // An edge type's aliases (`EDGE_ALIASES`), on its rules.
  `ALTER TABLE ${q(SCHEMA_EDGE)} ADD IF NOT EXISTS ${q(EDGE_ALIASES)} STRING[]`,
  // How fast an edge type's facts change, and the types they change with (`fact-score.ts`).
  ...Object.entries(SCHEMA_EDGE_RULE_V2_COLUMNS).map(([k, t]) => `ALTER TABLE ${q(SCHEMA_EDGE)} ADD IF NOT EXISTS ${q(k)} ${t}`),
];

/** The core attributes' old column names (plans/graph-memory-plan.md "Core
 *  attributes"): `date_added_to_graph` → `created_at`, `Data_Bank` →
 *  `search_text`, `node_key` → `key` (a Schema row's → `key_spec`). */
export const CORE_RENAME_MIGRATION = "core_attribute_names_v1";

/** The migrations an older strut cannot read back from, in order: a file
 *  that holds data and lacks one of their stamps is copied aside before
 *  the open changes it (`backUp`). Add a one-way migration's stamp here. */
/** The namespaces migration's stamp (`moveToNamespaces`). */
export const NAMESPACES_MIGRATION = "namespaces_v1";

export const ONE_WAY_MIGRATIONS: readonly string[] = [CORE_RENAME_MIGRATION, NAMESPACES_MIGRATION];

/** The copy of `path` taken before the one-way migration `stamp`. */
export const backupPath = (path: string, stamp: string): string => `${path}.before-${stamp}.bak`;

/** The first one-way migration this file still needs, when it holds data:
 *  an empty or new file has nothing to keep. */
async function pendingOneWayMigration(read: Query): Promise<string | undefined> {
  const tables = new Set((await read("CALL show_tables() RETURN name")).map((r) => String(r["name"])));
  if (!tables.has("Node") || !Number((await read("MATCH (n:Node) RETURN count(n) AS c"))[0]?.["c"])) return undefined;
  const done = tables.has("Migration") ? new Set((await read("MATCH (m:Migration) RETURN m.migration_id AS id")).map((r) => String(r["id"]))) : new Set<string>();
  return ONE_WAY_MIGRATIONS.find((id) => !done.has(id));
}

/** What an unclean exit leaves beside the file. */
const LOGS = [".wal", ".wal.checkpoint", ".shadow"];

/** Copies the file (and the logs an unclean exit left) to its backup
 *  path, owner-only, so a rollback to an older strut has the file it wrote.
 *  The file comes last and by a rename: a backup that is there is whole. */
function backUp(path: string, stamp: string): void {
  const to = backupPath(path, stamp);
  const copy = (from: string, dest: string) => {
    copyFileSync(from, `${dest}.tmp`, constants.COPYFILE_FICLONE);
    chmodSync(`${dest}.tmp`, 0o600);
    renameSync(`${dest}.tmp`, dest);
  };
  for (const log of LOGS) if (existsSync(path + log)) copy(path + log, to + log);
  copy(path, to);
  console.warn(`[graph] ${path} needs a one-way migration (${stamp}); copied it to ${to} first`);
}

/** The format a file is in, from its header (`LBUG`, then a UINT64). An
 *  engine reads the ones before its own (`Database.getStorageVersion()`) and
 *  writes its own from then on, which no older engine opens. */
function storageVersion(path: string): number | undefined {
  const head = Buffer.alloc(12);
  const fd = openSync(path, "r");
  try {
    return readSync(fd, head, 0, 12, 0) === 12 && head.toString("latin1", 0, 4) === "LBUG" ? Number(head.readBigUInt64LE(4)) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** For the replay of a log an older engine left: the log names the extension
 *  files that engine loaded, and the replay loads them again, which ends the
 *  process, for they are not this engine's. One that is not there is passed
 *  over (the open loads this engine's own). So they are moved aside until the
 *  log is folded in: call what this returns, and they are back. One a process
 *  died before putting back is found aside, and put back too. Not those in
 *  `own`, the folder this engine's are in: a new Docker image has them at the
 *  path the last one had its own. */
function setExtensionsAside(path: string, own: string | undefined): () => void {
  const named = new Set(LOGS.slice(0, 2).flatMap((log) => (existsSync(path + log) ? readFileSync(path + log, "latin1").match(/[^\0-\x1f]+\/lib(?:vector|fts)\.lbug_extension/g) ?? [] : [])));
  const files = [...named].map((n) => resolve(Buffer.from(n, "latin1").toString("utf-8"))).filter((f) => !own || !f.startsWith(join(resolve(own), "/")));
  const putBack = () => {
    for (const f of files) if (existsSync(`${f}.aside`)) renameSync(`${f}.aside`, f);
  };
  try {
    for (const f of files) if (existsSync(f)) renameSync(f, `${f}.aside`);
  } catch (err) {
    putBack();
    throw new Error(`the last strut to use ${path} did not close it, and its log cannot be read here: ${err instanceof Error ? err.message : String(err)}. Start and stop that strut once, then this one.`);
  }
  return putBack;
}
const TITLE_PAGE = 1000;

/**
 * The rename, once per file (its `Migration` stamp), on a file an older
 * build wrote: `MIGRATIONS` runs every open after the DDL has added the new
 * columns, where a RENAME would fail. In order:
 *
 *   1. the FTS index over the old columns is dropped (derived data: the
 *      open's index step builds it again over `search_text` + `title`);
 *   2. every rel table gets `created_at`;
 *   3. one transaction copies old → new: `search_text`, `key` (`key_spec` on
 *      a Schema row), the version / chat / job types' own `created_at` to
 *      `published_at` / `started_at`, then the row's `created_at` from
 *      `date_added_to_graph` (a value still in seconds — a Check's own —
 *      made ms), edges' `created_at`, every data row's `title`
 *      (`nodeTitleFor`, as the writer fills it), and `created_at` out of
 *      every Schema's attributes — and the old columns are cleared.
 *
 * The old columns stay in the table, empty: Ladybug 0.21 has `ALTER TABLE …
 * DROP`, but a file that dropped a column before its last one fails its next
 * open (a segfault while the vector index is there, "Miss cached column"
 * without it). Nothing reads them. Every copy is guarded (only where the
 * old value is set and the new one unset), so a process that dies part way
 * is finished by the next open; the stamp comes last.
 */
async function renameCoreColumns(read: Query, write: Query): Promise<void> {
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: CORE_RENAME_MIGRATION }))[0]?.["c"]) > 0) return;
  const { columns, edges } = await readCatalog(read);
  const has = (c: string) => c in columns;
  const relCols = new Map<string, Set<string>>();
  for (const e of edges) relCols.set(e, new Set((await read(`CALL table_info('${e}') RETURN name`)).map((r) => String(r["name"]))));
  const old = has("date_added_to_graph") || has("Data_Bank") || has("node_key") || [...relCols.values()].some((c) => c.has("date_added_to_graph"));
  if (old) {
    const indexes = new Set((await read(`CALL SHOW_INDEXES() RETURN index_name`)).map((r) => String(r["index_name"])));
    if (indexes.has("node_fts")) await write(`CALL DROP_FTS_INDEX('Node', 'node_fts')`);
    for (const [e, cols] of relCols) if (!cols.has("created_at")) await write(`ALTER TABLE ${q(e)} ADD IF NOT EXISTS ${q("created_at")} INT64`);

    await write("BEGIN TRANSACTION");
    try {
      if (has("Data_Bank")) await write("MATCH (n:Node) WHERE n.search_text IS NULL AND n.Data_Bank IS NOT NULL SET n.search_text = n.Data_Bank");
      if (has("node_key")) {
        await write(`MATCH (n:Node) WHERE n.node_type = '${SCHEMA_TYPE}' AND n.key_spec IS NULL AND n.node_key IS NOT NULL SET n.key_spec = n.node_key`);
        await write(`MATCH (n:Node) WHERE n.node_type <> '${SCHEMA_TYPE}' AND n.key IS NULL AND n.node_key IS NOT NULL SET n.key = n.node_key`);
      }
      if (has("date_added_to_graph")) {
        // The types' own seconds move before the row's ms take the column.
        for (const [type, to] of Object.entries(OWN_CREATED_AT)) {
          await write(`MATCH (n:Node) WHERE n.node_type = $type AND n.${q(to)} IS NULL AND n.created_at IS NOT NULL AND n.date_added_to_graph IS NOT NULL SET n.${q(to)} = n.created_at`, { type });
        }
        await write("MATCH (n:Node) WHERE n.date_added_to_graph IS NOT NULL SET n.created_at = n.date_added_to_graph");
      }
      // Below 10^11 a stamp is seconds (ms passed it in 1973).
      await write("MATCH (n:Node) WHERE n.created_at IS NOT NULL AND n.created_at < 100000000000 SET n.created_at = n.created_at * 1000");
      for (const [e, cols] of relCols) {
        if (cols.has("date_added_to_graph")) await write(`MATCH ()-[r:${q(e)}]->() WHERE r.date_added_to_graph IS NOT NULL SET r.created_at = r.date_added_to_graph`);
      }
      await fillTitles(write, columns);
      for (const r of await write(`MATCH (n:Node {node_type: '${SCHEMA_TYPE}'}) WHERE n.attributes CONTAINS '"created_at"' RETURN n.ref_id AS id, n.attributes AS a`)) {
        const attrs = JSON.parse(String(r["a"])) as Record<string, unknown>;
        delete attrs["created_at"];
        await write("MATCH (n:Node {ref_id: $id}) SET n.attributes = $a", { id: r["id"], a: JSON.stringify(attrs) });
      }
      const cleared = ["date_added_to_graph", "Data_Bank", "node_key"].filter(has);
      if (cleared.length) await write(`MATCH (n:Node) SET ${cleared.map((c) => `n.${q(c)} = NULL`).join(", ")}`);
      for (const [e, cols] of relCols) if (cols.has("date_added_to_graph")) await write(`MATCH ()-[r:${q(e)}]->() SET r.date_added_to_graph = NULL`);
      await write("COMMIT");
    } catch (err) {
      await write("ROLLBACK").catch(() => undefined);
      throw err;
    }
  }
  await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: CORE_RENAME_MIGRATION, now: Date.now() });
}

/** The schema rules (plans/graph-memory-plan.md step 2): an edge rule
 *  carries its edge type's `temporal` and `cardinality`. A file an older
 *  build made gets the two `SCHEMA_EDGE` columns, once (its `Migration`
 *  stamp); a new file has them from `SCHEMA_EDGE_DDL`. The Schema rows'
 *  `identifiers` column is a Node column, added by the DDL like any other.
 *  The claim-only edge columns (`EDGE_TYPE_COLUMNS`) stay on the rel
 *  tables an older build gave them to, empty: a column is never dropped. */
export const SCHEMA_RULES_MIGRATION = "schema_rules_v1";

async function addSchemaRuleColumns(read: Query, write: Query): Promise<void> {
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: SCHEMA_RULES_MIGRATION }))[0]?.["c"]) > 0) return;
  for (const [k, t] of Object.entries(SCHEMA_EDGE_RULE_COLUMNS)) await write(`ALTER TABLE ${q(SCHEMA_EDGE)} ADD IF NOT EXISTS ${q(k)} ${t}`);
  await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: SCHEMA_RULES_MIGRATION, now: Date.now() });
}

/** Namespaces and `created_by` (plans/graph-memory-plan.md step 2;
 *  `namespaces.ts`), once per file (its `Migration` stamp). A file held
 *  `default` alone, and it was one person's graph, so its data is theirs:
 *  every data row in `default` (or none) moves to `private`, Strut's own
 *  records included. A Schema row is the file's type definition, outside
 *  namespace scoping, so it holds none: its `default` is cleared. Every rel
 *  table gets the edge core columns (a new file has them from the DDL),
 *  and an edge without a namespace takes its source node's, the rule a new
 *  edge follows. The Node table's `created_by` comes from the DDL like any
 *  generic column; the one type that declared its own (StrutJob, the same
 *  column) keeps its values, and the declaration leaves the Schema rows.
 *  The columns go first (DDL, outside the transaction); the rows move in
 *  one transaction, guarded (only rows without a namespace of their own),
 *  so a process that dies part way is finished by the next open; the stamp
 *  comes last. One-way (`ONE_WAY_MIGRATIONS`): an older strut refuses any
 *  namespace but `default`. */

async function moveToNamespaces(read: Query, write: Query): Promise<void> {
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: NAMESPACES_MIGRATION }))[0]?.["c"]) > 0) return;
  const { edges } = await readCatalog(read);
  const rels = [...new Set([...edges, SCHEMA_EDGE])];
  const added = Object.entries(EDGE_COLUMNS).filter(([k]) => EDGE_CORE_COLUMNS.includes(k));
  for (const e of rels) for (const [k, t] of added) await write(`ALTER TABLE ${q(e)} ADD IF NOT EXISTS ${q(k)} ${t}`);
  await write("BEGIN TRANSACTION");
  try {
    await write(`MATCH (n:Node) WHERE n.node_type <> '${SCHEMA_TYPE}' AND (n.namespace IS NULL OR n.namespace = '${DEFAULT_NAMESPACE}') SET n.namespace = '${PRIVATE_NAMESPACE}'`);
    await write(`MATCH (n:Node {node_type: '${SCHEMA_TYPE}'}) WHERE n.namespace IS NOT NULL SET n.namespace = NULL`);
    for (const e of edges) {
      await write(`MATCH (s:Node)-[r:${q(e)}]->(:Node) WHERE r.namespace IS NULL AND s.namespace IS NOT NULL SET r.namespace = s.namespace, r.updated_at = coalesce(r.updated_at, r.created_at)`);
    }
    for (const r of await write(`MATCH (n:Node {node_type: '${SCHEMA_TYPE}'}) WHERE n.attributes CONTAINS '"created_by"' RETURN n.ref_id AS id, n.attributes AS a`)) {
      const attrs = JSON.parse(String(r["a"])) as Record<string, unknown>;
      delete attrs["created_by"];
      await write("MATCH (n:Node {ref_id: $id}) SET n.attributes = $a", { id: r["id"], a: JSON.stringify(attrs) });
    }
    await write("COMMIT");
  } catch (err) {
    await write("ROLLBACK").catch(() => undefined);
    throw err;
  }
  await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: NAMESPACES_MIGRATION, now: Date.now() });
}

/** When an edge that is back was gone (`deleted_from`, `deleted_until`), on
 *  every rel table an older build made: a new table has them from the DDL,
 *  the Node table's come from it like any generic column. Looked for at every
 *  open, with no stamp: an older strut opens this file as it is, after a
 *  rollback, and an edge type made there has a table without them. */
async function addDeletedSpan(read: Query, write: Query): Promise<void> {
  for (const e of (await readCatalog(read)).edges) {
    const has = new Set((await read(`CALL table_info('${e}') RETURN name`)).map((r) => String(r["name"])));
    for (const k of ["deleted_from", "deleted_until"]) if (!has.has(k)) await write(`ALTER TABLE ${q(e)} ADD IF NOT EXISTS ${q(k)} INT64`);
  }
}

/** The temporal edges' search rows (plans/graph-edge-search.md), once per
 *  file (its `Migration` stamp): a row for every temporal edge that has
 *  `text` and none, keyword-only (the vectors are filled after). Rows are
 *  derived from the edge and its ends, so this only adds: no backup
 *  (`ONE_WAY_MIGRATIONS`). Guarded, not one transaction: it writes only the
 *  rows that are missing, so a process that dies part way is finished by
 *  the next open, and the stamp comes last. */
export const EDGE_ROWS_MIGRATION = "edge_text_rows_v1";

async function writeEdgeRows(read: Query, write: Query): Promise<void> {
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: EDGE_ROWS_MIGRATION }))[0]?.["c"]) > 0) return;
  await writeMissingEdgeRows(write, Date.now());
  await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: EDGE_ROWS_MIGRATION, now: Date.now() });
}

/** Every node's search text on one line (src/graph/node-writer.ts), once
 *  per file (its `Migration` stamp): Ladybug's full-text index splits words
 *  on spaces alone, so an older build's "Kate\nKatherine" hid the first
 *  word of every field after the first. The full-text index is dropped
 *  first and the open builds it again. Search text is derived from the
 *  node's fields and the old text is the new one with newlines, so no
 *  backup (`ONE_WAY_MIGRATIONS`). A fact's search row (`EdgeText`) keeps
 *  its composed text, which its edge's writes compare against. Guarded:
 *  only rows with a newline or tab are rewritten, so a process that dies
 *  part way is finished by the next open, and the stamp comes last. */
export const SEARCH_TEXT_ONE_LINE_MIGRATION = "search_text_one_line_v1";

async function searchTextOneLine(read: Query, write: Query): Promise<void> {
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: SEARCH_TEXT_ONE_LINE_MIGRATION }))[0]?.["c"]) > 0) return;
  const rows = await read(
    `MATCH (n:Node) WHERE n.node_type <> '${EDGE_TEXT_TYPE}' AND n.search_text IS NOT NULL
       AND (n.search_text CONTAINS $nl OR n.search_text CONTAINS $cr OR n.search_text CONTAINS $tab)
     RETURN n.ref_id AS id, n.search_text AS t`,
    { nl: "\n", cr: "\r", tab: "\t" },
  );
  if (rows.length) {
    if ((await read("CALL SHOW_INDEXES() RETURN index_name")).some((r) => r["index_name"] === "node_fts")) await write("CALL DROP_FTS_INDEX('Node', 'node_fts')");
    const fixed = rows.map((r) => ({ id: String(r["id"]), t: String(r["t"]).replace(/\s+/g, " ").trim() }));
    for (let i = 0; i < fixed.length; i += TITLE_PAGE) {
      await write("UNWIND $rows AS r MATCH (n:Node {ref_id: r.id}) SET n.search_text = r.t", { rows: fixed.slice(i, i + TITLE_PAGE) });
    }
  }
  await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: SEARCH_TEXT_ONE_LINE_MIGRATION, now: Date.now() });
}

/** Every data row without a `title` gets the one the writer would give it:
 *  its type's `title_key`, else the first line of its text or search text.
 *  A type that declares `title` itself keeps what it has. By page, on the
 *  caller's transaction. */
async function fillTitles(run: Query, columns: Record<string, string>): Promise<void> {
  const types = new Map<string, { title_key: string; owns: boolean }>();
  for (const r of await run(`MATCH (n:Node {node_type: '${SCHEMA_TYPE}'}) RETURN n.type AS type, n.title_key AS k, n.attributes AS a`)) {
    let owns = false;
    try {
      owns = "title" in (JSON.parse(String(r["a"] ?? "{}")) as Record<string, unknown>);
    } catch {
      // An unreadable declaration: the title comes from the title_key.
    }
    types.set(String(r["type"]), { title_key: typeof r["k"] === "string" && r["k"] ? r["k"] : "name", owns });
  }
  const fields = Object.keys(columns).filter((c) => c !== "text_embeddings" && columns[c] === "STRING");
  const projection = `{${[...new Set(["ref_id", "node_type", "search_text", ...fields])].map((c) => `${q(c)}: n.${q(c)}`).join(", ")}}`;
  let after = "";
  for (;;) {
    const page = await run(
      `MATCH (n:Node) WHERE n.node_type <> '${SCHEMA_TYPE}' AND n.title IS NULL AND n.ref_id > $after RETURN ${projection} AS n ORDER BY n.ref_id LIMIT ${TITLE_PAGE}`,
      { after },
    );
    const rows: Array<{ id: string; title: string }> = [];
    for (const r of page) {
      const n = r["n"] as Record<string, unknown>;
      const t = types.get(String(n["node_type"]));
      if (t?.owns) continue;
      const title = nodeTitleFor({ title_key: t?.title_key ?? "name" }, n, typeof n["search_text"] === "string" ? n["search_text"] : null);
      if (title) rows.push({ id: String(n["ref_id"]), title });
    }
    if (rows.length) await run("UNWIND $rows AS r MATCH (n:Node {ref_id: r.id}) SET n.title = r.title", { rows });
    if (page.length < TITLE_PAGE) return;
    after = String((page[page.length - 1]!["n"] as Record<string, unknown>)["ref_id"]);
  }
}

/** The two indexes, `[name, call]`: one HNSW over `text_embeddings`, one FTS
 *  over the search text and the title. */
export function indexCalls(): Array<[string, string]> {
  return [
    ["node_vec", `CALL CREATE_VECTOR_INDEX('Node', 'node_vec', 'text_embeddings', metric := 'cosine')`],
    ["node_fts", `CALL CREATE_FTS_INDEX('Node', 'node_fts', ['search_text', 'title'], stemmer := 'porter')`],
  ];
}

/** The ontology seed (`ontology.ts`), in one transaction, when this version
 *  of it has not been stamped: a file seeded by an older version gets the
 *  seed's types as they are now, and keeps every type created at runtime.
 *  A seed type the file cannot take (a runtime type holds its name or one
 *  of its columns) is skipped with a warning, never a failed open. */
async function seedOnce(read: Query, write: Query): Promise<void> {
  const { id } = ontologySeed();
  if (Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id }))[0]?.["c"]) > 0) return;
  await write("BEGIN TRANSACTION");
  try {
    const report = await seedOntology(write);
    for (const why of report.skipped) console.warn(`[graph] ontology seed: skipped ${why}`);
    await write("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id, now: Date.now() });
    await write("COMMIT");
  } catch (err) {
    await write("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/** After an exit without `close()` Ladybug replays its WAL, but of the FTS
 *  index only what is new: a node changed or deleted since the last
 *  checkpoint stays indexed as it was. Search then answers with the old
 *  text, and a later write to such a node may fail "FTS index 'node_fts' is
 *  inconsistent". No cheap check finds every such index (a SET of every node
 *  passes while a word's count is only too low), and the index is derived
 *  data, so it is dropped here and `openFresh` builds it again: after every
 *  unclean exit, and once per file for those an older build left broken.
 *  True when the file is to be stamped once the index is built. */
export const FTS_REBUILT_MIGRATION = "fts_rebuilt_v1";

async function dropStaleFts(read: Query, write: Query, unclean: boolean): Promise<boolean> {
  const stamped = Number((await read("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: FTS_REBUILT_MIGRATION }))[0]?.["c"]) > 0;
  if (!unclean && stamped) return false;
  if ((await read("CALL SHOW_INDEXES() RETURN index_name")).some((r) => r["index_name"] === "node_fts")) {
    console.warn(`[graph] building the full-text index again${unclean ? ": the last exit was not clean" : ", once for this file"}`);
    await write("CALL DROP_FTS_INDEX('Node', 'node_fts')");
  }
  return !stamped;
}

/** Beside the file from an unclean open until its full-text index is built
 *  again. The WAL cannot say it: a kill during a checkpoint leaves it as
 *  `.wal.checkpoint`, which the engine folds into the file at the first
 *  query, so an open that then died would leave nothing to see. */
const ftsStalePath = (path: string): string => `${path}.fts-stale`;

/** Where `setAppliedLogAside` puts the log. */
export const appliedLogPath = (path: string): string => `${path}.wal.checkpoint.applied`;

/** The end of a checkpoint by ladybug 0.21 is: its record synced to
 *  `.wal.checkpoint`, every page of `.shadow` written to the file and synced,
 *  `.shadow` removed, then `.wal.checkpoint` removed. A process killed
 *  between the last two leaves a whole file that a newer engine refuses: the
 *  record tells it to apply a `.shadow` that is gone. So nothing is lost
 *  without the log; it is moved aside, not deleted. True when it was. Only
 *  for a file that engine wrote: 0.23 opens its own in that state, and
 *  refuses one whose `.shadow` was lost before it was written. */
function setAppliedLogAside(path: string, err: unknown): boolean {
  if (!String(err).includes(`shadow file ${path}.shadow is missing`)) return false;
  if (existsSync(`${path}.shadow`) || !existsSync(`${path}.wal.checkpoint`)) return false;
  renameSync(`${path}.wal.checkpoint`, appliedLogPath(path));
  console.warn(`[graph] the last exit was at the very end of a checkpoint; moved its finished log to ${appliedLogPath(path)}`);
  return true;
}

let shuttingDown = false;
/** Closes in flight, so a shutdown waits for a `close()` someone else began. */
const closing = new Set<Promise<void>>();

/** Closes every open handle, and refuses new ones: what `desktop.js` calls
 *  before it exits. */
export async function closeAllLadybug(): Promise<void> {
  shuttingDown = true;
  const open = [...registry().values()];
  await Promise.allSettled([...open.map(async (h) => (await h).close()), ...closing]);
}

// ── The handle ──────────────────────────────────────────────────────────────

const HANDLES = Symbol.for("strut.graph.ladybug");
type Registry = Map<string, Promise<LadybugHandle>>;
const registry = (): Registry => {
  const g = globalThis as Record<symbol, Registry | undefined>;
  return (g[HANDLES] ??= new Map());
};

/** The addon: `@ladybugdb/core`, or the platform package it is a shim
 *  over — that one carries the binary itself, so an install with scripts
 *  blocked (CI's `--ignore-scripts`) still loads. */
export async function loadLadybug(): Promise<typeof import("@ladybugdb/core")> {
  const names = ["@ladybugdb/core", `@ladybugdb/core-${process.platform}-${process.arch}`];
  let last: unknown;
  for (const name of names) {
    try {
      return (await import(name)) as typeof import("@ladybugdb/core");
    } catch (err) {
      last = err;
    }
  }
  throw new Error(
    `the graph backend needs @ladybugdb/core, an optional dependency that did not load here ` +
      `(${last instanceof Error ? last.message.split("\n")[0] : String(last)}). Install it with: npm install @ladybugdb/core`,
  );
}

/** Makes `folder` owner-only (0700, whatever the umask) when it creates it; true when it did. */
function ownerOnly(folder: string): boolean {
  if (!mkdirSync(folder, { recursive: true, mode: 0o700 })) return false;
  chmodSync(folder, 0o700);
  return true;
}

/** Ladybug returns INT64 as a number; a struct (`{a: n.a}`, `RETURN n`)
 *  carries every field, null or not, plus `_label` / `_id` on a node. Rows
 *  come back the way Neo4j's do: a struct's null fields and the engine's
 *  own keys dropped, so an absent property is absent. A null COLUMN of a
 *  row stays null (`RETURN n.deleted_at AS gone`). */
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "_label" || k === "_id" || k === "_src" || k === "_dst") continue;
      if (x === null || x === undefined) continue;
      out[k] = plain(x);
    }
    return out;
  }
  return v;
}

/** Params as the addon wants them: no `undefined` (null instead). */
function clean(v: unknown): unknown {
  if (v === undefined) return null;
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = clean(x);
    return out;
  }
  return v;
}

type Conn = import("@ladybugdb/core").Connection;
type QueryResult = import("@ladybugdb/core").QueryResult;
type PreparedStatement = import("@ladybugdb/core").PreparedStatement;

/** Statements kept prepared on one connection, the least recently run let go
 *  first. strut's own reads and writes are fewer texts than this (171 on a
 *  server through a day's trial samples, 2026-12-27). */
export const STATEMENTS_MAX = 256;
const statements = new WeakMap<Conn, Map<string, PreparedStatement>>();

/** `cypher` prepared on `conn` once, and run again with each call's own
 *  parameters: Ladybug binds them anew on every run, and prepares the
 *  statement again by itself once the schema has changed. Never prepared
 *  per call: the addon gives a statement no `close`, and each holds what its
 *  last run read (megabytes, for a wide one) until the garbage collector
 *  finds its small wrapper, which it has little reason to look for. The
 *  engine keeps the memory it has used, so prepared per call a busy graph
 *  grew by that much on every read: about 150 MB for each `GET /claims` of a
 *  workflow with a dozen claims, 1.1 GB within 50 trial samples, where 150 MB
 *  holds once statements are kept. */
async function prepared(conn: Conn, cypher: string): Promise<PreparedStatement> {
  let byText = statements.get(conn);
  if (!byText) statements.set(conn, (byText = new Map()));
  const known = byText.get(cypher);
  if (known) {
    // The most recently run goes last.
    byText.delete(cypher);
    byText.set(cypher, known);
    return known;
  }
  const ps = await conn.prepare(cypher);
  // One the parser refused is not kept (a name the schema lacks fails at the
  // run instead, and runs once the schema has it).
  if (ps.isSuccess()) {
    byText.set(cypher, ps);
    if (byText.size > STATEMENTS_MAX) byText.delete(byText.keys().next().value!);
  }
  return ps;
}

function plainRow(r: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) out[k] = plain(v);
  return out;
}

function internalId(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const t = typeof o["table"] === "bigint" ? Number(o["table"]) : o["table"];
  const off = typeof o["offset"] === "bigint" ? Number(o["offset"]) : o["offset"];
  return typeof t === "number" && typeof off === "number" ? `${t}:${off}` : undefined;
}

/** Like `plain`, but converts LadybugDB nodes, relationships and paths to
 *  Neo4j's `{ elementId, labels, properties }` / `{ elementId, type,
 *  startNodeElementId, endNodeElementId, properties }` shape so downstream
 *  graph visualization handles both engines uniformly. */
function plainGraphMeta(v: unknown): unknown {
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(plainGraphMeta);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if ("_id" in o && "_label" in o && "_src" in o && "_dst" in o) {
      const id = internalId(o["_id"]);
      const src = internalId(o["_src"]);
      const dst = internalId(o["_dst"]);
      const properties: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) {
        if (k === "_label" || k === "_id" || k === "_src" || k === "_dst") continue;
        if (x === null || x === undefined) continue;
        properties[k] = plainGraphMeta(x);
      }
      return {
        ...(id ? { elementId: id } : {}),
        type: String(o["_label"]),
        ...(src ? { startNodeElementId: src } : {}),
        ...(dst ? { endNodeElementId: dst } : {}),
        properties,
      };
    }
    if ("_id" in o && "_label" in o) {
      const id = internalId(o["_id"]);
      const properties: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) {
        if (k === "_label" || k === "_id" || k === "_src" || k === "_dst") continue;
        if (x === null || x === undefined) continue;
        properties[k] = plainGraphMeta(x);
      }
      const nodeType = typeof o["node_type"] === "string" && o["node_type"] ? o["node_type"] : undefined;
      return {
        ...(id ? { elementId: id } : {}),
        labels: [nodeType ?? String(o["_label"])],
        properties,
      };
    }
    if ("_nodes" in o && "_rels" in o && Array.isArray(o["_nodes"]) && Array.isArray(o["_rels"])) {
      return {
        nodes: o["_nodes"].map(plainGraphMeta),
        relationships: o["_rels"].map(plainGraphMeta),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) {
      if (k === "_label" || k === "_id" || k === "_src" || k === "_dst") continue;
      if (x === null || x === undefined) continue;
      out[k] = plainGraphMeta(x);
    }
    return out;
  }
  return v;
}

function plainRowGraphMeta(r: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) out[k] = plainGraphMeta(v);
  return out;
}

/** The last result of a statement (a multi-statement string yields one per
 *  statement; the earlier ones are closed here). The caller closes the one
 *  it gets.
 *
 *  Every result is closed, never left to the garbage collector: an open
 *  result holds the native database, so the database outlives `close()`,
 *  and when a later GC frees it, its destructor removes `<path>.wal` —
 *  by then the WAL of the next open of the same file. That open's next
 *  checkpoint then fails ("Error renaming file graph.lbug.wal to
 *  graph.lbug.wal.checkpoint … No such file or directory"; CREATE_FTS_INDEX
 *  checkpoints when it commits), and a crash before it loses what the WAL
 *  held. */
async function execute(conn: Conn, cypher: string, params: Params): Promise<QueryResult> {
  const result = Object.keys(params).length
    ? await conn.execute(await prepared(conn, cypher), clean(params) as Record<string, never>)
    : await conn.query(cypher);
  if (!Array.isArray(result)) return result;
  for (const r of result.slice(0, -1)) r.close();
  return result[result.length - 1]!;
}

function queryOn(conn: Conn): Query {
  return async (cypher, params = {}) => {
    const result = await execute(conn, cypher, params);
    try {
      return ((await result.getAll()) as Row[]).map(plainRow);
    } finally {
      result.close();
    }
  };
}

/** Statements the pulse never EXPLAINs: a write's EXPLAIN on the read
 *  connection takes a write transaction, refused beside an open one. */
const NOT_EXPLAINED = /\b(CREATE|MERGE|SET|DELETE|REMOVE|DROP|ALTER|COPY|INSTALL|LOAD|CHECKPOINT|BEGIN|COMMIT|ROLLBACK|EXPLAIN|PROFILE)\b/i;

/** `q`'s statements timed for the pulse (src/pulse.ts); a slow read is
 *  EXPLAINed on `explainOn`, which is not timed. */
function timed(q: Query, explainOn: Query): Query {
  return async (cypher, params = {}) => {
    const t0 = performance.now();
    try {
      return await q(cypher, params);
    } finally {
      graphQueried(cypher, performance.now() - t0, NOT_EXPLAINED.test(cypher) ? undefined : () => explainOn(`EXPLAIN ${cypher}`, params).then(ladybugPlan));
    }
  };
}

function extensionPath(dir: string, name: string): string {
  const file = `lib${name}.lbug_extension`;
  for (const candidate of [join(dir, file), join(dir, name, file)]) if (existsSync(candidate)) return candidate;
  throw new Error(`${file} is not under ${dir} (STRUT_LADYBUG_EXTENSION_DIR)`);
}

async function openFresh(path: string, opts: OpenOptions): Promise<LadybugHandle> {
  const folder = dirname(path);
  if (!ownerOnly(folder) && statSync(folder).mode & 0o077) {
    console.warn(`[graph] ${folder} is readable by other users; chmod 700 it to keep the graph private`);
  }
  // A WAL left beside a file that is gone fails every query on the new
  // file ("Database ID … does not match"): it belongs to nothing now.
  if (!existsSync(path) && existsSync(`${path}.wal`)) rmSync(`${path}.wal`, { force: true });
  const existed = existsSync(path);
  // A WAL still here means the last process did not close the file.
  const ftsStale = ftsStalePath(path);
  const unclean = [`${path}.wal`, `${path}.wal.checkpoint`, ftsStale].some((f) => existsSync(f));
  if (unclean) writeFileSync(ftsStale, "", { mode: 0o600 });

  const lbug = await loadLadybug();
  const dir = opts.extensionDir ?? bootEnv()["STRUT_LADYBUG_EXTENSION_DIR"];
  // Before this engine touches a file of an older one.
  const format = existed ? storageVersion(path) : undefined;
  const upgrade = format !== undefined && format < Number(lbug.Database.getStorageVersion());
  let putBack = () => {};
  if (upgrade) {
    const stamp = `storage_v${format}`;
    if (!existsSync(backupPath(path, stamp))) backUp(path, stamp);
    putBack = setExtensionsAside(path, dir);
  }
  const db = new lbug.Database(path, 0, true, false, ladybugMaxDbSize());
  const readConn = new lbug.Connection(db);
  const writeConn = new lbug.Connection(db);
  // Every read, on any connection, is counted while it runs, so a checkpoint
  // and `close` can let the last one end: a read beside a CHECKPOINT, or on a
  // connection as it closes, is a segfault in the addon that ends the whole
  // process.
  const reading = new Set<Promise<unknown>>();
  let readsRefused = false;
  let held: Promise<void> | undefined;
  const counted = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (held) {
      const asked = performance.now();
      while (held) await held;
      waited("ladybug-reads", performance.now() - asked);
    }
    if (readsRefused) throw new Error("the graph is closing");
    const p = fn();
    const done = () => void reading.delete(p);
    reading.add(p);
    p.then(done, done);
    return p;
  };
  /** Runs `rewrite` with no read beside it: new ones are held until it is
   *  done, those in hand get `patience` ms to end. False, and nothing run,
   *  when they did not. */
  const alone = async (rewrite: () => Promise<unknown>, patience = 2 ** 31 - 1): Promise<boolean> => {
    let letGo!: () => void;
    held = new Promise((r) => (letGo = r));
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<false>((r) => (timer = setTimeout(r, patience, false)));
      const ended = await Promise.race([Promise.allSettled([...reading]).then(() => true), late]);
      if (ended) await rewrite();
      return ended;
    } finally {
      clearTimeout(timer);
      held = undefined;
      letGo();
    }
  };
  const onRead = queryOn(readConn);
  const plain: Query = (cypher, params) => counted(() => onRead(cypher, params));
  const read = timed(plain, plain);
  const write = timed(queryOn(writeConn), plain);
  const closeAll = async () => {
    await readConn.close().catch(() => undefined);
    await writeConn.close().catch(() => undefined);
    await db.close().catch(() => undefined);
  };

  try {
    // Copied before this open writes anything (the DDL, the migrations):
    // the file is as the last close left it. An older engine's was already.
    const pending = existed && !upgrade ? await pendingOneWayMigration(read) : undefined;
    if (pending && !existsSync(backupPath(path, pending))) backUp(path, pending);
    // Extensions: by path from the given folder, else strut's pinned copies
    // (extensions.ts), else — no pin for this core or platform — the ladybug download.
    let pinned: PinnedExtensions | undefined;
    const loadPath = (query: Query, path: string) => query(`LOAD EXTENSION '${path.replace(/'/g, "''")}'`);
    const load = async (query: Query, name: ExtensionName) => {
      if (dir) return loadPath(query, extensionPath(dir, name));
      pinned ??= await pinnedExtensions(lbug.Database.getVersion(), opts.pinned);
      if ("files" in pinned) return loadPath(query, pinned.files[name]);
      warnUnpinned(pinned.none);
      await query(`INSTALL ${name}`);
      await query(`LOAD EXTENSION ${name}`);
    };
    for (const name of REQUIRED_EXTENSIONS) {
      try {
        await load(read, name);
      } catch (err) {
        throw new Error(
          `the graph backend needs ladybug's ${name} extension and it did not load: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}. ` +
            `Set STRUT_LADYBUG_EXTENSION_DIR to a folder holding libvector.lbug_extension and libfts.lbug_extension for ladybug ${lbug.Database.getVersion()}, ` +
            `or let strut download its pinned copies (needs network access to ${new URL(LADYBUG_EXTENSION_PINS.baseUrl).host}).`,
        );
      }
    }
    if (upgrade) {
      // The old log is replayed: folded in, nothing asks for its paths again.
      await alone(() => write("CHECKPOINT"));
      putBack();
    }
    // While the file opens the engine still checkpoints by itself: an index
    // build relies on it (its COPY leaves the rows out of the WAL). A slow
    // read's EXPLAIN is nothing the open waits for, so each write runs alone.
    const openWrite: Query = async (cypher, params) => {
      let rows: Row[] = [];
      await alone(async () => (rows = await write(cypher, params)));
      return rows;
    };
    for (const ddl of [...ddlStatements(), ...MIGRATIONS]) await openWrite(ddl);
    // Before the migrations: they write to nodes a stale index fails on.
    const stampFts = await dropStaleFts(read, openWrite, unclean);
    await renameCoreColumns(read, openWrite);
    await addSchemaRuleColumns(read, openWrite);
    await moveToNamespaces(read, openWrite);
    await addDeletedSpan(read, openWrite);
    await writeEdgeRows(read, openWrite);
    await searchTextOneLine(read, openWrite);
    const have = new Set((await read(`CALL SHOW_INDEXES() RETURN index_name`)).map((r) => String(r["index_name"]))); // `_PK` rows included; harmless
    for (const [name, call] of indexCalls()) if (!have.has(name)) await openWrite(call);
    if (stampFts) await openWrite("MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = $now", { id: FTS_REBUILT_MIGRATION, now: Date.now() });
    rmSync(ftsStale, { force: true });
    await seedOnce(read, openWrite);
    await openWrite("CALL auto_checkpoint=false");

    let queue: Promise<unknown> = Promise.resolve();
    let closed = false;
    let ended: Promise<void> | undefined;
    const checkpointBytes = opts.checkpointBytes ?? CHECKPOINT_BYTES;
    let due = checkpointBytes;
    let patience = CHECKPOINT_PATIENCE_MS;
    let putOff = false;
    /** The WAL folded into the file once it is `due`, after each write and
     *  before the next: no write runs then, so none waits on a read this
     *  holds. A read that runs on (the model's own query may take a minute)
     *  does not hold up the others: the checkpoint is put off until it has
     *  ended, and is more patient each time, so reads that overlap without
     *  end cannot keep it off for good. */
    const foldLog = async (): Promise<void> => {
      if (closed || putOff) return;
      const size = statSync(`${path}.wal`, { throwIfNoEntry: false })?.size ?? 0;
      if (size < due) return;
      const inHand = Promise.allSettled([...reading]);
      try {
        if (await alone(() => write("CHECKPOINT"), patience)) {
          due = checkpointBytes;
          patience = CHECKPOINT_PATIENCE_MS;
        } else {
          patience = Math.min(patience * 2, READ_ONLY_TIMEOUT_MS);
          putOff = true;
          void inHand.then(() => (putOff = false));
        }
      } catch (err) {
        // The writes are in the WAL. A failed one can leave pages in the file, so not again at once.
        due = size + checkpointBytes;
        console.warn(`[graph] checkpoint failed: ${String(err).split("\n")[0]}`);
      }
    };
    const exclusive = <T>(fn: (w: Query) => Promise<T>): Promise<T> => {
      if (closed) return Promise.reject(new Error("the graph is closing"));
      const queued = performance.now();
      const run = () => {
        // How long it waited behind the writes before it (src/pulse.ts).
        waited("ladybug-writes", performance.now() - queued);
        return fn(write);
      };
      const next = queue.then(run, run);
      queue = next.then(foldLog, foldLog);
      return next;
    };
    const handle: LadybugHandle = {
      path,
      version: lbug.Database.getVersion(),
      query: read,
      exclusive,
      withWrite: (fn) =>
        exclusive(async (w) => {
          // A failed statement rolls the transaction back, so every later
          // one, and the commit, fails with it — even when `fn` caught the first.
          let dead: { err: unknown } | undefined;
          const tx: GraphTx = {
            run: async (cypher, params) => {
              if (dead) throw dead.err;
              try {
                return await w(cypher, params);
              } catch (err) {
                dead = { err };
                throw err;
              }
            },
          };
          await w("BEGIN TRANSACTION");
          try {
            const out = await fn(tx);
            await tx.run("COMMIT");
            return out;
          } catch (err) {
            if (!dead) await w("ROLLBACK").catch(() => undefined);
            throw err;
          }
        }),
      readOnly: async (ro_opts = {}) => {
        // Its own connection, so the transaction never wraps the handle's
        // other reads; the extensions are the Database's, already loaded.
        const conn = new lbug.Connection(db);
        conn.setQueryTimeout(ro_opts.queryTimeoutMs ?? READ_ONLY_TIMEOUT_MS);
        const raw = timed(queryOn(conn), plain);
        const readOnlyTx = <T>(fn: () => Promise<T>): Promise<T> =>
          counted(async () => {
            await raw("BEGIN TRANSACTION READ ONLY");
            try {
              const out = await fn();
              await raw("COMMIT");
              return out;
            } catch (err) {
              // A refused statement may already have ended the transaction.
              await raw("ROLLBACK").catch(() => undefined);
              throw err;
            }
          });
        return {
          query: (cypher, params) => readOnlyTx(() => raw(cypher, params)),
          run: (cypher, params = {}, { maxRows = Infinity, graphMetadata = false } = {}) =>
            readOnlyTx(async () => {
              const t0 = performance.now();
              const result = await execute(conn, cypher, params).finally(() =>
                graphQueried(cypher, performance.now() - t0, NOT_EXPLAINED.test(cypher) ? undefined : () => plain(`EXPLAIN ${cypher}`, params).then(ladybugPlan)),
              );
              try {
                const columns = await result.getColumnNames();
                const rows: Row[] = [];
                let truncated = false;
                const format = graphMetadata ? plainRowGraphMeta : plainRow;
                while (result.hasNext()) {
                  if (rows.length >= maxRows) {
                    truncated = true;
                    break;
                  }
                  const r = await result.getNext();
                  if (!r) break;
                  rows.push(format(r));
                }
                return { columns, rows, truncated };
              } finally {
                result.close();
              }
            }),
          close: () => conn.close().catch(() => undefined),
        };
      },
      close: () => {
        if (ended) return ended;
        closed = true;
        const done = (async () => {
          registry().delete(path);
          await queue.catch(() => undefined);
          // The queued writes may read; nothing does from here.
          readsRefused = true;
          await Promise.allSettled([...reading]);
          // Folds the WAL into the file, so the next open replays nothing.
          await write("CHECKPOINT").catch((err) => console.warn(`[graph] checkpoint failed: ${String(err).split("\n")[0]}`));
          await closeAll();
        })();
        ended = done;
        closing.add(done);
        void done.finally(() => closing.delete(done));
        return done;
      },
    };
    return handle;
  } catch (err) {
    await closeAll();
    putBack();
    if (upgrade && setAppliedLogAside(path, err)) return openFresh(path, opts);
    throw err;
  }
}

/** The handle for `path` (made absolute): opened once per process, shared
 *  by every caller until `close()`. A failed open is not cached. */
export function openLadybug(path: string, opts: OpenOptions = {}): Promise<LadybugHandle> {
  if (shuttingDown) return Promise.reject(new Error("strut is shutting down"));
  const abs = resolve(path);
  const handles = registry();
  let h = handles.get(abs);
  if (!h) {
    h = openFresh(abs, opts);
    handles.set(abs, h);
    h.catch(() => handles.delete(abs));
  }
  return h;
}
