// The copy the old memory is read from holds what a killed process left
// beside the file (_db.ts).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testBackends } from "../../../graph/test-util.js";
import { copyDatabase, oldMemory } from "./_db.js";

const skip = testBackends().find((b) => b.kind === "ladybug")!.skip;

describe("the copy of the old memory database", () => {
  const dir = mkdtempSync(join(tmpdir(), "strut-old-memory-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("takes each file a kill leaves, a checkpoint's .shadow included", () => {
    mkdirSync(join(dir, "from"));
    mkdirSync(join(dir, "to"));
    const names = ["graph.lbug", "graph.lbug.shadow", "graph.lbug.wal", "graph.lbug.wal.checkpoint"];
    for (const n of names) writeFileSync(join(dir, "from", n), n);
    copyDatabase(join(dir, "from", "graph.lbug"), join(dir, "to", "graph.lbug"));
    assert.deepEqual(readdirSync(join(dir, "to")).sort(), names);
    for (const n of names) assert.equal(readFileSync(join(dir, "to", n), "utf-8"), n);
  });

  it("has the latest writes after a kill during a checkpoint", { skip }, async () => {
    const file = join(dir, "graph.lbug");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { loadLadybug } from ${JSON.stringify(fileURLToPath(new URL("../../../graph/ladybug/db.js", import.meta.url)))};
         import { createTables } from ${JSON.stringify(fileURLToPath(new URL("./_db.js", import.meta.url)))};
         const lbug = await loadLadybug();
         const conn = new lbug.Connection(new lbug.Database(${JSON.stringify(file)}));
         await createTables((q) => conn.query(q));
         await conn.query("CREATE (:Entity {ref_id: 'before'})");
         await conn.query("CHECKPOINT");
         await conn.query("CREATE (:Entity {ref_id: 'latest'})");
         process.kill(process.pid, "SIGKILL");`,
      ],
      { env: process.env, encoding: "utf-8" },
    );
    assert.equal(child.signal, "SIGKILL", child.stderr);
    // A checkpoint renames the WAL first; a kill right after leaves this.
    renameSync(`${file}.wal`, `${file}.wal.checkpoint`);
    const query = await oldMemory(file);
    assert.deepEqual((await query("MATCH (e:Entity) RETURN e.ref_id AS id ORDER BY id")).map((r) => r["id"]), ["before", "latest"]);
  });
});
