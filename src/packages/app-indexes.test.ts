import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { appIndexMigration, idempotentIndexSql } from "./app-indexes.js";
import { withLiveIndexes } from "./build.js";

const MIGRATION = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, done INTEGER);\nCREATE INDEX notes_done ON notes (done);\n";
const files = () => new Map([["db/001.sql", Buffer.from(MIGRATION)], ["app.yaml", Buffer.from("title: x\n")]]);
const memory = () => new DatabaseSync(":memory:");
const liveDb = (extra: string[] = []) => {
  const db = memory();
  db.exec(MIGRATION);
  for (const s of extra) db.exec(s);
  return db;
};

describe("idempotentIndexSql", () => {
  it("adds IF NOT EXISTS once, keeping UNIQUE", () => {
    assert.equal(idempotentIndexSql("CREATE INDEX a ON t (x)"), "CREATE INDEX IF NOT EXISTS a ON t (x)");
    assert.equal(idempotentIndexSql("CREATE UNIQUE INDEX a ON t (x)"), "CREATE UNIQUE INDEX IF NOT EXISTS a ON t (x)");
    assert.equal(idempotentIndexSql("CREATE INDEX IF NOT EXISTS a ON t (x)"), "CREATE INDEX IF NOT EXISTS a ON t (x)");
  });
});

describe("appIndexMigration", () => {
  it("carries nothing when the live database has only what the migrations make", () => {
    assert.equal(appIndexMigration(liveDb(), files(), memory).migration, undefined);
  });

  it("carries an index made on the live database, and the migration applies twice", () => {
    const { migration, warnings } = appIndexMigration(liveDb(["CREATE INDEX notes_body ON notes (body)"]), files(), memory);
    assert.deepEqual(warnings, []);
    assert.match(migration!.file, /^db\/zz-indexes-[0-9a-f]{8}\.sql$/);
    assert.match(migration!.sql, /CREATE INDEX IF NOT EXISTS notes_body ON notes \(body\);/);
    assert.doesNotMatch(migration!.sql, /notes_done/);
    const target = memory();
    target.exec(MIGRATION);
    target.exec(migration!.sql);
    target.exec(migration!.sql);
    const names = (target.prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    assert.deepEqual(names, ["notes_body", "notes_done"]);
  });

  it("names the migration by its text, so another set is another file", () => {
    const a = appIndexMigration(liveDb(["CREATE INDEX i1 ON notes (body)"]), files(), memory).migration!;
    const b = appIndexMigration(liveDb(["CREATE INDEX i2 ON notes (body)"]), files(), memory).migration!;
    assert.notEqual(a.file, b.file);
  });

  it("says an index on a table no migration makes, and leaves it out", () => {
    const live = liveDb(["CREATE TABLE scratch (a)", "CREATE INDEX scratch_a ON scratch (a)"]);
    const { migration, warnings } = appIndexMigration(live, files(), memory);
    assert.equal(migration, undefined);
    assert.match(warnings[0]!, /scratch_a is on scratch, a table no migration makes/);
  });

  it("reads nothing when the migrations do not apply", () => {
    const bad = new Map([["db/001.sql", Buffer.from("NOT SQL")]]);
    const { migration, warnings } = appIndexMigration(liveDb(), bad, memory);
    assert.equal(migration, undefined);
    assert.match(warnings[0]!, /migrations do not apply/);
  });
});

describe("withLiveIndexes", () => {
  it("adds the migration to an app that has a database, and leaves one without alone", async () => {
    const db = liveDb(["CREATE INDEX notes_body ON notes (body)"]);
    const appDb = { has: (n: string) => n === "acme/x", open: async () => db };
    const warnings = new Set<string>();
    const out = await withLiveIndexes({ appDb }, "acme/x", files(), warnings);
    assert.deepEqual([...out.keys()].filter((k) => k.startsWith("db/")).length, 2);
    const same = files();
    assert.equal(await withLiveIndexes({ appDb }, "acme/other", same, warnings), same);
    assert.equal(await withLiveIndexes({}, "acme/x", same, warnings), same);
  });
});
