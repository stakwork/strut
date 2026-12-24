// The labelled set for a job's pages (plans/job-pages.md): briefs of
// different kinds of work (scripts/bench-job-pages.json), each with the pages
// under strut's shipped `Job` tree that should apply, through `context/pages`
// and a REAL decision model:
//
//   GOOGLE_API_KEY=… npx tsx scripts/bench-job-pages.ts [--model jev]
//
// Prints what each brief was handed, the pages missed (`want`, not handed)
// and the pages it should not have been handed (neither in `want` nor in
// `ok`, which are fine either way), and the same totals at other thresholds.
// A run is one decision call a brief: half a cent on Gemini Decision.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "../src/core.js";
import type { StrutCapabilities } from "../src/capabilities.js";
import { conceptFiles, seedConcepts, STRUT_CONCEPTS } from "../src/concept-seed.js";
import { openGraphBackend } from "../src/graph/backend.js";
import { PRIVATE_NAMESPACE } from "../src/graph/ladybug/namespaces.js";
import pages from "../src/steps/lib/context/pages.js";

interface Case { brief: string; kind?: string; want: string[]; ok?: string[] }
const cases = JSON.parse(readFileSync(new URL("./bench-job-pages.json", import.meta.url), "utf8")) as Case[];
const files = conceptFiles([STRUT_CONCEPTS]);
for (const c of cases) for (const name of [...c.want, ...(c.ok ?? [])]) if (!(await files.get(name))) throw new Error(`"${name}" is no page strut ships`);

const at = process.argv.indexOf("--model");
const model = at > 0 ? process.argv[at + 1] : undefined;
const used = pages.input.parse({});
const THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9];

const dir = mkdtempSync(join(tmpdir(), "strut-bench-job-pages-"));
const b = await openGraphBackend({ kind: "ladybug", path: join(dir, "graph.lbug"), namespace: PRIVATE_NAMESPACE }, { embeddings: false, skipBoot: true });
try {
  await seedConcepts(b, [STRUT_CONCEPTS]);
  const ctx = { runId: "bench", path: "bench/pages", services: { graph: b, secrets: { get: async (name: string) => process.env[name] } } } as unknown as StepContext<StrutCapabilities>;
  const results: Array<{ c: Case; kept: Array<{ name: string; relevance: number }>; ms: number; cost: number; model?: string }> = [];
  const queue = cases.map((c, i) => ({ c, i }));
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { c, i } = next;
      const t0 = Date.now();
      // Every page with its relevance: the thresholds are applied below.
      const out = await pages.run(pages.input.parse({ under: "Job", message: c.brief, have: [c.kind], threshold: 0, pages: 0, maxMs: 30_000, model }), ctx);
      if (!out.kept?.length) throw new Error(`no answer for "${c.brief.slice(0, 60)}"`);
      results[i] = { c, kept: out.kept, ms: Date.now() - t0, cost: out.cost ?? 0, model: out.model };
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));

  const score = (threshold: number) =>
    results.map(({ c, kept }) => {
      const applies = kept.filter((k) => k.relevance >= threshold);
      const [handed, listed] = [applies.slice(0, used.pages), applies.slice(used.pages)].map((l) => l!.map((k) => k.name)) as [string[], string[]];
      const fine = [...c.want, ...(c.ok ?? [])];
      return { c, applies, handed, listed, missed: c.want.filter((n) => !handed.includes(n)), wrong: handed.filter((n) => !fine.includes(n)) };
    });
  console.log(`# context/pages over \`Job\`: ${cases.length} briefs, ${results[0]!.model}\n`);
  console.log("| brief | handed (relevance) | listed | missed | should not have been |\n| --- | --- | --- | --- | --- |");
  for (const { c, applies, handed, listed, missed, wrong } of score(used.threshold)) {
    const said = (names: string[]) => names.map((n) => `${n} ${applies.find((k) => k.name === n)!.relevance}`).join(", ") || "–";
    console.log(`| ${c.brief.replace(/\s+/g, " ").slice(0, 70)}${c.kind ? ` (${c.kind})` : ""} | ${said(handed)} | ${said(listed)} | ${missed.map((n) => `**${n}** ${results.find((r) => r.c === c)!.kept.find((k) => k.name === n)?.relevance}`).join(", ") || "–"} | ${wrong.join(", ") || "–"} |`);
  }
  const wanted = cases.reduce((n, c) => n + c.want.length, 0);
  console.log("\n| threshold | pages missed | pages handed | of them, should not have been | briefs with neither |\n| --- | --- | --- | --- | --- |");
  for (const t of THRESHOLDS) {
    const s = score(t);
    const sum = (f: (r: (typeof s)[number]) => number) => s.reduce((n, r) => n + f(r), 0);
    console.log(`| ${t}${t === used.threshold ? " (used)" : ""} | ${sum((r) => r.missed.length)} of ${wanted} | ${sum((r) => r.handed.length)} | ${sum((r) => r.wrong.length)} | ${s.filter((r) => !r.missed.length && !r.wrong.length).length} of ${cases.length} |`);
  }
  const ms = results.map((r) => r.ms).sort((x, y) => x - y);
  const cost = results.reduce((n, r) => n + r.cost, 0);
  console.log(`\nA brief took ${ms[ms.length >> 1]} ms (median), ${ms.at(-1)} ms (most). ${cost ? `All of it cost $${cost.toFixed(4)}` : "This model has no price here"}.`);
} finally {
  await b.close();
  rmSync(dir, { recursive: true, force: true });
}
