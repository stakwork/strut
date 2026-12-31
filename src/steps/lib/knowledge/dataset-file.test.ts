/**
 * knowledge/dataset-file: a trial's built dataset, copied into the run's
 * folder for a program the run starts next (a package's trainer). Who may
 * is who may build one (an admin's page, a budgeted job, an accepted
 * proposal; never a trial's run). How a dataset is built is in
 * src/graph/trial-runs.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "../../../core.js";
import datasetFile from "./dataset-file.js";

describe("knowledge/dataset-file: a trial's dataset in the run's folder", () => {
  let dir = "";
  let built = "";
  const lines = [
    { sample: "r1", case: "c1", split: "train", messages: [] },
    { sample: "r2", case: "c1", split: "test", messages: [] },
    { sample: "r3", case: "c2", split: "train", messages: [] },
  ].map((l) => JSON.stringify(l));
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-dataset-file-"));
    built = join(dir, "datasets", "t1.jsonl");
    await mkdir(join(dir, "datasets"), { recursive: true });
    await writeFile(built, lines.join("\n") + "\n\n");
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const marked: string[] = [];
  const services = {
    trials: {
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
      workflow: "stadeum/tinker/train",
      path: "dataset",
      scope: {},
      input: undefined,
      emit: async () => {},
      job: budgeted ? "train-job" : "plain-job",
      budgetJob: budgeted ? "train-job" : "plain-job",
      services,
      ...extra,
    }) as unknown as StepContext;

  it("copies the dataset into the run's folder and says what it holds", async () => {
    const out = await datasetFile.run(datasetFile.input.parse({ trial: "t1" }), run(true));
    assert.deepEqual(out, { path: "dataset.jsonl", lines: 3, train: 2, test: 1, bytes: lines.join("\n").length + 1 });
    assert.equal(await readFile(join(dir, "runs", "run1", "dataset.jsonl"), "utf8"), lines.join("\n") + "\n");
    assert.deepEqual(marked, ["train-job"], "a budgeted job that reads it is an eval job, as one that builds it");
  });

  it("writes where it is told inside the run's folder, never outside it", async () => {
    const out = await datasetFile.run(datasetFile.input.parse({ trial: "t1", path: "data/all.jsonl" }), run(true));
    assert.equal(out.path, "data/all.jsonl");
    assert.ok((await readFile(join(dir, "runs", "run1", "data", "all.jsonl"), "utf8")).startsWith(lines[0]!));
    for (const path of ["../out.jsonl", "/tmp/out.jsonl", "a/../../out.jsonl"]) {
      await assert.rejects(async () => datasetFile.run(datasetFile.input.parse({ trial: "t1", path }), run(true)), /relative, inside the run's folder/);
    }
  });

  it("says when the trial has no dataset built", async () => {
    await assert.rejects(async () => datasetFile.run(datasetFile.input.parse({ trial: "t2" }), run(true)), /no dataset built from the trial "t2": knowledge\/dataset builds one/);
  });

  it("is a budgeted job's or an admin's, never a plain run's or a trial's", async () => {
    await assert.rejects(async () => datasetFile.run(datasetFile.input.parse({ trial: "t1" }), run(false)), /an admin's, or a budgeted job's/);
    await assert.rejects(
      async () => datasetFile.run(datasetFile.input.parse({ trial: "t1" }), run(true, { trial: { case: "c", claims: [] } } as Partial<StepContext>)),
      /refused inside a trial/,
    );
  });
});
