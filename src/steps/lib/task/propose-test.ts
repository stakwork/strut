import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { listedFileSchema, loadListedFiles } from "../../../ai/attachments.js";
import { TEST_FILE_MAX_BYTES } from "../../../tasks/test-files.js";

/**
 * `task/propose-test`: A workflow step that proposes a `status: "draft"` test
 * for a task type (awaiting staff approval before it can be served).
 *
 * Copies any listed `files` from the run's artifacts into `testFiles`, checks
 * `expected` against the type's answer schema, and keeps `expected` out of run
 * logs (`redact: ["expected"]` on the step input, and `expected` omitted from
 * the returned `{ test }`).
 */
export default defineStep({
  type: "task/propose-test",
  effect: "write",
  // The expected answer never reaches a run's events (§7.9).
  redact: ["expected"],
  description:
    "Propose a draft test for a task type (status: \"draft\", awaiting staff approval before it can be served): validates `expected` against the type's answer schema, copies any listed `files` from the run's artifacts into test files, and returns `{ test }` with `expected` redacted from run logs.\n\n" +
    `- id: draft
  type: task/propose-test
  config:
    type: pet-match
    kind: check
    show: { prompt: "Are these the same pet?" }
    expected: { same: true }
    explain: "Both photos show the same dog."
    files: ["pet-a.jpg", "pet-b.jpg"]`,
  input: z.object({
    type: z.string().min(1).describe("The task type's name."),
    show: z.any().optional().describe("What the test shows to a worker."),
    expected: z.any().describe("The expected answer, checked against the type's answer schema (redacted from run logs)."),
    explain: z
      .union([z.string(), z.record(z.string(), z.string())])
      .nullable()
      .optional()
      .describe("Short explanation shown after practice or on a missed check."),
    files: z
      .array(listedFileSchema)
      .optional()
      .describe(`Files of this run to copy into the test: paths under the run's artifacts, or entries { path, name?, mediaType? }; each at most ${TEST_FILE_MAX_BYTES} bytes.`),
    kind: z.enum(["check", "practice"]).optional().describe('Suggested kind ("check" or "practice"); staff chooses final kind on approval.'),
    grade: z.any().optional().describe('Optional grade rule override: "equal" or { step, config? }.'),
  }),
  output: z.object({ test: z.any() }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (cfg.expected === undefined) throw new Error("task/propose-test: expected is required");
    const tasks = ctx?.services?.tasks;
    if (!tasks?.proposeTest) throw new Error("task/propose-test: this server's task store does not accept proposed tests (ctx.services.tasks.proposeTest)");
    let files: Array<{ path: string; bytes: Uint8Array }> | undefined;
    if (cfg.files?.length) {
      const artifacts = ctx!.services.artifacts;
      if (!artifacts) throw new Error("task/propose-test: this server keeps no run artifacts, so a proposed test has no files");
      files = (await loadListedFiles(artifacts, ctx!.runId, cfg.files)).map((f) => ({ path: f.path, bytes: new Uint8Array(f.bytes) }));
    }
    return tasks.proposeTest(
      {
        type: cfg.type,
        expected: cfg.expected,
        ...(cfg.show !== undefined ? { show: cfg.show } : {}),
        ...(cfg.explain !== undefined ? { explain: cfg.explain } : {}),
        ...(files ? { files } : {}),
        ...(cfg.kind !== undefined ? { kind: cfg.kind } : {}),
        ...(cfg.grade !== undefined ? { grade: cfg.grade } : {}),
      },
      { ...(ctx!.control ? { control: ctx!.control } : {}) },
    );
  },
});
