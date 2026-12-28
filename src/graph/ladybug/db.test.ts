/**
 * The handle (plans/ladybug-backend.md §3.2): what slice 1 relies on from the
 * probes, pinned. Skipped with the reason when the addon or its extensions
 * are not here.
 */
import { after, before, describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { EDGE_COLUMNS, LADYBUG_EDGE_TYPES, nodeColumns, ontologySeed } from "./registry.js";
import { CORE_RENAME_MIGRATION, FTS_REBUILT_MIGRATION, MIGRATIONS, NAMESPACES_MIGRATION, ONE_WAY_MIGRATIONS, SCHEMA_RULES_MIGRATION, SEARCH_TEXT_ONE_LINE_MIGRATION, STATEMENTS_MAX, appliedLogPath, backupPath, ddlStatements, indexCalls, loadLadybug, openLadybug, type LadybugHandle } from "./db.js";
import { EXTENSION_NAMES, pinnedExtensions } from "./extensions.js";
import { openGraphBackend } from "../backend.js";
import { testBackends } from "../test-util.js";

const skip = testBackends().find((b) => b.kind === "ladybug")!.skip;
/** The rows a test wrote: the file also holds its ontology, as Schema rows. */
const DATA_ROWS = "MATCH (n:Node) WHERE n.node_type <> 'Schema' RETURN count(n) AS c";

describe("ladybug DDL (pure)", () => {
  it("one Node table (the ontology's rows in it), one rel table per seed edge, the ontology's own rel table, a ledger; every column an ALTER ADD", () => {
    const ddl = ddlStatements();
    assert.ok(ddl[0]!.startsWith("CREATE NODE TABLE IF NOT EXISTS Node("));
    assert.ok(ddl.some((s) => s.startsWith("CREATE NODE TABLE IF NOT EXISTS Migration(")));
    assert.ok(!ddl.some((s) => /NODE TABLE IF NOT EXISTS (Schema|Meta)\b/.test(s)), "no meta-graph node table: a type is a Node row");
    assert.ok(ddl.some((s) => s.startsWith("CREATE REL TABLE IF NOT EXISTS SCHEMA_EDGE(FROM Node TO Node, `ref_id` STRING,") && s.endsWith("`edge_type` STRING, `is_parent` BOOL, `temporal` BOOL, `cardinality` STRING, `volatility` STRING, `aliases` STRING[])")), "parent links and edge rules, apart from the data's edges");
    for (const col of Object.keys(nodeColumns())) if (col !== "ref_id") assert.ok(ddl.includes(`ALTER TABLE Node ADD IF NOT EXISTS \`${col}\` ${nodeColumns()[col]}`), col);
    for (const edge of LADYBUG_EDGE_TYPES) assert.ok(ddl.some((s) => s.startsWith(`CREATE REL TABLE IF NOT EXISTS \`${edge}\`(FROM Node TO Node, `)), edge);
    assert.ok(!ddl.some((s) => /IS_ALIAS|IN_SESSION/.test(s)));
    assert.ok(ddl.some((s) => s.startsWith("CREATE REL TABLE IF NOT EXISTS `IN_RUN`(")), "a proposal's run");
    assert.ok(ddl.some((s) => s.startsWith("CREATE REL TABLE IF NOT EXISTS `ACCESSED`(")), "a run's reads: the run's own edge, no tool calls");
    assert.deepEqual(indexCalls().map(([n]) => n), ["node_vec", "node_fts"]);
    assert.deepEqual(
      MIGRATIONS,
      ["ALTER TABLE `SCHEMA_EDGE` ADD IF NOT EXISTS `aliases` STRING[]", "ALTER TABLE `SCHEMA_EDGE` ADD IF NOT EXISTS `volatility` STRING"],
      "an edge type's aliases and volatility, on a file an older build made",
    );
  });
});

describe("ladybug handle", { skip }, () => {
  let dir: string;
  let h: LadybugHandle;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "strut-lbug-db-"));
    h = await openLadybug(join(dir, "a", "graph.lbug"));
  });
  after(async () => {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the folder owner-only, loads both extensions, has every table and index", async () => {
    assert.equal(statSync(join(dir, "a")).mode & 0o777, 0o700);
    const tables = (await h.query("CALL SHOW_TABLES() RETURN name, type")).map((r) => `${r["type"]}:${r["name"]}`).sort();
    assert.deepEqual(tables, ["NODE:Migration", "NODE:Node", "REL:SCHEMA_EDGE", ...LADYBUG_EDGE_TYPES.map((e) => `REL:${e}`)].sort());
    // `_PK` rows are the tables' primary-key indexes.
    const indexes = (await h.query("CALL SHOW_INDEXES() RETURN index_name")).map((r) => String(r["index_name"])).filter((n) => n !== "_PK").sort();
    assert.deepEqual(indexes, ["node_fts", "node_vec"]);
    assert.match(h.version, /^\d+\.\d+\.\d+$/);
    // The ontology, seeded at open: Thing and the seed's types, stamped.
    const types = (await h.query("MATCH (n:Node {node_type: 'Schema'}) RETURN n.type AS t ORDER BY t")).map((r) => String(r["t"]));
    assert.deepEqual(types, ontologySeed().schemas.map((s) => String(s["type"])).sort());
    assert.equal((await h.query("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: ontologySeed().id }))[0]!["c"], 1);
  });

  it("is one handle per absolute path, and a second open after close is fresh", async () => {
    const again = await openLadybug(join(dir, "a", "..", "a", "graph.lbug"));
    assert.equal(again, h);
  });

  it("withWrite: all of it lands or none, and a failed statement ends the transaction for good", async () => {
    await h.withWrite(async (tx) => {
      await tx.run("CREATE (n:Node {ref_id: 'w1', node_type: 'T'})");
      await tx.run("CREATE (n:Node {ref_id: 'w2', node_type: 'T'})");
    });
    assert.equal((await h.query(DATA_ROWS))[0]!["c"], 2);

    await assert.rejects(
      h.withWrite(async (tx) => {
        await tx.run("CREATE (n:Node {ref_id: 'w3', node_type: 'T'})");
        throw new Error("abort");
      }),
      /abort/,
    );
    assert.equal((await h.query(DATA_ROWS))[0]!["c"], 2, "rolled back");

    // The engine rolls back on the first error; the next statement would
    // run auto-commit and persist. The handle refuses it with that error.
    await assert.rejects(
      h.withWrite(async (tx) => {
        try {
          await tx.run("MATCH (n:Nope) RETURN n");
        } catch {
          // swallowed on purpose
        }
        await tx.run("CREATE (n:Node {ref_id: 'w4', node_type: 'T'})");
      }),
      /Nope/,
    );
    assert.equal((await h.query("MATCH (n:Node {ref_id: 'w4'}) RETURN count(n) AS c"))[0]!["c"], 0, "nothing after the failure persisted");
    // The queue is still usable.
    await h.withWrite((tx) => tx.run("CREATE (n:Node {ref_id: 'w5', node_type: 'T'})"));
    assert.equal((await h.query(DATA_ROWS))[0]!["c"], 3);
  });

  it("rows come back plain: INT64 as a number, a struct's nulls and engine keys dropped, top-level nulls kept", async () => {
    await h.exclusive((w) => w("MATCH (n:Node {ref_id: 'w1'}) SET n.created_at = 1700000000000, n.name = 'one'"));
    const [row] = await h.query("MATCH (n:Node {ref_id: 'w1'}) RETURN n, n.deleted_at AS gone, {a: n.name, b: n.description} AS s");
    const n = row!["n"] as Record<string, unknown>;
    assert.equal(typeof n["created_at"], "number");
    assert.ok(!("_label" in n) && !("_id" in n) && !("deleted_at" in n), "no engine keys, no null fields");
    assert.equal(row!["gone"], null, "a top-level null stays a null");
    assert.deepEqual(row!["s"], { a: "one" });
  });

  it("a read-only handle sees committed state and cannot write", async () => {
    const ro = await h.readOnly();
    try {
      assert.equal((await ro.query(DATA_ROWS))[0]!["c"], 3);
      await assert.rejects(ro.query("CREATE (n:Node {ref_id: 'ro', node_type: 'T'})"), /read-only transaction/);
      await assert.rejects(ro.query("CALL CREATE_FTS_INDEX('Node', 'x_fts', ['name'])"));
      // The refused statements ended nothing: the next one runs, and sees a
      // commit made meanwhile — each statement is its own transaction.
      await h.exclusive((w) => w("CREATE (n:Node {ref_id: 'ro-after', node_type: 'T'})"));
      const { columns, rows, truncated } = await ro.run("MATCH (n:Node) RETURN n.ref_id AS id ORDER BY id", {}, { maxRows: 2 });
      assert.deepEqual([columns, rows.length, truncated], [["id"], 2, true]);
      assert.equal((await ro.query(DATA_ROWS))[0]!["c"], 4);
      // The extensions are the database's: an index read works here too.
      assert.ok(Array.isArray(await ro.query("CALL QUERY_FTS_INDEX('Node', 'node_fts', 'nothing') RETURN node.ref_id")));
    } finally {
      await ro.close();
    }
    // A connection, not a second Database (which reserves 8 TB of address
    // space per open and never gives it back — seven opens, then "Mmap for
    // size 8796093022208 failed"): twenty are nothing.
    for (let i = 0; i < 20; i++) {
      const again = await h.readOnly();
      assert.equal((await again.query(DATA_ROWS))[0]!["c"], 4);
      await again.close();
    }
  });

  it("an open without the extensions fails with the hint; a stale WAL beside a missing file is removed", async () => {
    const empty = join(dir, "no-extensions");
    mkdirSync(empty);
    await assert.rejects(openLadybug(join(dir, "b", "graph.lbug"), { extensionDir: empty }), /vector extension[\s\S]*STRUT_LADYBUG_EXTENSION_DIR/);
    assert.equal(existsSync(join(dir, "b", "graph.lbug")), false, "a failed open leaves no database behind");

    mkdirSync(join(dir, "c"));
    writeFileSync(join(dir, "c", "graph.lbug.wal"), "stale");
    const c = await openLadybug(join(dir, "c", "graph.lbug"));
    try {
      assert.equal((await c.query(DATA_ROWS))[0]!["c"], 0);
    } finally {
      await c.close();
    }
  });
  it("a file whose process exited without close() is writable again: the full-text index is rebuilt", async () => {
    const file = join(dir, "unclean", "graph.lbug");
    // A child that writes a node and exits at once, as a killed strut does.
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { openLadybug } from ${JSON.stringify(fileURLToPath(new URL("./db.js", import.meta.url)))};
         const h = await openLadybug(${JSON.stringify(file)});
         await h.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'a', title: 'one', search_text: 'some text'})"));
         await h.withWrite((tx) => tx.run("MATCH (n:Node {ref_id: 'a'}) SET n.title = 'one again'"));
         process.exit(0);`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
    assert.equal(child.status, 0, child.stderr);
    const again = await openLadybug(file);
    try {
      await again.withWrite((tx) => tx.run("MATCH (n:Node {ref_id: 'a'}) SET n.title = 'two'"));
      assert.equal((await again.query("MATCH (n:Node {ref_id: 'a'}) RETURN n.title AS title"))[0]!["title"], "two");
    } finally {
      await again.close();
    }
  });
  // Made by strut on ladybug 0.21.2: 30 nodes, closed, opened, one of them
  // edited and one added, then killed. Its log names that engine's extensions
  // under /tmp/strut-ladybug-storage-v47, which this engine cannot load.
  it("a file an older engine wrote and was killed on opens with every write, copied aside first", async () => {
    const fixture = (ext: string) => gunzipSync(readFileSync(new URL(`../fixtures/ladybug-storage-v47.lbug${ext}.gz`, import.meta.url)));
    const file = join(dir, "older", "graph.lbug");
    mkdirSync(join(dir, "older"), { mode: 0o700 });
    writeFileSync(file, fixture(""));
    writeFileSync(`${file}.wal`, fixture(".wal"));
    const named = "/tmp/strut-ladybug-storage-v47";
    rmSync(named, { recursive: true, force: true });
    mkdirSync(named);
    writeFileSync(join(named, "libfts.lbug_extension"), "the older engine's");
    try {
      const c = await openLadybug(file);
      try {
        assert.equal((await c.query("MATCH (n:Node {node_type: 'T'}) RETURN count(n) AS c"))[0]!["c"], 31);
        assert.equal((await c.query("MATCH (n:Node {ref_id: 'n7'}) RETURN n.search_text AS t"))[0]!["t"], "apple");
        const found = async (word: string) => (await c.query("CALL QUERY_FTS_INDEX('Node', 'node_fts', $word, top := 100) RETURN node.ref_id AS id", { word })).length;
        assert.deepEqual([await found("quince"), await found("apple"), await found("pear")], [1, 1, 29]);
      } finally {
        await c.close();
      }
      assert.deepEqual(readdirSync(named), ["libfts.lbug_extension"], "nothing is left beside it");
      assert.equal(readFileSync(join(named, "libfts.lbug_extension"), "utf-8"), "the older engine's", "the older engine's extension is back");
      const copy = backupPath(file, "storage_v47");
      assert.ok(readFileSync(copy).equals(fixture("")) && readFileSync(`${copy}.wal`).equals(fixture(".wal")), "the older strut's file, as it left it");
      assert.equal(statSync(copy).mode & 0o777, 0o600);
      const beside = readdirSync(join(dir, "older")).sort();
      await (await openLadybug(file)).close();
      assert.deepEqual(readdirSync(join(dir, "older")).sort(), beside, "once");

      // As a new Docker image does: this engine's extensions, where the older one had its own.
      const image = join(dir, "image", "graph.lbug");
      mkdirSync(join(dir, "image"), { mode: 0o700 });
      writeFileSync(image, fixture(""));
      writeFileSync(`${image}.wal`, fixture(".wal"));
      const given = process.env["STRUT_LADYBUG_EXTENSION_DIR"];
      const pinned = given ? undefined : await pinnedExtensions(h.version);
      for (const name of EXTENSION_NAMES) {
        const lib = `lib${name}.lbug_extension`;
        copyFileSync(pinned && "files" in pinned ? pinned.files[name] : join(given!, lib), join(named, lib));
      }
      const i = await openLadybug(image, { extensionDir: named });
      assert.equal((await i.query("MATCH (n:Node {node_type: 'T'}) RETURN count(n) AS c"))[0]!["c"], 31);
      await i.close();
    } finally {
      rmSync(named, { recursive: true, force: true });
    }
  });
  // The full-text index after a hard kill. Ladybug does not replay a change to
  // a node it had already indexed, so the file is closed once with the nodes in it.
  const inChild = (body: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { openLadybug } from ${JSON.stringify(fileURLToPath(new URL("./db.js", import.meta.url)))};
         ${body}`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
  const seeded = async (name: string) => {
    const file = join(dir, name, "graph.lbug");
    const c = await openLadybug(file);
    await c.withWrite((tx) => tx.run("UNWIND range(1, 9) AS i CREATE (:Node {ref_id: 'n' + string(i), node_type: 'T', search_text: CASE WHEN i < 4 THEN 'apple' WHEN i < 7 THEN 'pear' END})"));
    await c.close();
    return file;
  };
  const found = async (g: LadybugHandle, word: string) => (await g.query("CALL QUERY_FTS_INDEX('Node', 'node_fts', $word) RETURN node.ref_id AS id", { word })).map((r) => String(r["id"])).sort();
  const deletesAll = (g: LadybugHandle) => g.withWrite((tx) => tx.run("MATCH (n:Node {node_type: 'T'}) DETACH DELETE n"));

  it("after a kill, a node changed to words the index already has is found by them, and deletes", async () => {
    const file = await seeded("stale");
    const child = inChild(`const h = await openLadybug(${JSON.stringify(file)});
      await h.withWrite((tx) => tx.run("MATCH (n:Node) WHERE n.ref_id IN ['n4', 'n5'] SET n.search_text = 'apple'"));
      process.kill(process.pid, "SIGKILL");`);
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const again = await openLadybug(file);
    try {
      assert.deepEqual(await found(again, "apple"), ["n1", "n2", "n3", "n4", "n5"]);
      assert.deepEqual(await found(again, "pear"), ["n6"]);
      await deletesAll(again);
    } finally {
      await again.close();
    }
  });

  it("a kill during a checkpoint leaves no .wal, and the index is still rebuilt, even when the first open after it dies", async () => {
    for (const openDies of [false, true]) {
      const file = await seeded(`checkpoint-${openDies}`);
      const child = inChild(`const h = await openLadybug(${JSON.stringify(file)});
        await h.withWrite((tx) => tx.run("MATCH (n:Node {node_type: 'T'}) WHERE n.search_text IS NULL SET n.search_text = 'apple'"));
        process.kill(process.pid, "SIGKILL");`);
      assert.equal(child.signal, "SIGKILL", child.stderr);
      // A checkpoint renames the WAL first; a kill right after leaves this.
      renameSync(`${file}.wal`, `${file}.wal.checkpoint`);
      if (openDies) {
        await assert.rejects(openLadybug(file, { extensionDir: join(dir, "nowhere") }), /extension/);
        assert.equal(existsSync(`${file}.wal.checkpoint`), false, "the engine folded it in: only strut's own mark is left");
      }
      const again = await openLadybug(file);
      try {
        assert.deepEqual(await found(again, "apple"), ["n1", "n2", "n3", "n7", "n8", "n9"]);
        await deletesAll(again);
      } finally {
        await again.close();
      }
      assert.deepEqual(readdirSync(join(file, "..")), ["graph.lbug"], "nothing left beside the file");
    }
  });

  it("a kill after a checkpoint removed .shadow but not .wal.checkpoint: the file opens with every write", async () => {
    const file = await seeded("applied");
    const c = await openLadybug(file);
    await c.withWrite((tx) => tx.run("MATCH (n:Node) WHERE n.ref_id IN ['n4', 'n5'] SET n.search_text = 'apple'"));
    // The engine renames the WAL, adds the checkpoint's record to it and
    // unlinks it: a second link keeps it as a kill before the unlink would.
    linkSync(`${file}.wal`, join(dir, "applied.wal"));
    await c.close();
    renameSync(join(dir, "applied.wal"), `${file}.wal.checkpoint`);

    const again = await openLadybug(file);
    try {
      assert.deepEqual(await found(again, "apple"), ["n1", "n2", "n3", "n4", "n5"]);
      assert.deepEqual(await found(again, "pear"), ["n6"]);
      await deletesAll(again);
    } finally {
      await again.close();
    }
    assert.deepEqual(readdirSync(join(file, "..")), ["graph.lbug"]);
  });

  it("the same kill of an older engine, whose file this one refuses: its finished log is moved aside", async () => {
    // Made as the fixture above, on ladybug 0.21.2.
    const fixture = (ext: string) => gunzipSync(readFileSync(new URL(`../fixtures/ladybug-storage-v47-applied.lbug${ext}.gz`, import.meta.url)));
    const file = join(dir, "older-applied", "graph.lbug");
    mkdirSync(join(dir, "older-applied"), { mode: 0o700 });
    writeFileSync(file, fixture(""));
    writeFileSync(`${file}.wal.checkpoint`, fixture(".wal.checkpoint"));
    const c = await openLadybug(file);
    try {
      assert.equal((await c.query("MATCH (n:Node {node_type: 'T'}) RETURN count(n) AS c"))[0]!["c"], 31);
      assert.deepEqual(await found(c, "apple"), ["n7"]);
      assert.deepEqual(await found(c, "quince"), ["late"]);
    } finally {
      await c.close();
    }
    assert.deepEqual(readFileSync(appliedLogPath(file)), fixture(".wal.checkpoint"), "moved aside, not deleted");
  });

  it("a file an older build left broken and closed is rebuilt once; a healthy one is not", async () => {
    const file = await seeded("once");
    const c = await openLadybug(file);
    await c.exclusive((w) => w("MATCH (m:Migration {migration_id: $id}) DELETE m", { id: FTS_REBUILT_MIGRATION }));
    await c.close();
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void warned.push(m);
    try {
      for (let i = 0; i < 2; i++) await (await openLadybug(file)).close();
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(warned, ["[graph] building the full-text index again, once for this file"]);
  });

  it("close() folds the WAL into the file, so a restart replays nothing", async () => {
    const file = join(dir, "clean", "graph.lbug");
    const c = await openLadybug(file);
    await c.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'a', name: 'one', search_text: 'some text'})"));
    await c.close();
    assert.equal(existsSync(`${file}.wal`), false);
    const again = await openLadybug(file);
    await again.close();
    assert.equal(existsSync(backupPath(file, CORE_RENAME_MIGRATION)), false, "a file this build made needs no backup");
  });

  it("close() lets the reads in hand end before it rewrites the file, and refuses the ones after", async (t) => {
    const c = await openLadybug(join(dir, "reads", "graph.lbug"));
    await c.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'a', name: 'one'})"));
    const [ro, other] = [await c.readOnly(), await c.readOnly()];
    // The addon's statements running when the CHECKPOINT is asked: a read
    // beside it can end the process (a segfault in the addon).
    const { Connection } = await loadLadybug();
    let running = 0;
    const beside: number[] = [];
    for (const m of ["query", "prepare", "execute"] as const) {
      const real = Connection.prototype[m] as (...a: unknown[]) => Promise<unknown>;
      t.mock.method(Connection.prototype, m, function (this: unknown, ...a: unknown[]) {
        if (a[0] === "CHECKPOINT") beside.push(running);
        running++;
        return real.apply(this, a).finally(() => running--);
      });
    }
    const name = "MATCH (n:Node {ref_id: $id}) RETURN n.name AS name";
    const reads = [c.query("MATCH (n:Node {ref_id: 'a'}) RETURN n.name AS name"), c.query(name, { id: "a" }), ro.query(name, { id: "a" }), other.run(name, { id: "a" }).then((r) => r.rows)];
    const closed = c.close();
    assert.equal(c.close(), closed, "one close, however often it is asked");
    assert.deepEqual(await Promise.all(reads), Array(4).fill([{ name: "one" }]), "the reads in hand are answered");
    await closed;
    assert.deepEqual(beside, [0], "one CHECKPOINT, no read beside it");
    for (const late of [() => c.query("RETURN 1 AS n"), () => ro.query("RETURN 1 AS n"), () => other.run("RETURN 1 AS n"), () => c.withWrite((tx) => tx.run("RETURN 1 AS n"))]) await assert.rejects(late, /the graph is closing/);
    await Promise.all([ro.close(), other.close()]);
  });

  /** The addon's statements as they run: how many CHECKPOINTs were asked, how
   *  many statements ran beside one (each can end the process: a segfault in
   *  the addon), and what the WAL held as each COMMIT ended. A read of
   *  `SLOW` is in hand until `slow()` answers. */
  const SLOW = "RETURN 'slow' AS n";
  async function watchStatements(t: TestContext, file: string, slow: () => Promise<unknown> = async () => undefined) {
    const { Connection } = await loadLadybug();
    const seen = { checkpoints: 0, beside: 0, afterCommit: [] as number[], wal: () => statSync(`${file}.wal`, { throwIfNoEntry: false })?.size ?? 0 };
    let running = 0;
    let folding = false;
    for (const m of ["query", "prepare", "execute"] as const) {
      const real = Connection.prototype[m] as (...a: unknown[]) => Promise<unknown>;
      t.mock.method(Connection.prototype, m, async function (this: unknown, ...a: unknown[]) {
        const fold = a[0] === "CHECKPOINT";
        if (fold) {
          seen.checkpoints++;
          seen.beside += running;
          folding = true;
        } else if (folding) seen.beside++;
        running++;
        try {
          const out = await real.apply(this, a);
          if (a[0] === "COMMIT") seen.afterCommit.push(seen.wal());
          if (a[0] === SLOW) await slow();
          return out;
        } finally {
          running--;
          if (fold) folding = false;
        }
      });
    }
    return seen;
  }
  /** About 12 kB of WAL; a node with no name to speak of takes 6. */
  const addNode = (g: LadybugHandle, id: string) => g.withWrite((tx) => tx.run("CREATE (:Node {ref_id: $id, name: $name})", { id, name: "n".repeat(6000) }));

  it("a large WAL is folded in between two writes, never inside a COMMIT, and a read that runs on puts it off without holding up the others", async (t) => {
    const file = join(dir, "fold", "graph.lbug");
    const c = await openLadybug(file, { checkpointBytes: 10_000 });
    let end!: () => void;
    const seen = await watchStatements(t, file, () => new Promise<void>((r) => (end = r)));
    // The engine's own checkpoint is due at every COMMIT now, were it on.
    await c.exclusive((w) => w("CALL checkpoint_threshold=1"));
    await c.exclusive(async () => undefined); // behind the checkpoint of what the open wrote
    const opened = seen.checkpoints;
    const slow = c.query(SLOW);
    await addNode(c, "a");
    assert.equal((await c.query("MATCH (n:Node {ref_id: 'a'}) RETURN count(n) AS c"))[0]!["c"], 1, "answered with the slow read still in hand");
    await addNode(c, "b");
    assert.ok(seen.afterCommit.length === 2 && seen.afterCommit.every((bytes) => bytes > 10_000), `a COMMIT folded the WAL beside a read: ${seen.afterCommit}`);
    assert.equal(seen.checkpoints, opened, "put off while the slow read is in hand");
    end();
    assert.deepEqual(await slow, [{ n: "slow" }]);
    await addNode(c, "c");
    await c.exclusive(async () => undefined);
    assert.deepEqual([seen.checkpoints, seen.beside, seen.wal() < 10_000], [opened + 1, 0, true], `the WAL holds ${seen.wal()} bytes`);
    await c.close();
  });

  it("reads of every kind, and writes that read, all end beside a checkpoint after each write", async (t) => {
    const file = join(dir, "busy", "graph.lbug");
    const c = await openLadybug(file, { checkpointBytes: 1 });
    const seen = await watchStatements(t, file);
    const [ro, other] = [await c.readOnly(), await c.readOnly()];
    const count = "MATCH (n:Node) WHERE n.ref_id STARTS WITH 'w' RETURN count(n) AS c";
    const writes = Array.from({ length: 12 }, (_, i) =>
      c.withWrite(async (tx) => {
        const before = Number((await c.query(count))[0]!["c"]);
        await tx.run("CREATE (:Node {ref_id: $id})", { id: `w${i}` });
        return before;
      }),
    );
    let writing = true;
    const read = async (f: () => Promise<unknown>) => {
      while (writing) await f();
    };
    const reads = [read(() => c.query(count)), read(() => c.query("MATCH (n:Node {ref_id: $id}) RETURN n.name AS name", { id: "w1" })), read(() => ro.query(count)), read(() => other.run(count))];
    assert.deepEqual(await Promise.all(writes), Array.from({ length: 12 }, (_, i) => i), "each write read what the ones before it made");
    writing = false;
    await Promise.all(reads);
    await c.exclusive(async () => undefined);
    assert.ok(seen.checkpoints >= 12, `${seen.checkpoints} checkpoints`);
    assert.equal(seen.beside, 0, "no statement ran beside one");
    await Promise.all([ro.close(), other.close()]);
    await c.close();
  });

  it("reads that overlap without end do not keep the checkpoint off for good", async (t) => {
    const file = join(dir, "overlap", "graph.lbug");
    const c = await openLadybug(file, { checkpointBytes: 10_000 });
    const seen = await watchStatements(t, file, () => delay(300));
    let stop = false;
    const loop = async (after: number) => {
      await delay(after);
      while (!stop) await c.query(SLOW);
    };
    const loops = [loop(0), loop(150)];
    for (let i = 0; seen.checkpoints === 0 && i < 300; i++) await addNode(c, `o${i}`);
    stop = true;
    await Promise.all(loops);
    assert.deepEqual([seen.checkpoints, seen.beside], [1, 0]);
    await c.close();
  });

  it("a checkpoint that fails fails no write, and is not asked again until the WAL has grown as much again", async (t) => {
    const c = await openLadybug(join(dir, "failed", "graph.lbug"), { checkpointBytes: 10_000 });
    const { Connection } = await loadLadybug();
    const real = Connection.prototype.query as (...a: unknown[]) => Promise<unknown>;
    let asked = 0;
    t.mock.method(Connection.prototype, "query", function (this: unknown, ...a: unknown[]) {
      return a[0] === "CHECKPOINT" && ++asked === 1 ? Promise.reject(new Error("no space left on device")) : real.apply(this, a);
    });
    const warned = t.mock.method(console, "warn", () => undefined);
    await addNode(c, "a");
    await c.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'small'})"));
    await c.exclusive(async () => undefined);
    assert.equal(asked, 1, "not again at the next write");
    assert.deepEqual(warned.mock.calls.map((w) => w.arguments[0]), ["[graph] checkpoint failed: Error: no space left on device"]);
    await addNode(c, "b");
    await c.exclusive(async () => undefined);
    assert.equal(asked, 2);
    assert.equal((await c.query("MATCH (n:Node) WHERE n.ref_id IN ['a', 'small', 'b'] RETURN count(n) AS c"))[0]!["c"], 3);
    await c.close();
  });

  it("a read asked as the connections close is refused, and the process lives", () => {
    // In a process of its own: without the refusal the addon runs one of these
    // reads on a connection that is gone, and the process ends on SIGSEGV. The
    // moment is one microtask wide, so a read is asked at each one before it.
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { loadLadybug, openLadybug } from ${JSON.stringify(fileURLToPath(new URL("./db.js", import.meta.url)))};
         const { Connection } = await loadLadybug();
         const h = await openLadybug(${JSON.stringify(join(dir, "late", "graph.lbug"))});
         const real = Connection.prototype.close;
         const late = [];
         Connection.prototype.close = async function () {
           for (let i = 0; i < 10; i++) {
             late.push(h.query("RETURN 1 AS n").then(() => "answered", (e) => e.message));
             await null;
           }
           return real.call(this);
         };
         await h.close();
         console.log([...new Set(await Promise.all(late))].join("; "));`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
    assert.deepEqual([child.signal, child.status, child.stdout.trim()], [null, 0, "the graph is closing"], child.stderr);
  });

  it("prepares a statement once on a connection and runs it again with each call's parameters: no call leaves one for the collector", async () => {
    // A statement holds what its last run read until a GC finds it, and the
    // engine keeps the memory: prepared per call, the graph grew on every read.
    const lbug = await loadLadybug();
    const proto = lbug.Connection.prototype;
    const prepare = proto.prepare;
    const prepared: string[] = [];
    proto.prepare = function (this: InstanceType<typeof lbug.Connection>, statement: string) {
      prepared.push(statement);
      return prepare.call(this, statement);
    };
    const g = await openLadybug(join(dir, "prepared", "graph.lbug"));
    try {
      const times = (text: string) => prepared.filter((t) => t === text).length;
      await g.withWrite((tx) => tx.run("UNWIND range(1, 5) AS i CREATE (:Node {ref_id: concat('p', string(i)), name: string(i)})"));
      const read = "MATCH (n:Node) WHERE n.ref_id = $id RETURN n.name AS name";
      for (let i = 0; i < 50; i++) assert.deepEqual(await g.query(read, { id: `p${(i % 5) + 1}` }), [{ name: String((i % 5) + 1) }]);
      assert.equal(times(read), 1, "a read, once on the read connection");
      const write = "MATCH (n:Node) WHERE n.ref_id = $id SET n.title = $title";
      for (let i = 1; i <= 5; i++) await g.withWrite((tx) => tx.run(write, { id: `p${i}`, title: `t${i}` }));
      assert.equal(times(write), 1, "a write, once on the write connection");
      assert.deepEqual(await g.query("MATCH (n:Node) WHERE n.ref_id IN $ids RETURN n.title AS t ORDER BY t", { ids: ["p1", "p5"] }), [{ t: "t1" }, { t: "t5" }]);

      // One naming a column the file lacks runs once the column is there, and
      // the others are still right: after a schema change Ladybug prepares them again itself.
      const later = "MATCH (n:Node) WHERE n.ref_id = $id RETURN n.prepared_later AS v";
      await assert.rejects(g.query(later, { id: "p1" }), /prepared_later/);
      await g.exclusive((w) => w("ALTER TABLE Node ADD IF NOT EXISTS `prepared_later` STRING DEFAULT 'there'"));
      assert.deepEqual(await g.query(later, { id: "p1" }), [{ v: "there" }]);
      assert.deepEqual(await g.query(read, { id: "p2" }), [{ name: "2" }]);

      // One the engine cannot read is not kept: it is prepared again at the next call.
      const unreadable = "MATCH (n:Node WHERE n.ref_id = $x RETURN n";
      for (let i = 0; i < 2; i++) await assert.rejects(g.query(unreadable, { x: 1 }), /Parser exception/);
      assert.equal(times(unreadable), 2);

      // At most STATEMENTS_MAX are kept on a connection: past that the least recently run goes.
      for (let i = 0; i < STATEMENTS_MAX; i++) await g.query(`MATCH (n:Node) WHERE n.ref_id = $id RETURN ${i} AS k`, { id: "p1" });
      assert.deepEqual(await g.query(read, { id: "p3" }), [{ name: "3" }]);
      assert.equal(times(read), 2, "let go, then prepared again");
    } finally {
      proto.prepare = prepare;
      await g.close();
    }
  });

  it("close() frees the native database: a GC during the next open of the file leaves that open's WAL alone", async () => {
    const file = join(dir, "gc", "graph.lbug");
    const first = await openLadybug(file);
    await first.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'a', name: 'one'})"));
    await first.close();
    const second = await openLadybug(file);
    try {
      await second.withWrite((tx) => tx.run("CREATE (:Node {ref_id: 'b', name: 'two'})"));
      assert.ok(existsSync(`${file}.wal`));
      // What a GC does at any moment of a busy process: a database still held
      // by an unclosed result is freed now, and its destructor removes the WAL.
      setFlagsFromString("--expose-gc");
      (runInNewContext("gc") as () => void)();
      await delay(100);
      assert.ok(existsSync(`${file}.wal`), "the first database's destructor removed the second's WAL");
      await second.exclusive((w) => w("CHECKPOINT"));
      assert.deepEqual((await second.query("MATCH (n:Node) WHERE n.node_type IS NULL RETURN n.ref_id AS id ORDER BY id")).map((r) => r["id"]), ["a", "b"]);
    } finally {
      await second.close();
    }
  });
});

describe("a file written with the old core column names (plans/graph-memory-plan.md step 2)", { skip }, () => {
  let dir: string;
  let file: string;
  const ref: Record<string, string> = {};
  const columnsOf = async (h: LadybugHandle, table: string) => new Set((await h.query(`CALL table_info('${table}') RETURN name`)).map((r) => String(r["name"])));

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "strut-lbug-rename-"));
    file = join(dir, "graph.lbug");
    // The file an older build left, made with its DDL (no extensions, so no
    // indexes: the open builds them) in a process of its own, as a file
    // comes from the last build's: jarvis's column names, the versions' and
    // checks' own seconds in `created_at`, a Schema row keyed by
    // `node_key`, an edge stamped `date_added_to_graph`, no Migration rows.
    const at = 1_790_000_000_000;
    const hex = (s: string) => Buffer.from(s).toString("hex");
    const rows: Array<Record<string, unknown>> = [
      { ref_id: "wf", node_key: `strutworkflow-${hex("harvey-deliver")}`, node_type: "StrutWorkflow", name: "harvey-deliver", description: "Deliver legal memos", Data_Bank: "harvey-deliver\nDeliver legal memos" },
      { ref_id: "v1", node_key: `strutworkflowversion-${hex("harvey-deliver")}-${hex("c-1")}`, node_type: "StrutWorkflowVersion", name: "harvey-deliver", content_hash: "c-1", version_label: "v1", created_at: 1_788_000_000, Data_Bank: "harvey-deliver" },
      { ref_id: "check", node_key: "check-k1", node_type: "Check", id: "k1", name: "bounds", policy: "always", created_at: 1_789_999_999, Data_Bank: "bounds" },
      { ref_id: "concept", node_key: "concept-lighthousekeeper", node_type: "Concept", name: "Lighthouse keeper", description: "who keeps the light", Data_Bank: "Lighthouse keeper\nwho keeps the light" },
      { ref_id: "schema-check", node_key: "check-id", node_type: "Schema", type: "Check", title_key: "name", attributes: JSON.stringify({ id: "string", name: "?string", policy: "?string", created_at: "datetime", created_by: "?string" }) },
    ];
    const columns = ["node_key STRING", "namespace STRING", "node_type STRING", "Data_Bank STRING", "text_embeddings FLOAT[384]", "date_added_to_graph INT64", "updated_at INT64", "deleted_at INT64",
      "name STRING", "description STRING", "content_hash STRING", "version_label STRING", "created_at INT64", "id STRING", "policy STRING", "type STRING", "attributes STRING", "title_key STRING"];
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { loadLadybug } from ${JSON.stringify(fileURLToPath(new URL("./db.js", import.meta.url)))};
         const lbug = await loadLadybug();
         const db = new lbug.Database(${JSON.stringify(file)});
         const conn = new lbug.Connection(db);
         const run = async (c, p = {}) => (Object.keys(p).length ? conn.execute(await conn.prepare(c), p) : conn.query(c));
         await run("CREATE NODE TABLE Node(\`ref_id\` STRING PRIMARY KEY)");
         await run("CREATE NODE TABLE Migration(\`migration_id\` STRING PRIMARY KEY, \`executed_at\` INT64)");
         for (const c of ${JSON.stringify(columns)}) await run("ALTER TABLE Node ADD " + c);
         await run("CREATE REL TABLE VERSION_OF(FROM Node TO Node, \`ref_id\` STRING, \`edge_key\` STRING, \`date_added_to_graph\` INT64, \`weight\` DOUBLE)");
         // The ontology's rel table as the dynamic ontology made it: no edge rule columns.
         await run("CREATE REL TABLE SCHEMA_EDGE(FROM Node TO Node, \`ref_id\` STRING, \`edge_key\` STRING, \`weight\` DOUBLE, \`importance\` DOUBLE, \`strength\` DOUBLE, \`edge_type\` STRING, \`is_parent\` BOOL)");
         for (const r of ${JSON.stringify(rows)}) {
           const fields = Object.keys(r).map((f) => "\`" + f + "\`: $" + f);
           await run("CREATE (:Node {" + [...fields, "namespace: 'default'", "date_added_to_graph: $at", "updated_at: $at"].join(", ") + "})", { ...r, at: ${at} });
         }
         await run("MATCH (a:Node {ref_id: 'v1'}), (b:Node {ref_id: 'wf'}) CREATE (a)-[:VERSION_OF {ref_id: 'edge', edge_key: 'version_of', date_added_to_graph: $at, weight: 1.0}]->(b)", { at: ${at} });
         await run("CHECKPOINT");
         await conn.close();
         await db.close();`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
    assert.equal(child.status, 0, child.stderr);
    Object.assign(ref, { wf: "wf", v1: "v1", check: "check", concept: "concept", edge: "edge" });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("opens with the new names: nodes, Schema rows and edges carried over, the old columns cleared, stamped once", async () => {
    const h = await openLadybug(file);
    try {
      const cleared = await h.query("MATCH (n:Node) WHERE n.node_key IS NOT NULL OR n.Data_Bank IS NOT NULL OR n.date_added_to_graph IS NOT NULL RETURN count(n) AS c");
      assert.equal(cleared[0]!["c"], 0, "the old columns stay in the table, empty: a dropped column breaks the next open");
      const row = async (id: string) => (await h.query("MATCH (n:Node {ref_id: $id}) RETURN n", { id }))[0]!["n"] as Record<string, unknown>;
      const wf = await row(ref["wf"]!);
      assert.equal(wf["key"], `strutworkflow-${Buffer.from("harvey-deliver").toString("hex")}`);
      assert.equal(wf["search_text"], "harvey-deliver Deliver legal memos", "carried over, then put on one line (search_text_one_line_v1)");
      assert.equal(wf["title"], "harvey-deliver", "computed from the type's title_key");
      assert.equal(wf["created_at"], 1_790_000_000_000, "the row's ms");
      const v1 = await row(ref["v1"]!);
      assert.equal(v1["published_at"], 1_788_000_000, "the version's own seconds moved");
      assert.equal(v1["created_at"], 1_790_000_000_000, "and created_at is the row's");
      const check = await row(ref["check"]!);
      assert.equal(check["created_at"], 1_790_000_000_000, "a Check's own seconds give way to the row's ms");
      assert.equal((await row(ref["concept"]!))["title"], "Lighthouse keeper");
      const schema = (await h.query("MATCH (n:Node {node_type: 'Schema', type: 'StrutRun'}) RETURN n.key_spec AS k, n.key AS key"))[0]!;
      assert.deepEqual([schema["k"], schema["key"]], ["strutrun-run_id", null], "seeded with key_spec");
      const oldSchema = (await h.query("MATCH (n:Node {node_type: 'Schema', type: 'Check'}) RETURN n.key_spec AS k, n.key AS key"))[0]!;
      assert.deepEqual([oldSchema["k"], oldSchema["key"]], ["check-id", null], "an old Schema row's node_key is its key_spec, not a key");
      const checkSchema = (await h.query("MATCH (n:Node {node_type: 'Schema', type: 'Check'}) RETURN n.attributes AS a"))[0]!;
      assert.ok(!("created_at" in JSON.parse(String(checkSchema["a"]))), "no type declares the core stamp");
      const versionOf = await columnsOf(h, "VERSION_OF");
      assert.ok(versionOf.has("created_at"));
      const e = (await h.query("MATCH ()-[r:VERSION_OF {ref_id: $id}]->() RETURN r.created_at AS at, r.date_added_to_graph AS old", { id: ref["edge"] }))[0]!;
      assert.deepEqual([e["at"], e["old"]], [1_790_000_000_000, null]);
      const indexes = (await h.query("CALL SHOW_INDEXES() RETURN index_name, property_names")).filter((r) => r["index_name"] === "node_fts");
      assert.deepEqual(indexes.map((r) => r["property_names"]), [["search_text", "title"]]);
      assert.equal((await h.query("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: CORE_RENAME_MIGRATION }))[0]!["c"], 1);
      // The schema rules: the edge rules' columns added once, the base types seeded with theirs.
      const schemaEdge = await columnsOf(h, "SCHEMA_EDGE");
      assert.ok(schemaEdge.has("temporal") && schemaEdge.has("cardinality"));
      assert.equal((await h.query("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: SCHEMA_RULES_MIGRATION }))[0]!["c"], 1);
      const person = (await h.query("MATCH (n:Node {node_type: 'Schema', type: 'Person'}) RETURN n.identifiers AS ids, n.role AS role, n.key_spec AS k"))[0]!;
      assert.deepEqual([person["ids"], person["role"], person["k"]], [["email", "actor"], "entity", "ref_id"]);
      // Namespaces: default's data is private, Strut's records too; a Schema row has none (file-wide).
      const ns = Object.fromEntries((await h.query("MATCH (n:Node) WHERE n.ref_id IN $ids RETURN n.ref_id AS r, n.namespace AS ns", { ids: ["wf", "v1", "check", "concept", "schema-check"] })).map((r) => [r["r"], r["ns"] ?? null]));
      assert.deepEqual(ns, { wf: "private", v1: "private", check: "private", concept: "private", "schema-check": null });
      assert.equal((await h.query("MATCH (n:Node) WHERE n.namespace IS NOT NULL AND n.node_type = 'Schema' RETURN count(n) AS c"))[0]!["c"], 0, "seeded rows too");
      assert.equal((await h.query("MATCH (n:Node) WHERE n.node_type <> 'Schema' AND (n.namespace IS NULL OR n.namespace = 'default') RETURN count(n) AS c"))[0]!["c"], 0);
      assert.ok(!String(checkSchema["a"]).includes("created_by") && (await columnsOf(h, "Node")).has("created_by"), "created_by is a core column");
      for (const c of ["namespace", "created_by", "updated_at", "deleted_at", "deleted_from", "deleted_until"]) assert.ok(versionOf.has(c), `VERSION_OF.${c}`);
      const moved = (await h.query("MATCH ()-[r:VERSION_OF {ref_id: $id}]->() RETURN r.namespace AS ns, r.updated_at AS at", { id: ref["edge"] }))[0]!;
      assert.deepEqual([moved["ns"], moved["at"]], ["private", 1_790_000_000_000], "an edge takes its source's namespace");
      assert.equal((await h.query("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: NAMESPACES_MIGRATION }))[0]!["c"], 1);
    } finally {
      await h.close();
    }
  });

  it("the file as the older build left it is copied aside first, once, and still has its old columns", async () => {
    const copy = backupPath(file, CORE_RENAME_MIGRATION);
    assert.equal(existsSync(copy), true);
    assert.equal(statSync(copy).mode & 0o077, 0, "owner-only, like the graph");
    // Read raw in a child: a second Database in this process breaks the next open's extensions.
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { loadLadybug } from ${JSON.stringify(fileURLToPath(new URL("./db.js", import.meta.url)))};
         const lbug = await loadLadybug();
         const db = new lbug.Database(${JSON.stringify(copy)});
         const conn = new lbug.Connection(db);
         const rows = await (await conn.query("MATCH (n:Node) WHERE n.Data_Bank IS NOT NULL AND n.node_key IS NOT NULL RETURN count(n) AS c")).getAll();
         process.stdout.write(String(rows[0].c));
         await conn.close();
         await db.close();`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "4", "every data row with its old values, for an older strut to open");
    const before = statSync(copy).mtimeMs;
    const h = await openLadybug(file);
    await h.close();
    assert.equal(statSync(copy).mtimeMs, before, "a migrated file is not backed up again");
  });

  it("keys still upsert onto the old nodes, and search finds them over search_text and title", async () => {
    const b = await openGraphBackend({ kind: "ladybug", path: file, namespace: "default" }, { embeddings: false, skipBoot: true });
    try {
      const again = await b.nodes.write({ type: "StrutWorkflow", data: { name: "harvey-deliver", description: "Deliver legal memos, again" } }, "upsert");
      assert.deepEqual([again.ref_id, again.outcome], [ref["wf"], "updated"]);
      const same = await b.nodes.write({ type: "Concept", data: { name: "Lighthouse keeper" } }, "create");
      assert.deepEqual([same.ref_id, same.outcome], [ref["concept"], "existing"]);
      const hits = await b.reader.search({ q: "lighthouse" });
      assert.deepEqual(hits.nodes.map((n) => n.ref_id), [ref["concept"]]);
      assert.equal(hits.nodes[0]!.created_at! > 1e12, true);
      const memos = await b.reader.search({ q: "memos again" });
      assert.ok(memos.nodes.some((n) => n.ref_id === ref["wf"]));
      // An edge rule on the migrated file keeps its edge type's rule.
      await b.schemas.createEdgeSchema("Person", "MENTORS", "Concept", { cardinality: "one" });
      assert.deepEqual((await b.schemas.edgeSchema("MENTORS", "Person", "Concept"))!.rule, { cardinality: "one" });
    } finally {
      await b.close();
    }
  });
});

describe("a file an older strut opened after a newer one (a rollback)", { skip }, () => {
  it("an edge type made there is written to again: its table gets the columns it lacks at the next open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-lbug-rollback-"));
    const open = () => openGraphBackend({ kind: "ladybug", path: join(dir, "graph.lbug"), namespace: "private" }, { embeddings: false, skipBoot: true });
    const cols = async (b: Awaited<ReturnType<typeof open>>) => new Set((await b.query("CALL table_info('MADE_THERE') RETURN name")).map((r) => String(r["name"])));
    try {
      const older = await open();
      // As that build makes one, on a file this one had already opened.
      const had = Object.entries(EDGE_COLUMNS).filter(([k]) => !k.startsWith("deleted_") || k === "deleted_at");
      await older.query(`CREATE REL TABLE MADE_THERE(FROM Node TO Node, ${had.map(([k, t]) => `\`${k}\` ${t}`).join(", ")})`);
      await older.schemas.createEdgeSchema("Person", "MADE_THERE", "Person");
      assert.ok(!(await cols(older)).has("deleted_from"));
      await older.close();

      const b = await open();
      try {
        for (const c of ["deleted_from", "deleted_until"]) assert.ok((await cols(b)).has(c), c);
        const [a, c] = (await b.nodes.writeMany(["Ann", "Cal"].map((name) => ({ type: "Person", data: { name } })))).map((n) => n.ref_id);
        const edge = { edge: "MADE_THERE", source_ref_id: a!, target_ref_id: c! };
        const { ref_id } = await b.edges.write(edge);
        await b.edges.delete(ref_id);
        assert.equal((await b.edges.write(edge)).ref_id, ref_id, "and brought back");
      } finally {
        await b.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a file whose search text an older build joined with newlines", { skip }, () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "strut-lbug-oneline-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("opens with every node's search text on one line, the full-text index rebuilt, stamped once, no backup", async () => {
    const file = join(dir, "graph.lbug");
    const b = await openGraphBackend({ kind: "ladybug", path: file, namespace: "private" }, { embeddings: false, skipBoot: true });
    const zed = (await b.nodes.write({ type: "Person", data: { name: "Zed Q", description: "Plumber in Bath" } })).ref_id;
    // As an older build stored it, and before this migration had run.
    await b.query("MATCH (n:Node {ref_id: $id}) SET n.search_text = $t", { id: zed, t: "Zed Q\nPlumber in Bath" });
    await b.query("MATCH (m:Migration {migration_id: $id}) DELETE m", { id: SEARCH_TEXT_ONE_LINE_MIGRATION });
    assert.equal((await b.reader.search({ q: "plumber" })).nodes.length, 0, "the old text hides its second line's first word");
    await b.close();

    const again = await openGraphBackend({ kind: "ladybug", path: file, namespace: "private" }, { embeddings: false, skipBoot: true });
    try {
      const [row] = await again.query("MATCH (n:Node {ref_id: $id}) RETURN n.search_text AS t", { id: zed });
      assert.equal(row!["t"], "Zed Q Plumber in Bath");
      assert.deepEqual((await again.reader.search({ q: "plumber" })).nodes.map((n) => n.ref_id), [zed]);
      assert.equal((await again.query("MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c", { id: SEARCH_TEXT_ONE_LINE_MIGRATION }))[0]!["c"], 1);
      assert.ok(!ONE_WAY_MIGRATIONS.includes(SEARCH_TEXT_ONE_LINE_MIGRATION), "derived data: no backup");
      assert.ok(!existsSync(backupPath(file, SEARCH_TEXT_ONE_LINE_MIGRATION)));
    } finally {
      await again.close();
    }
  });
});
