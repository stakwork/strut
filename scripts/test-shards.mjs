/**
 * Which test files a shard of `npm test` runs, and in what order.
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

/** `files` in `total` shards: the longest first, each to the shard with the
 *  least so far. A shard keeps that order: a long file started last would
 *  run on alone after the rest. */
export function deal(files, total, seconds = SECONDS) {
  const time = (f) => seconds[f] ?? OTHER;
  const shards = Array.from({ length: total }, () => ({ time: 0, files: [] }));
  for (const f of [...files].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
    const least = shards.reduce((x, y) => (y.time < x.time ? y : x));
    least.files.push(f);
    least.time += time(f);
  }
  return shards.map((s) => s.files);
}
