/**
 * `npm test`: every unit test file, the longest first. `STRUT_TEST_SHARD=2/6`
 * runs one shard of them (test-shards.mjs), as CI's unit job does.
 *
 * A test still running after 2 minutes fails with its name, and a file that
 * left something open still ends. Run it with tsx: the runner starts each
 * file with the flags this process has, tsx's loader among them.
 */
import { globSync } from "node:fs";
import { relative } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { deal } from "./test-shards.mjs";

const all = globSync(["src/**/*.test.ts", "kit/src/**/*.test.ts", "web/src/**/*.test.ts", "scripts/*.test.ts", "scripts/*.test.mjs"]);
const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.STRUT_TEST_SHARD || "1/1");
const files = shard && deal(all, Number(shard[2]))[Number(shard[1]) - 1];
if (!files) throw new Error(`STRUT_TEST_SHARD must be <index>/<total>, got ${process.env.STRUT_TEST_SHARD}`);

const took = [];
process.on("exit", () => {
  const longest = took.sort((a, b) => b.ms - a.ms).slice(0, 12);
  console.log(`\nThe longest files, in seconds:\n${longest.map((f) => `${String(Math.round(f.ms / 1000)).padStart(5)} ${f.file}`).join("\n")}`);
});
run({ files, concurrency: true, timeout: 120_000, forceExit: true })
  .on("test:fail", () => (process.exitCode = 1))
  .on("test:summary", (e) => e.file && took.push({ file: relative(process.cwd(), e.file), ms: e.duration_ms }))
  .compose(spec)
  .pipe(process.stdout);
