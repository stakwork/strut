/**
 * knowledge/dataset as a step: who may build one (an admin's page, a
 * budgeted job, an accepted proposal; never a trial's run), and `into`, the
 * built file (or one split of it) written into the run's own folder for a
 * program the run starts next (a package's trainer). How a dataset is
 * built is in src/graph/trial-runs.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "../../../core.js";
import dataset from "./dataset.js";

describe("knowledge/dataset: the build as a step, and `into` the run's folder", () => {
  let dir = "";
  let built = "";
  const lines = [
    { sample: "r1", case: "c1", split: "train", messages: [] },
    { sample: "r2", case: "c1", split: "test", messages: [] },
    { sample: "r3", case: "c2", split: "train", messages: [] },
  ].map((l) => JSON.stringify(l));
  const info = { at: "2026-12-30T00:00:00.000Z", arms: ["main"], holdOut: 1, samples: 3, heldOut: 1, conversations: 3, trained: 3, bytes: 0, left: { failed: 0, unjudged: 0, unended: 0, unrecorded: 0 } };
  const asked: unknown[] = [];
  const marked: string[] = [];
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-dataset-step-"));
    built = join(dir, "datasets", "t1.jsonl");
    await mkdir(join(dir, "datasets"), { recursive: true });
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const services = {
    trials: {
      dataset: async (id: string, opts: unknown) => {
        asked.push([id, opts]);
        if (id !== "t1") return { error: `no trial "${id}" here` };
        await writeFile(built, lines.join("\n") + "\n\n");
        return { ok: true as const, dataset: info };
      },
      datasetFile: async (id: string) => (id === "t1" ? built : null),
      markEval: async (job: string) => void marked.push(job),
    },
    jobs: { budget: async (id: string) => (id === "train-job" ? { usd: 5, spentUsd: 0, leftUsd: 5 } : undefined) },
    artifacts: { dir: async (runId: string) => join(dir, "runs", runId) },
  };
  /** A run of a job: `budgeted` when its job has a budget. */
  const run = (budgeted: boolean, extra: Partial<StepContext> = {}): StepContext =>
    ({
      runId: "run1",
      workflow: "acme/trainer/train",
      path: "dataset",
      scope: {},
      input: undefined,
      emit: async () => {},
      job: budgeted ? "train-job" : "plain-job",
      budgetJob: budgeted ? "train-job" : "plain-job",
      actor: "ann",
      services,
      ...extra,
    }) as unknown as StepContext;
  const cfg = (c: Record<string, unknown>) => dataset.input.parse({ trial: "t1", ...c });

  it("builds and answers what it holds, writing nothing in the run's folder", async () => {
    assert.deepEqual(await dataset.run(cfg({ holdOut: 1 }), run(true)), info);
    assert.deepEqual(asked.at(-1), ["t1", { holdOut: 1, by: "ann" }]);
    await assert.rejects(stat(join(dir, "runs", "run1")), /ENOENT/);
    assert.deepEqual(marked, ["train-job"], "a budgeted job that builds one works on evals");
  });

  it("into: writes the built file into the run's folder and says so", async () => {
    const out = await dataset.run(cfg({ holdOut: 1, into: "dataset.jsonl" }), run(true));
    assert.deepEqual(out, { ...info, file: { path: "dataset.jsonl", lines: 3, bytes: lines.join("\n").length + 1 } });
    assert.equal(await readFile(join(dir, "runs", "run1", "dataset.jsonl"), "utf8"), lines.join("\n") + "\n");
  });

  it("into with a split: that split's lines alone, in a folder of its own", async () => {
    const out = await dataset.run(cfg({ into: "data/test.jsonl", split: "test" }), run(true));
    assert.deepEqual((out as { file: unknown }).file, { path: "data/test.jsonl", split: "test", lines: 1, bytes: lines[1]!.length + 1 });
    assert.equal(await readFile(join(dir, "runs", "run1", "data", "test.jsonl"), "utf8"), lines[1] + "\n");
  });

  it("into stays inside the run's folder, and a split needs it; both refused before anything is built", async () => {
    const before = asked.length;
    for (const into of ["../out.jsonl", "/tmp/out.jsonl", "a/../../out.jsonl", ""]) {
      await assert.rejects(async () => dataset.run(cfg({ into }), run(true)), /into is a path relative inside the run's folder/);
    }
    await assert.rejects(async () => dataset.run(cfg({ split: "train" }), run(true)), /split goes with into/);
    assert.equal(asked.length, before, "no build for a call it refuses");
  });

  it("says why the build failed", async () => {
    await assert.rejects(async () => dataset.run(dataset.input.parse({ trial: "t2", into: "d.jsonl" }), run(true)), /no trial "t2" here/);
  });

  it("is a budgeted job's or an admin's, never a plain run's or a trial's", async () => {
    await assert.rejects(async () => dataset.run(cfg({ into: "dataset.jsonl" }), run(false)), /an admin's, or a budgeted job's/);
    await assert.rejects(
      async () => dataset.run(cfg({ into: "dataset.jsonl" }), run(true, { trial: { case: "c", claims: [] } } as Partial<StepContext>)),
      /refused inside a trial/,
    );
  });
});
