import { z } from "zod";
import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { pathInside } from "../../../links.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

/**
 * A TRIAL'S DATASET IN A RUN'S FOLDER: the file `knowledge/dataset` built
 * (src/datasets.ts, `GET /trials/:id/dataset`), copied into the run's own
 * folder (its artifact dir, where `exec` starts), so a program the run
 * starts next reads it: a package's trainer. One conversation a line, each
 * `split: train` or `split: test`, as built. The same gate as the build:
 * an admin's page, an accepted proposal, or a job with a budget; never a
 * trial's own run.
 */
export default defineStep({
  type: "knowledge/dataset-file",
  effect: "read",
  description:
    "Copy a trial's dataset (built by knowledge/dataset) into this run's folder, for a program the run starts next (a trainer's exec step). One conversation a line, each split: train or split: test. Admin page, or a job with a budget.",
  input: z.object({
    trial: z.string().describe("The trial's id."),
    path: z.string().default("dataset.jsonl").describe("Where in the run's folder, relative (default dataset.jsonl)."),
  }),
  output: z.object({
    path: z.string(),
    lines: z.number(),
    train: z.number(),
    test: z.number(),
    bytes: z.number(),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    await requireAdminOrBudget(ctx, "knowledge/dataset-file");
    const from = await requireTrials(ctx, "knowledge/dataset-file").datasetFile(cfg.trial);
    if (!from) throw new Error(`no dataset built from the trial "${cfg.trial}": knowledge/dataset builds one`);
    const artifacts = ctx.services?.artifacts;
    if (!artifacts) throw new Error("knowledge/dataset-file needs the run's folder (ctx.services.artifacts)");
    if (isAbsolute(cfg.path) || cfg.path.split(/[\\/]/).includes("..")) {
      throw new Error(`knowledge/dataset-file: path is relative, inside the run's folder: ${cfg.path}`);
    }
    const base = await artifacts.dir(ctx.runId);
    await mkdir(base, { recursive: true });
    const to = pathInside(base, cfg.path);
    const made = await mkdir(dirname(to), { recursive: true });
    let lines = 0;
    let train = 0;
    let test = 0;
    let bytes = 0;
    const file = await open(to, "w");
    try {
      for await (const line of createInterface({ input: createReadStream(from), crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        const split = (JSON.parse(line) as { split?: string }).split;
        if (split === "test") test++;
        else train++;
        const text = line + "\n";
        await file.write(text);
        lines++;
        bytes += Buffer.byteLength(text);
      }
    } finally {
      await file.close();
    }
    await handToSandbox(...[made, to].filter((p): p is string => !!p));
    return { path: cfg.path, lines, train, test, bytes };
  },
});
