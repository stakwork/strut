/**
 * `npm test`: every unit test file, the longest first. `STRUT_TEST_SHARD=2/6`
 * runs one shard of them (test-shards.mjs), as CI's unit job does.
 *
 * Explicit test files can be passed as CLI arguments (`npm test -- src/a.test.ts`)
 * or via `STRUT_TEST_FILES` (JSON array or newline/comma/whitespace-separated),
 * and combine cleanly with `STRUT_TEST_SHARD`.
 *
 * A test still running after 2 minutes fails with its name, and a file that
 * left something open still ends. Run it with tsx: the runner starts each
 * file with the flags this process has, tsx's loader among them.
 */
import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { longest } from "./longest-files.mjs";
import { UNIT_TEST_GLOBS, deal, parseShard, parseTestFiles } from "./test-shards.mjs";

const cliFiles = process.argv.slice(2);
const envFiles = cliFiles.length === 0 ? parseTestFiles(process.env.STRUT_TEST_FILES) : null;
const explicit = cliFiles.length > 0 || envFiles !== null;
const patterns = cliFiles.length > 0 ? cliFiles : (envFiles ?? UNIT_TEST_GLOBS);

const expand = (list) => {
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const matches = /[*?[\]{}]/.test(entry) ? globSync(entry) : [entry];
    for (const m of matches) {
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
  }
  return out;
};

const all = expand(patterns);
const shard = parseShard(process.env.STRUT_TEST_SHARD || "1/1");
if (!shard) throw new Error(`STRUT_TEST_SHARD must be <index>/<total>, got ${process.env.STRUT_TEST_SHARD}`);
const files = deal(all, shard.total)[shard.index - 1];

if (files.length === 0) {
  if (explicit) {
    console.log(`[test] no test files selected for shard ${shard.index}/${shard.total}; skipping`);
    process.exit(0);
  }
  throw new Error(`STRUT_TEST_SHARD must name a shard with files, got ${process.env.STRUT_TEST_SHARD}`);
}

const took = [];
process.on("exit", () => console.log(longest(took).trimEnd()));
run({ files, concurrency: true, timeout: 120_000, forceExit: true })
  .on("test:fail", () => (process.exitCode = 1))
  .on("test:summary", (e) => took.push(e))
  .compose(spec)
  .pipe(process.stdout);
