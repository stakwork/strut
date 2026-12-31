import { z } from "zod";
import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { defineStep, type StepContext } from "../../../core.js";
import { pathInside } from "../../../links.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

/**
 * BUILD A DATASET from a kept trial that recorded its model calls
 * (`knowledge/trial { record: true }`; src/datasets.ts): each loop of the
 * work of every sample whose checks all passed, as one conversation in the
 * OpenAI chat format, every assistant message marked trained or not. What
 * came before a case's person's last message is never trained, whole
 * samples are held out, secrets are masked. The file is the trial's
 * (`GET /trials/:id/dataset`); this answers what it holds.
 *
 * With `into`, the built file (or its `split` alone) is also written into
 * the run's own folder, where a program the run starts next reads it: a
 * package's trainer. A package's own steps hold no `trials`, and in
 * container mode an `exec` step's sandbox sees the run's folder, not
 * `<dataDir>/trials`.
 */
export default defineStep({
  type: "knowledge/dataset",
  effect: "write",
  description:
    "Build a training dataset from a trial that recorded its calls (knowledge/trial with record): every sample whose checks all passed, one conversation a line, only what followed a person's last message trained, `holdOut` whole samples held out, secrets masked. " +
    "Returns what it holds; GET /trials/:id/dataset downloads it. `into` also writes it (or one `split`) into this run's folder, for a program the run starts next. Admin page, or a job with a budget.",
  input: z.object({
    trial: z.string().describe("The trial's id."),
    arms: z.array(z.string()).optional().describe('Only these arms (a branch or "main"); absent: all.'),
    cases: z.array(z.string()).optional().describe("Only these cases, by id; absent: all."),
    holdOut: z.number().int().min(0).default(0).describe("Whole samples to hold out, marked split: test."),
    into: z.string().optional().describe("Also write the file here, a path relative inside this run's folder (e.g. dataset.jsonl)."),
    split: z.enum(["train", "test"]).optional().describe("With into: only this split's lines."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/dataset");
    if (cfg.split && cfg.into === undefined) throw new Error("knowledge/dataset: split goes with into, the path in the run's folder to write it to");
    if (cfg.into !== undefined && (!cfg.into || isAbsolute(cfg.into) || cfg.into.split(/[\\/]/).includes(".."))) {
      throw new Error(`knowledge/dataset: into is a path relative inside the run's folder: ${cfg.into}`);
    }
    const trials = requireTrials(ctx, "knowledge/dataset");
    const r = await trials.dataset(cfg.trial, {
      ...(cfg.arms?.length ? { arms: cfg.arms } : {}),
      ...(cfg.cases?.length ? { cases: cfg.cases } : {}),
      holdOut: cfg.holdOut,
      ...(ctx.actor ? { by: ctx.actor } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    if (cfg.into === undefined) return r.dataset;
    const from = await trials.datasetFile(cfg.trial);
    if (!from) throw new Error(`knowledge/dataset: the dataset of "${cfg.trial}" was built but its file is not there`);
    return { ...r.dataset, file: await writeInto(ctx, from, cfg.into, cfg.split) };
  },
});

/** The built file, or one split of it, at `path` in the run's own folder. */
async function writeInto(ctx: StepContext, from: string, path: string, split: "train" | "test" | undefined) {
  const artifacts = (ctx.services as { artifacts?: { dir(runId: string): Promise<string> } } | undefined)?.artifacts;
  if (!artifacts) throw new Error("knowledge/dataset: into needs the run's folder (ctx.services.artifacts)");
  const base = await artifacts.dir(ctx.runId);
  await mkdir(base, { recursive: true });
  const to = pathInside(base, path);
  const made = await mkdir(dirname(to), { recursive: true });
  let lines = 0;
  let bytes = 0;
  const file = await open(to, "w");
  try {
    for await (const line of createInterface({ input: createReadStream(from), crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      if (split && (JSON.parse(line) as { split?: string }).split !== split) continue;
      const text = line + "\n";
      await file.write(text);
      lines++;
      bytes += Buffer.byteLength(text);
    }
  } finally {
    await file.close();
  }
  await handToSandbox(...[made, to].filter((p): p is string => !!p));
  return { path, ...(split ? { split } : {}), lines, bytes };
}
