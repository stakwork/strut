/**
 * `npm test`: every unit test file, the longest first. `STRUT_TEST_SHARD=2/6`
 * runs one shard of them (test-shards.mjs), as CI's unit job does.
 *
 * A test still running after 2 minutes fails with its name, and a file that
 * left something open still ends. Run it with tsx: the runner starts each
 * file with the flags this process has, tsx's loader among them.
 */
import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { longest } from "./longest-files.mjs";
import { deal } from "./test-shards.mjs";

const all = globSync(["src/**/*.test.ts", "kit/src/**/*.test.ts", "web/src/**/*.test.ts", "scripts/*.test.ts", "scripts/*.test.mjs"]);
const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.STRUT_TEST_SHARD || "1/1");
const files = shard && deal(all, Number(shard[2]))[Number(shard[1]) - 1];
if (!files) throw new Error(`STRUT_TEST_SHARD must be <index>/<total>, got ${process.env.STRUT_TEST_SHARD}`);

const took = [];
process.on("exit", () => console.log(longest(took).trimEnd()));
run({ files, concurrency: true, timeout: 120_000, forceExit: true })
  .on("test:fail", () => (process.exitCode = 1))
  .on("test:summary", (e) => took.push(e))
  .compose(spec)
  .pipe(process.stdout);
