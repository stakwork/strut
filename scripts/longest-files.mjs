/**
 * A test run's longest files, in seconds, printed at its end: how a file that
 * belongs in test-shards.mjs is noticed. The default export is a reporter for
 * node's runner (`--test-reporter`), which scripts/test-graph.mjs adds.
 */
import { relative } from "node:path";

/** `took`: the runner's `test:summary` events, one a file. */
export function longest(took) {
  const files = took.filter((e) => e.file).sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 12);
  return `\nThe longest files, in seconds:\n${files.map((e) => `${String(Math.round(e.duration_ms / 1000)).padStart(5)} ${relative(process.cwd(), e.file)}`).join("\n")}\n`;
}

export default async function* (events) {
  const took = [];
  for await (const e of events) if (e.type === "test:summary") took.push(e.data);
  yield longest(took);
}
