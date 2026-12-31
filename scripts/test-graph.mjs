/**
 * `npm run test:graph`, one run at a time per test database.
 *
 * Every live graph test wipes the database, so two runs against one Neo4j
 * fail each other in ways that look like flaky tests (IndexDropFailed, lock
 * timeouts, missing nodes). The second run is easy to start by accident:
 * another worktree, or a run whose `npm` was SIGKILLed, which orphans the
 * tsx test tree instead of stopping it. So a run holds a lock file with its
 * pid, a later run waits for it, and a dead holder's lock is taken over.
 */
import { spawn } from "node:child_process";
import { globSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GRAPH_OTHER, GRAPH_SECONDS, GRAPH_TEST_GLOBS, deal, parseShard, parseTestFiles } from "./test-shards.mjs";

// `npm run test:graph -- src/graph/claims.test.ts` or `STRUT_TEST_FILES=...` runs just those files, under the same lock.
const cliFiles = process.argv.slice(2);
const envFiles = cliFiles.length === 0 ? parseTestFiles(process.env.STRUT_TEST_FILES) : null;
const explicit = cliFiles.length > 0 || envFiles !== null;
let files = cliFiles.length > 0 ? cliFiles : (envFiles ?? GRAPH_TEST_GLOBS);

if (explicit && files.length === 0) {
  console.log("[test:graph] no test files selected; skipping");
  process.exit(0);
}

// `STRUT_TEST_SHARD=2/6` runs one shard of the files, dealt by the time each
// takes (test-shards.mjs): CI's graph job runs its shards in parallel, each
// against a Neo4j of its own.
const shard = process.env.STRUT_TEST_SHARD;
if (shard) {
  const parsed = parseShard(shard);
  if (!parsed) throw new Error(`STRUT_TEST_SHARD must be <index>/<total> and name a shard with files, got ${shard}`);
  const expanded = [];
  const seen = new Set();
  for (const entry of files) {
    const matches = /[*?[\]{}]/.test(entry) ? globSync(entry) : [entry];
    for (const m of matches) {
      if (!seen.has(m)) {
        seen.add(m);
        expanded.push(m);
      }
    }
  }
  files = deal(expanded, parsed.total, GRAPH_SECONDS, GRAPH_OTHER)[parsed.index - 1];
  // Never on to the runner with no file: it would look for tests itself.
  if (!files?.length) {
    if (explicit) {
      console.log(`[test:graph] no test files selected for shard ${parsed.index}/${parsed.total}; skipping`);
      process.exit(0);
    }
    throw new Error(`STRUT_TEST_SHARD must be <index>/<total> and name a shard with files, got ${shard}`);
  }
}

const uri = process.env.STRUT_TEST_NEO4J_URI ?? "";
const lock = join(tmpdir(), `strut-test-graph-${uri.replace(/\W+/g, "_")}.lock`);

const holder = () => {
  try {
    const pid = Number(readFileSync(lock, "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return e.code === "EPERM" ? -1 : 0; // alive (someone else's) : gone
  }
};

// Written aside and linked into place: the lock never exists without its pid.
const mine = `${lock}.${process.pid}`;
writeFileSync(mine, String(process.pid));
for (let told = false; ; ) {
  try {
    linkSync(mine, lock);
    break;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const pid = holder();
  if (!pid) rmSync(lock, { force: true });
  else {
    if (!told) console.error(`[test:graph] waiting for the run holding ${lock} (pid ${pid}) to finish`);
    told = true;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
rmSync(mine);

const release = () => {
  try {
    if (readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
  } catch {}
};
const report = ["spec", "./scripts/longest-files.mjs"].flatMap((r) => [`--test-reporter=${r}`, "--test-reporter-destination=stdout"]);
// No index followed, as `npm test` runs: a test never reaches index.stadeum.ai.
const child = spawn("tsx", ["--test", "--test-concurrency=1", ...report, ...files], { stdio: "inherit", env: { STRUT_PACKAGE_INDEXES: "[]", ...process.env } });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
child.on("exit", (code, signal) => {
  release();
  process.exit(code ?? (signal ? 1 : 0));
});
