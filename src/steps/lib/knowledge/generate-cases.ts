import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { DEFAULT_MAX_CASES_PER_CLAIM, TESTABLE_SUBJECT_KINDS, type TestableSubjectRef } from "../../../refuted-cases.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

/**
 * GENERATE TIME-CUT TEST CASES FROM REFUTED EVIDENCE (`src/refuted-cases.ts`):
 * scans open, non-sealed refuted `Evidence` via Strut's typed `ClaimsReader`
 * (`includeSealed: false`), builds replayable time-cut `Case`s via `caseFromJob`,
 * deduplicates by canonical `(workflow, input, params, cut)` hash, prioritizes
 * newest + diverse failures under a per-claim cap, and links them via `TESTS`.
 */
export default defineStep({
  type: "knowledge/generate-cases",
  effect: "write",
  description:
    "Generate deduplicated, read-only time-cut TestCase nodes automatically from open refuted Evidence and failing jobs via typed ClaimsReader (strictly excluding sealed Claims and Evidence). " +
    "Links each replayable TestCase via TESTS to its Claim, caps and prioritizes newest + diverse failures per Claim, and skips jobs lacking deterministic replay context. " +
    "Admin page, or a job with a budget.",
  input: z.object({
    claim: z.string().min(1).optional().describe("Only inspect this non-sealed Claim id."),
    subject: z
      .object({
        kind: z.enum(TESTABLE_SUBJECT_KINDS),
        name: z.string().min(1),
      })
      .optional()
      .describe("Only inspect active Claims about this Concept, workflow, or step."),
    kinds: z
      .array(z.enum(TESTABLE_SUBJECT_KINDS))
      .min(1)
      .optional()
      .describe("Subject kinds to scan when neither claim nor subject is given (default: concept, workflow, step)."),
    jobs: z.array(z.string().min(1)).optional().describe("Only include refuted Evidence sourced from these job ids."),
    since: z.union([z.string().min(1), z.number()]).optional().describe("Only inspect refuted Evidence observed at or after this ISO time or epoch ms."),
    maxCasesPerClaim: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(DEFAULT_MAX_CASES_PER_CLAIM)
      .describe("Cap on active TestCases kept per Claim (default 20)."),
    dryRun: z.boolean().default(false).describe("Preview additions, deduplications, and evictions without writing to the graph."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/generate-cases");
    const subject: TestableSubjectRef | undefined = cfg.subject
      ? cfg.subject.kind === "step"
        ? { kind: "step", type: cfg.subject.name }
        : { kind: cfg.subject.kind, name: cfg.subject.name }
      : undefined;
    const r = await requireTrials(ctx, "knowledge/generate-cases").generateCases({
      ...(cfg.claim ? { claim: cfg.claim } : {}),
      ...(subject ? { subject } : {}),
      ...(cfg.kinds?.length ? { kinds: cfg.kinds } : {}),
      ...(cfg.jobs?.length ? { jobs: cfg.jobs } : {}),
      ...(cfg.since !== undefined ? { since: cfg.since } : {}),
      maxCasesPerClaim: cfg.maxCasesPerClaim,
      dryRun: cfg.dryRun,
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r.result;
  },
});
