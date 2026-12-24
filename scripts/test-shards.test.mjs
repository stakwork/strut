import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { longest } from "./longest-files.mjs";
import { GRAPH_SECONDS, SECONDS, deal } from "./test-shards.mjs";

describe("the shards of npm test and npm run test:graph", () => {
  const files = Array.from({ length: 50 }, (_, i) => `f${i}`);

  it("runs every file in one shard and no other, whatever order they came in", () => {
    const shards = deal(files, 6);
    assert.deepEqual(shards.flat().sort(), [...files].sort());
    assert.deepEqual(deal([...files].reverse(), 6), shards);
    assert.equal(deal(files, 1)[0].length, files.length);
  });

  it("keeps the long files apart, and starts each shard with its longest", () => {
    const seconds = { f3: 300, f9: 290, f15: 280, f21: 100, f27: 90 };
    const shards = deal(files, 3, seconds);
    assert.deepEqual(shards.map((s) => s[0]), ["f3", "f9", "f15"]);
    const times = shards.map((s) => s.reduce((n, f) => n + (seconds[f] ?? 8), 0));
    assert.ok(Math.max(...times) - Math.min(...times) <= 100, String(times));
  });

  it("times files that exist", () => {
    assert.deepEqual(Object.keys({ ...SECONDS, ...GRAPH_SECONDS }).filter((f) => !existsSync(f)), []);
  });

  it("prints the longest files, longest first, and not the whole run's own summary", () => {
    const at = (file, s) => ({ file: file && `${process.cwd()}/${file}`, duration_ms: s * 1000 });
    assert.equal(longest([at("src/a.test.ts", 2), at("src/b.test.ts", 61.4), at(undefined, 63)]), "\nThe longest files, in seconds:\n   61 src/b.test.ts\n    2 src/a.test.ts\n");
  });
});
