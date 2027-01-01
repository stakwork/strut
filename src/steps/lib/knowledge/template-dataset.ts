import { z } from "zod";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import {
  assessTemplateTinkerReadiness,
  exportTemplateDataset,
} from "../../../claim-template-tinker.js";
import { ClaimsReader } from "../../../graph/claims.js";
import { pathInside } from "../../../links.js";
import type { RunStore } from "../../../store.js";
import { graphCtx } from "../graph/_shared.js";
import { requireAdminOrBudget, requireTree } from "./_shared.js";

/**
 * Export a ClaimTemplate-scoped training/eval JSONL dataset from verified,
 * strictly non-sealed TestCases and deterministic checks (`src/claim-template-tinker.ts`
 * over `src/datasets.ts`), ready for narrow Tinker fine-tuning (`stadeum/tinker`).
 *
 * With `into`, writes the JSONL file (or one `split`) into this run's folder
 * so a downstream trainer step (such as `stadeum/tinker/train`) can read it.
 */
export default defineStep({
  type: "knowledge/template-dataset",
  effect: "write",
  description:
    "Assess a ClaimTemplate's narrow Tinker readiness or export a non-sealed, secret-scrubbed training/eval JSONL dataset from its verified TestCases and deterministic checks (with deterministic rewards). " +
    "With `into`, writes the dataset (or one `split`) into this run's folder for a downstream trainer such as stadeum/tinker. Admin page, or a job with a budget.",
  input: z.object({
    template_id: z.string().min(1).describe("ClaimTemplate.id to export or assess."),
    assess_only: z
      .boolean()
      .default(false)
      .describe("Only assess readiness (non-sealed claims, TestCases, deterministic checks, model Causes) without exporting."),
    holdOut: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Whole samples to hold out, marked split: test."),
    require_deterministic: z
      .boolean()
      .default(true)
      .describe("Require passing deterministic checks on every exported sample (default true)."),
    into: z
      .string()
      .optional()
      .describe("Relative path inside this run's folder to write the JSONL file (e.g. template-dataset.jsonl)."),
    split: z
      .enum(["train", "test"])
      .optional()
      .describe("With into: only write lines of this split."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    await requireAdminOrBudget(ctx, "knowledge/template-dataset");
    requireTree(ctx, "knowledge/template-dataset");
    if (cfg.split && cfg.into === undefined) {
      throw new Error("knowledge/template-dataset: split goes with into, the path in the run's folder to write it to");
    }
    if (cfg.into !== undefined && (!cfg.into || isAbsolute(cfg.into) || cfg.into.split(/[\\/]/).includes(".."))) {
      throw new Error(`knowledge/template-dataset: into is a path relative inside the run's folder: ${cfg.into}`);
    }

    const b = await graphCtx(ctx);
    const reader = new ClaimsReader(b);

    if (cfg.assess_only) {
      const readiness = await assessTemplateTinkerReadiness(reader, cfg.template_id, {
        causeBackend: b,
      });
      if (!readiness) {
        throw new Error(`knowledge/template-dataset: ClaimTemplate "${cfg.template_id}" not found or retired`);
      }
      return {
        template_id: readiness.template.id,
        name: readiness.template.name,
        claim_type: readiness.template.claim_type,
        tinker_enabled: readiness.template.tinker_enabled ?? false,
        ...(readiness.template.tinker_model_id ? { tinker_model_id: readiness.template.tinker_model_id } : {}),
        eligible: readiness.eligible,
        reasons: readiness.reasons,
        counts: {
          claims: readiness.claims.length,
          testCases: readiness.testCases.length,
          deterministicChecks: readiness.deterministicChecks,
          totalChecks: readiness.totalChecks,
          modelCauses: readiness.modelCauses.length,
        },
        workflows: readiness.workflows,
      };
    }

    const bag = (ctx?.services ?? {}) as Record<string, unknown>;
    const store = bag["store"] as Pick<RunStore, "modelCalls"> | undefined;
    if (!store) {
      throw new Error("knowledge/template-dataset: requires run store (ctx.services.store)");
    }

    let outPath: string | undefined;
    let madeDir: string | undefined;
    if (cfg.into !== undefined) {
      const artifacts = bag["artifacts"] as { dir(runId: string): Promise<string> } | undefined;
      if (!artifacts || !ctx?.runId) {
        throw new Error("knowledge/template-dataset: into needs the run's folder (ctx.services.artifacts)");
      }
      const base = await artifacts.dir(ctx.runId);
      await mkdir(base, { recursive: true });
      outPath = pathInside(base, cfg.into);
      madeDir = await mkdir(dirname(outPath), { recursive: true });
    }

    const res = await exportTemplateDataset(
      {
        reader,
        store,
        causeBackend: b,
      },
      {
        templateId: cfg.template_id,
        holdOut: cfg.holdOut,
        requireDeterministic: cfg.require_deterministic,
        ...(outPath ? { outPath } : {}),
        ...(cfg.split ? { split: cfg.split } : {}),
        ...(ctx?.actor ? { by: ctx.actor } : {}),
      },
    );

    if (outPath) {
      await handToSandbox(...[madeDir, outPath].filter((p): p is string => !!p));
    }

    return {
      ...res.summary,
      eligible: res.readiness.eligible,
      reasons: res.readiness.reasons,
      workflows: res.readiness.workflows,
      modelCauses: res.readiness.modelCauses.length,
      ...(res.file ? { file: { ...res.file, path: cfg.into! } } : {}),
    };
  },
});
