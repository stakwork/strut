/**
 * Who may keep a past job as a test (knowledge/keep-job): it runs nothing,
 * so the job's own person may, on strut's own page; anyone else needs an
 * admin's page (or a budgeted job, or an accepted proposal); a new rule is
 * an admin's alone. What keeping does is in src/graph/trials.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "../../../core.js";
import { jobRoot } from "../../../jobs.js";
import keepJob from "./keep-job.js";

describe("knowledge/keep-job: who may keep a job as a test", () => {
  let dataDir = "";
  const kept: unknown[] = [];
  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "strut-keep-job-"));
    await mkdir(join(dataDir, "jobs"), { recursive: true });
    await writeFile(`${jobRoot(dataDir, "ann-plan")}.json`, JSON.stringify({ name: "ann-plan", createdBy: "ann", repos: {} }));
  });
  after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const services = {
    dataDir,
    trials: {
      keepJob: async (input: unknown) => {
        kept.push(input);
        return { ok: true as const, case: "c1", pages: [{ concept: "Plan", checks: 2 }] };
      },
    },
  };
  /** A call from Jamie's page, as `viewer`; `admin` when they are one here. */
  const page = (viewer: string, admin = false): StepContext =>
    ({
      runId: "r",
      workflow: "__run_step__",
      path: "__run_step__",
      scope: {},
      input: undefined,
      emit: async () => {},
      actor: viewer,
      app: { name: "strut/jamie", version: "v1", firstParty: true, ...(admin ? { admin: true } : {}) },
      services: { ...services, dataDir },
    }) as unknown as StepContext;
  const input = (extra: Record<string, unknown> = {}) => keepJob.input.parse({ job: "ann-plan", concepts: ["Plan", "Job"], ...extra });

  it("is the job's own person's, on strut's own page", async () => {
    assert.deepEqual(await keepJob.run(input(), page("ann")), { ok: true, case: "c1", pages: [{ concept: "Plan", checks: 2 }] });
    assert.deepEqual(kept.at(-1), { job: "ann-plan", concepts: ["Plan", "Job"] });
  });

  it("is refused to another person, unless an admin", async () => {
    await assert.rejects(async () => keepJob.run(input(), page("bob")), /the job's own person's/);
    assert.ok(await keepJob.run(input(), page("bob", true)));
  });

  it("adds a rule only for an admin: a rule judges every later run of the page", async () => {
    const rule = { rule: { concept: "Plan", text: "A plan asks at most two questions." } };
    await assert.rejects(async () => keepJob.run(input(rule), page("ann")), /only an admin adds one here/);
    await keepJob.run(input(rule), page("ann", true));
    assert.deepEqual(kept.at(-1), { job: "ann-plan", concepts: ["Plan", "Job"], rule: rule.rule });
  });

  it("is refused inside a trial", async () => {
    await assert.rejects(async () => keepJob.run(input(), { ...page("ann"), trial: { case: "c", claims: [] } } as StepContext), /refused inside a trial/);
  });
});
