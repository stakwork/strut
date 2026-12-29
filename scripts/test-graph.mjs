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
import { GRAPH_OTHER, GRAPH_SECONDS, deal } from "./test-shards.mjs";

// `npm run test:graph -- src/graph/claims.test.ts` runs just that file, under the same lock.
let files = process.argv.length > 2 ? process.argv.slice(2) : ["src/graph/*.test.ts", "src/steps/lib/graph/*.test.ts", "src/concept-seed.test.ts", "src/packages/install.test.ts", "src/packages/build.test.ts", "src/packages/graph-types.test.ts", "src/packages/repo-types.test.ts", "src/apps/graph-types.test.ts", "src/history.test.ts", "src/usage.test.ts", "src/node-files.test.ts", "src/steps/lib/dictation/dictation-vocabulary.test.ts", "src/steps/lib/lingo/lingo.test.ts"];
// `STRUT_TEST_SHARD=2/6` runs one shard of the files, dealt by the time each
// takes (test-shards.mjs): CI's graph job runs its shards in parallel, each
// against a Neo4j of its own.
const shard = process.env.STRUT_TEST_SHARD;
if (shard) {
  const [, index, total] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) ?? [];
  files = total && deal(globSync(files), Number(total), GRAPH_SECONDS, GRAPH_OTHER)[index - 1];
  // Never on to the runner with no file: it would look for tests itself.
  if (!files?.length) throw new Error(`STRUT_TEST_SHARD must be <index>/<total> and name a shard with files, got ${shard}`);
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
