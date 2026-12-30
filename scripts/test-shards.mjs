/**
 * Which test files a shard of `npm test` or `npm run test:graph` runs, and in
 * what order.
 *
 * Files are dealt by how long each takes, not by turns as node's
 * `--test-shard` does. Most files take a second and a few take minutes, so by
 * turns the long ones met in one shard by chance, and met elsewhere whenever
 * a file was added: on 2026-12-23 one shard ran out of its 15 minutes while
 * another took 6.
 */

/** Seconds a file takes on CI (the mean of three runs, 2026-12-23), for the
 *  long ones. Only the balance rests on these: a file that is not here, or
 *  whose time has moved, still runs. A shard prints its longest files at its
 *  end; one of a minute or more that is missing belongs here. */
export const SECONDS = {
  "src/graph/trials.test.ts": 350,
  "src/history.test.ts": 327,
  "src/graph/dream-readers.test.ts": 280,
  "src/graph/verify.test.ts": 262,
  "src/graph/dream.test.ts": 240,
  "src/graph/dream-changes.test.ts": 231,
  "src/graph/branches.test.ts": 194,
  "src/graph/memory-picked.test.ts": 193,
  "src/graph/branch-merge.test.ts": 165,
  "src/graph/errors.test.ts": 130,
  "src/graph/verify-parallel-budget-artifacts.test.ts": 119,
  "src/packages/install.test.ts": 118,
  "src/packages/build.test.ts": 112,
  "src/concept-seed.test.ts": 110,
  "src/packages/pushes.test.ts": 101,
  "src/packages/repos.test.ts": 94,
  "src/packages/repo-types.test.ts": 92,
  "src/apps/knowledge.test.ts": 82,
  "src/packages/graph-types.test.ts": 80,
  "src/packages/repo-pages.test.ts": 74,
  "src/graph/concept-tree-evals.test.ts": 72,
  "src/apps/apps.test.ts": 70,
  "src/packages/subscriptions.test.ts": 66,
  "src/apps/tools.test.ts": 65,
  "src/home-sync.test.ts": 65,
  "src/graph/projector.test.ts": 62,
};
/** Any other file, its start-up included. */
const OTHER = 8;

/** The same for `npm run test:graph` as CI's graph job runs it: each file's
 *  Neo4j half only, one file at a time (the mean of three runs on main,
 *  2026-12-24). */
export const GRAPH_SECONDS = {
  "src/graph/memory-picked.test.ts": 291,
  "src/graph/projector.test.ts": 280,
  "src/graph/verify.test.ts": 200,
  "src/graph/dream-changes.test.ts": 200,
  "src/graph/trials.test.ts": 183,
  "src/concept-seed.test.ts": 174,
  "src/graph/branches.test.ts": 135,
  "src/graph/branch-merge.test.ts": 119,
  "src/history.test.ts": 105,
  "src/graph/node-writer.test.ts": 104,
  "src/graph/errors.test.ts": 104,
  "src/graph/dream.test.ts": 95,
  "src/usage.test.ts": 92,
  "src/packages/graph-types.test.ts": 79,
  "src/packages/build.test.ts": 75,
  "src/graph/verify-parallel-budget-artifacts.test.ts": 74,
  "src/packages/install.test.ts": 69,
  "src/graph/search.test.ts": 66,
  "src/packages/repo-types.test.ts": 62,
};
/** The mean of its other files. */
export const GRAPH_OTHER = 13;

/** The default unit test globs run by `npm test` (`scripts/test.mjs`). */
export const UNIT_TEST_GLOBS = [
  "src/**/*.test.ts",
  "kit/src/**/*.test.ts",
  "web/src/**/*.test.ts",
  "scripts/*.test.ts",
  "scripts/*.test.mjs",
];

/** The default Neo4j graph test globs/files run by `npm run test:graph` (`scripts/test-graph.mjs`). */
export const GRAPH_TEST_GLOBS = [
  "src/graph/*.test.ts",
  "src/steps/lib/graph/*.test.ts",
  "src/concept-seed.test.ts",
  "src/packages/install.test.ts",
  "src/packages/build.test.ts",
  "src/packages/graph-types.test.ts",
  "src/packages/repo-types.test.ts",
  "src/apps/graph-types.test.ts",
  "src/history.test.ts",
  "src/usage.test.ts",
  "src/node-files.test.ts",
  "src/steps/lib/dictation/dictation-vocabulary.test.ts",
  "src/steps/lib/lingo/lingo.test.ts",
];

/** Parse `STRUT_TEST_FILES` (JSON array or newline/comma/whitespace-separated list).
 *  Returns `null` when unset, or a deduplicated string array (possibly empty). */
export function parseTestFiles(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return [];
  let items;
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
      throw new Error("STRUT_TEST_FILES JSON must be an array of file paths");
    }
    items = parsed;
  } else {
    items = trimmed.split(/[\r\n,\s]+/);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** Parse `<index>/<total>` shard spec (`1 <= index <= total`). Returns null if invalid. */
export function parseShard(raw) {
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(raw ?? ""));
  if (!m) return null;
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (index > total) return null;
  return { index, total };
}

/** `files` in `total` shards: the longest first, each to the shard with the
 *  least so far. A shard keeps that order: a long file started last would
 *  run on alone after the rest. */
export function deal(files, total, seconds = SECONDS, other = OTHER) {
  const time = (f) => seconds[f] ?? other;
  const shards = Array.from({ length: total }, () => ({ time: 0, files: [] }));
  for (const f of [...files].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
    const least = shards.reduce((x, y) => (y.time < x.time ? y : x));
    least.files.push(f);
    least.time += time(f);
  }
  return shards.map((s) => s.files);
}
