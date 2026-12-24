import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { SECONDS, deal } from "./test-shards.mjs";

describe("the shards of npm test", () => {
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
    assert.deepEqual(Object.keys(SECONDS).filter((f) => !existsSync(f)), []);
  });
});
