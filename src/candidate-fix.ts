/**
 * CANDIDATE FIX CONTRACT & 5-LEVER ISOLATION (Epistemic Graph, Milestone 3):
 *
 * A `CandidateFix` describes one proposed fix targeting a diagnosed `Cause`
 * node's controllable lever (`concept | prompt | tool | workflow | model`),
 * decoupled from both diagnosis routing (Milestone 2) and human approval /
 * rollback in the Cause Review App (Milestone 4).
 *
 * Every candidate fix is tested strictly in ISOLATION — live `main` state is
 * never mutated before human approval:
 *
 *   - `concept`  → Strut Concept branch (`src/branches.ts` + `onBranch`).
 *   - `prompt`   → Strut workflow `params` branch (grant-widening refused).
 *   - `model`    → Strut workflow `params` branch (grant-widening refused).
 *   - `tool`     → Throwaway Strut (`src/throwaway.ts`) with the candidate step
 *                  published only into the throwaway workspace & cloned registry.
 *   - `workflow` → Throwaway Strut (`src/throwaway.ts`) with the candidate
 *                  workflow YAML (or `kind: "app"` staged app directory)
 *                  published only into the throwaway workspace.
 *
 * Existing Claim/Eval processes and automated fixes are completely untouched.
 */
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { z } from "zod";
import type { KitLocation } from "./apps/kit.js";
import { branchNameProblem, type BranchesCapability, type BranchParams } from "./branches.js";
import type { SecretsCapability } from "./capabilities.js";
import { grantWidenedBy } from "./closure.js";
import type { RunResult, RunTrial, StepRegistry } from "./core.js";
import type { Strut, StrutRunOptions } from "./createStrut.js";
import type { GraphBackend } from "./graph/backend.js";
import { onBranch } from "./graph/branch.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { applyTextEdits, type TextEdit } from "./graph/text-edits.js";
import type { LlmAuth } from "./llm.js";
import { openThrowaway, type Throwaway, type ThrowawayFeature } from "./throwaway.js";
import type { WorkspaceStore } from "./workspace.js";

// ── Shared CandidateFix Contract ───────────────────────────────────────────

/** The five controllable fix levers matching `Cause.root_kind` (`src/graph/seed-types.ts`). */
export const FIX_LEVERS = ["concept", "prompt", "tool", "workflow", "model"] as const;
export type FixLever = (typeof FIX_LEVERS)[number];

/** How a candidate fix is isolated from live `main` state during trials. */
export type IsolationMode = "concept_branch" | "params_branch" | "throwaway";

/** Exact-match text replacement for source files (steps, workflows). */
export interface SourceEdit {
  old: string;
  new: string;
}

/** Diff payload for the `concept` lever: exact edits, whole docs replacement, or deletion on a Concept branch. */
export interface ConceptFixDiff {
  edits?: TextEdit[];
  docs?: string | null;
  description?: string;
  parent?: string;
}

/** Diff payload for the `prompt` lever: workflow `params` overrides (narrower grants only). */
export interface PromptFixDiff {
  params: Record<string, unknown>;
}

/** Diff payload for the `model` lever: model routing override via workflow `params`,
 *  optionally scoped to a `ClaimTemplate` (`tinker_enabled` / `tinker_model_id`). */
export interface ModelFixDiff {
  model?: string;
  param?: string;
  params?: Record<string, unknown>;
  /** Optional `ClaimTemplate.id` whose `tinker_model_id` / `tinker_enabled` is updated on human approval. */
  template_id?: string;
  /** Optional `ClaimTemplate.tinker_enabled` flag applied on human approval (defaults to `true` when `template_id` is set). */
  tinker_enabled?: boolean;
}

/** Diff payload for the `tool` lever: updated custom step TypeScript source or exact-match edits. */
export interface ToolFixDiff {
  code?: string;
  edits?: SourceEdit[];
  description?: string;
}

/** Diff payload for the `workflow` lever: updated workflow YAML/edits, or `kind: "app"` app files/dir. */
export interface WorkflowFixDiff {
  kind?: "workflow" | "app";
  yaml?: string;
  edits?: SourceEdit[];
  appDir?: string;
  files?: Record<string, string>;
}

export type CandidateFixDiff =
  | ConceptFixDiff
  | PromptFixDiff
  | ModelFixDiff
  | ToolFixDiff
  | WorkflowFixDiff;

/** Diff type indexed by lever. */
export type DiffForLever<L extends FixLever> = L extends "concept"
  ? ConceptFixDiff
  : L extends "prompt"
    ? PromptFixDiff
    : L extends "model"
      ? ModelFixDiff
      : L extends "tool"
        ? ToolFixDiff
        : L extends "workflow"
          ? WorkflowFixDiff
          : CandidateFixDiff;

/**
 * Shared contract for a Cause-driven candidate fix across routing, branch
 * trials, and human approval / rollback in the Cause Review App.
 */
export interface CandidateFix<L extends FixLever = FixLever> {
  /** Originating `Cause` node `ref_id` (or identity key). */
  cause_id: string;
  /** Controllable lever targeted by this fix. */
  lever: L;
  /** Target artifact name: Concept name, workflow name, custom step type, or app name. */
  target_ref: string;
  /** Lever-specific change payload. */
  diff: DiffForLever<L>;
  /** Plain-language summary of what this fix changes and why. */
  summary: string;
}

// ── Zod Schemas ────────────────────────────────────────────────────────────

export const fixLeverSchema = z.enum(FIX_LEVERS);

const textEditSchema = z.object({
  property: z.string().min(1).optional(),
  old: z.string().min(1),
  new: z.string(),
});

const sourceEditSchema = z.object({
  old: z.string().min(1),
  new: z.string(),
});

export const conceptFixDiffSchema = z
  .object({
    edits: z.array(textEditSchema).min(1).optional(),
    docs: z.string().nullable().optional(),
    description: z.string().optional(),
    parent: z.string().min(1).optional(),
  })
  .refine((d) => d.edits !== undefined || d.docs !== undefined || d.description !== undefined, {
    message: "concept diff must specify edits, docs, or description",
  });

export const promptFixDiffSchema = z.object({
  params: z.record(z.string(), z.unknown()).refine((p) => Object.keys(p).length > 0, {
    message: "prompt diff params must be non-empty",
  }),
});

export const modelFixDiffSchema = z
  .object({
    model: z.string().min(1).optional(),
    param: z.string().min(1).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    template_id: z.string().min(1).optional(),
    tinker_enabled: z.boolean().optional(),
  })
  .refine((d) => d.model !== undefined || (d.params !== undefined && Object.keys(d.params).length > 0), {
    message: "model diff must specify model or non-empty params",
  });

export const toolFixDiffSchema = z
  .object({
    code: z.string().min(1).optional(),
    edits: z.array(sourceEditSchema).min(1).optional(),
    description: z.string().optional(),
  })
  .refine((d) => (d.code !== undefined) !== (d.edits !== undefined), {
    message: "tool diff must specify either code or edits (not both)",
  });

export const workflowFixDiffSchema = z
  .object({
    kind: z.enum(["workflow", "app"]).optional(),
    yaml: z.string().min(1).optional(),
    edits: z.array(sourceEditSchema).min(1).optional(),
    appDir: z.string().min(1).optional(),
    files: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (d) => {
      if (d.kind === "app") return d.appDir !== undefined || (d.files !== undefined && Object.keys(d.files).length > 0);
      return (d.yaml !== undefined) !== (d.edits !== undefined);
    },
    {
      message: "workflow diff must specify either yaml or edits (for apps: appDir or files)",
    },
  );

const baseFixFields = {
  cause_id: z.string().min(1),
  target_ref: z.string().min(1),
  summary: z.string().min(1),
};

export const candidateFixSchema = z.discriminatedUnion("lever", [
  z.object({ ...baseFixFields, lever: z.literal("concept"), diff: conceptFixDiffSchema }),
  z.object({ ...baseFixFields, lever: z.literal("prompt"), diff: promptFixDiffSchema }),
  z.object({ ...baseFixFields, lever: z.literal("model"), diff: modelFixDiffSchema }),
  z.object({ ...baseFixFields, lever: z.literal("tool"), diff: toolFixDiffSchema }),
  z.object({ ...baseFixFields, lever: z.literal("workflow"), diff: workflowFixDiffSchema }),
]);

/** Validate and parse an unknown payload into a typed `CandidateFix`. */
export function parseCandidateFix(input: unknown): CandidateFix {
  const parsed = candidateFixSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "fix"}: ${i.message}`).join("; ");
    throw new CandidateFixError(`invalid CandidateFix: ${issues}`);
  }
  return parsed.data as CandidateFix;
}

/** Error raised when a `CandidateFix` is malformed or cannot be isolated safely. */
export class CandidateFixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CandidateFixError";
  }
}

// ── Source Edit Helper ─────────────────────────────────────────────────────

/**
 * Apply exact-match `edits` in order to a source string (custom step TypeScript
 * or workflow YAML). Throws if any `old` snippet is empty or does not match
 * exactly once.
 */
export function applySourceEdits(source: string, edits: readonly SourceEdit[]): string {
  let out = source;
  edits.forEach((e, i) => {
    const at = `edits[${i}]`;
    if (!e.old) throw new CandidateFixError(`${at}: \`old\` is empty`);
    const first = out.indexOf(e.old);
    if (first < 0) throw new CandidateFixError(`${at}: \`old\` was not found in source`);
    if (out.indexOf(e.old, first + 1) >= 0) {
      throw new CandidateFixError(`${at}: \`old\` occurs more than once in source; quote more context`);
    }
    out = out.slice(0, first) + e.new + out.slice(first + e.old.length);
  });
  return out;
}

// ── Uniform Testable Handle ────────────────────────────────────────────────

export interface CandidateRunOptions {
  actor?: string;
  principal?: string;
  params?: Record<string, unknown>;
  paramOverrides?: BranchParams;
  trial?: RunTrial;
  job?: string;
  budgetJob?: string;
}

/**
 * Uniform handle returned by `isolateCandidateFix` for all five levers.
 * Downstream trial runners execute against `run` / `step` (or inspect
 * `throwaway`) and tear down cleanly with `cleanup()`.
 */
export interface CandidateFixHandle<L extends FixLever = FixLever> {
  /** Identifier of the isolated Strut branch or throwaway sandbox. */
  branch_id: string;
  /** The controllable lever isolated by this handle. */
  lever: L;
  /** Baseline artifact reference on live `main` (never mutated). */
  base_ref: string;
  /** Isolated candidate artifact reference. */
  candidate_ref: string;
  /** Isolation mechanism backing this handle. */
  isolation: IsolationMode;
  /** The validated `CandidateFix` this handle isolates. */
  fix: CandidateFix<L>;
  /** Execute a workflow against the isolated candidate without mutating live `main`. */
  run(workflow: string, input?: Record<string, unknown>, opts?: CandidateRunOptions): Promise<RunResult>;
  /** Execute a single step against the isolated candidate (present for `throwaway` handles). */
  step?(type: string, config?: Record<string, unknown>, input?: Record<string, unknown>): Promise<unknown>;
  /** Underlying throwaway Strut instance when `isolation === "throwaway"`. */
  throwaway?: Throwaway;
  /** Drop the branch or destroy the throwaway Strut and temporary files. Idempotent. */
  cleanup(): Promise<void>;
}

// ── Isolation Dependencies & Options ───────────────────────────────────────

export interface IsolateCandidateFixDeps {
  /** Live Strut instance (provides workspace, registry, run, and branches/graph services). */
  strut: Pick<Strut, "workspace" | "getRegistry" | "run" | "services">;
  /** Graph backend override (defaults to `strut.services.graph` when available). */
  graph?: GraphBackend;
  /** Branches capability override (defaults to `strut.services.branches` when available). */
  branches?: BranchesCapability;
  /** Actor identity recorded on branch creation / throwaway admin calls. */
  actor?: string;
  /** Kit location for building apps inside a throwaway Strut. */
  kit?: KitLocation;
  /** Web UI dist directory for throwaway Strut. */
  webDist?: string;
  /** Model credentials forwarded to throwaway Strut (model keys only). */
  models?: { secrets?: SecretsCapability; llmAuth?: LlmAuth };
}

export interface IsolateCandidateFixOptions {
  /** Explicit branch/sandbox id (must match `BRANCH_NAME`). Auto-generated if omitted. */
  branchId?: string;
  /** Additional live workflow names to snapshot read-only into a throwaway Strut. */
  contextWorkflows?: readonly string[];
  /** Seeded features to turn on inside a throwaway Strut (default: none). */
  throwawayFeatures?: readonly ThrowawayFeature[];
  /** Give the throwaway Strut a LadybugDB graph of its own (for app/package trials that need one). */
  throwawayGraph?: boolean;
}

const CONCEPT = "Concept";
const PARENT_OF = "PARENT_OF";

function resolveBranchId(explicit?: string): string {
  const id = explicit ?? `fix-${randomBytes(5).toString("hex")}`;
  const problem = branchNameProblem(id);
  if (problem) throw new CandidateFixError(`invalid branchId "${id}": ${problem}`);
  return id;
}

function resolveBranches(deps: IsolateCandidateFixDeps): BranchesCapability {
  const cap = deps.branches ?? (deps.strut.services as { branches?: BranchesCapability } | undefined)?.branches;
  if (!cap) throw new CandidateFixError("branches capability is required to isolate concept, prompt, or model fixes");
  return cap;
}

function resolveGraph(deps: IsolateCandidateFixDeps): GraphBackend {
  const g = deps.graph ?? (deps.strut.services as { graph?: GraphBackend } | undefined)?.graph;
  if (!g) throw new CandidateFixError("graph backend is required to isolate concept fixes");
  return g;
}

async function snapshotWorkflows(
  workspace: WorkspaceStore,
  names: Iterable<string>,
  skip?: string,
): Promise<Array<{ name: string; yaml: string }>> {
  const out: Array<{ name: string; yaml: string }> = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name || name === skip || seen.has(name)) continue;
    seen.add(name);
    const meta = await workspace.getWorkflowMetadata(name);
    if (!meta) throw new CandidateFixError(`context workflow "${name}" not found in workspace`);
    const yaml = await workspace.getWorkflowSource(name, meta.active);
    out.push({ name, yaml });
  }
  return out;
}

function safeRelativePath(root: string, rel: string): string {
  const norm = normalize(rel).replace(/^[/\\]+/, "");
  const abs = resolve(root, norm);
  if (!abs.startsWith(resolve(root) + "/") && abs !== resolve(root)) {
    throw new CandidateFixError(`unsafe app file path "${rel}"`);
  }
  return abs;
}

// ── Main Entry Point ───────────────────────────────────────────────────────

/**
 * Isolate a `CandidateFix` on the appropriate Strut mechanism without mutating
 * live `main` state, returning a uniform `CandidateFixHandle` ready for trials
 * and deterministic cleanup.
 */
export async function isolateCandidateFix<L extends FixLever>(
  rawFix: CandidateFix<L>,
  deps: IsolateCandidateFixDeps,
  opts: IsolateCandidateFixOptions = {},
): Promise<CandidateFixHandle<L>> {
  const fix = parseCandidateFix(rawFix) as CandidateFix<L>;
  const branch_id = resolveBranchId(opts.branchId);
  const actor = deps.actor ?? "candidate-fix";

  switch (fix.lever) {
    case "concept":
      return (await isolateConceptFix(fix as CandidateFix<"concept">, branch_id, actor, deps)) as CandidateFixHandle<L>;
    case "prompt":
      return (await isolateParamsFix(fix as CandidateFix<"prompt">, (fix.diff as PromptFixDiff).params, branch_id, actor, deps)) as CandidateFixHandle<L>;
    case "model": {
      const diff = fix.diff as ModelFixDiff;
      const merged: Record<string, unknown> = {
        ...(diff.params ?? {}),
        ...(diff.model !== undefined ? { [diff.param ?? "model"]: diff.model } : {}),
      };
      return (await isolateParamsFix(fix as CandidateFix<"model">, merged, branch_id, actor, deps)) as CandidateFixHandle<L>;
    }
    case "tool":
      return (await isolateToolFix(fix as CandidateFix<"tool">, branch_id, actor, deps, opts)) as CandidateFixHandle<L>;
    case "workflow":
      return (await isolateWorkflowOrAppFix(fix as CandidateFix<"workflow">, branch_id, actor, deps, opts)) as CandidateFixHandle<L>;
  }
}

// ── Lever 1: Concept Branch ────────────────────────────────────────────────

async function isolateConceptFix(
  fix: CandidateFix<"concept">,
  branch_id: string,
  actor: string,
  deps: IsolateCandidateFixDeps,
): Promise<CandidateFixHandle<"concept">> {
  const branches = resolveBranches(deps);
  const graph = resolveGraph(deps);
  const branch = await branches.create({ name: branch_id, from: "main", by: actor });

  try {
    const bGraph = onBranch(graph, branch.namespace);
    const conceptSchema = await bGraph.schemas.schema(CONCEPT);
    if (!conceptSchema) throw new CandidateFixError("graph has no Concept schema");
    const keyFor = (name: string) => composeNodeKey(conceptSchema, { name });
    const existing = await bGraph.reader.getNodeByKey(CONCEPT, keyFor(fix.target_ref), branch.namespace);
    const { edits, docs, description, parent } = fix.diff;

    if (docs === null) {
      if (!existing) throw new CandidateFixError(`concept "${fix.target_ref}" not found on branch "${branch_id}" to delete`);
      await bGraph.nodes.softDelete(existing.ref_id);
    } else if (edits?.length) {
      if (!existing) throw new CandidateFixError(`concept "${fix.target_ref}" not found on branch "${branch_id}" to edit`);
      const updated = applyTextEdits(existing.properties, edits);
      await bGraph.nodes.update(existing.ref_id, {
        set: {
          ...updated,
          ...(description !== undefined ? { description } : {}),
        },
      });
    } else if (existing) {
      await bGraph.nodes.update(existing.ref_id, {
        set: {
          ...(docs !== undefined ? { docs } : {}),
          ...(description !== undefined ? { description } : {}),
        },
      });
    } else {
      const created = await bGraph.nodes.write(
        {
          type: CONCEPT,
          data: {
            name: fix.target_ref,
            ...(description !== undefined ? { description } : {}),
            ...(docs !== undefined ? { docs } : {}),
          },
        },
        "upsert",
        { namespace: branch.namespace },
      );
      if (parent) {
        const parentNode = await bGraph.reader.getNodeByKey(CONCEPT, keyFor(parent), branch.namespace);
        if (!parentNode) throw new CandidateFixError(`parent concept "${parent}" not found on branch "${branch_id}"`);
        await bGraph.edges.write({ edge: PARENT_OF, source_ref_id: parentNode.ref_id, target_ref_id: created.ref_id });
      }
    }
  } catch (err) {
    await branches.drop(branch_id).catch(() => undefined);
    throw err;
  }

  let cleaned = false;
  return {
    branch_id,
    lever: "concept",
    base_ref: `main:concept/${fix.target_ref}`,
    candidate_ref: `branch:${branch_id}/concept/${fix.target_ref}`,
    isolation: "concept_branch",
    fix,
    run: (workflow, input = {}, ro = {}) =>
      deps.strut.run(workflow, input, {
        ...(ro as StrutRunOptions<unknown>),
        branch: branch_id,
        actor: ro.actor ?? actor,
        principal: ro.principal ?? ro.actor ?? actor,
      }),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await branches.drop(branch_id);
    },
  };
}

// ── Levers 2 & 3: Prompt & Model Params Branches ───────────────────────────

async function isolateParamsFix<L extends "prompt" | "model">(
  fix: CandidateFix<L>,
  knobs: Record<string, unknown>,
  branch_id: string,
  actor: string,
  deps: IsolateCandidateFixDeps,
): Promise<CandidateFixHandle<L>> {
  const branches = resolveBranches(deps);
  const { workspace } = deps.strut;
  const meta = await workspace.getWorkflowMetadata(fix.target_ref);
  if (!meta) throw new CandidateFixError(`workflow "${fix.target_ref}" not found in workspace`);
  const flow = await workspace.getWorkflow(fix.target_ref);
  const effectiveKnobs: Record<string, unknown> = { ...knobs };
  if (fix.lever === "model") {
    const modelDiff = fix.diff as ModelFixDiff;
    const modelKey = modelDiff.param ?? "model";
    const modelVal = effectiveKnobs[modelKey];
    if (
      typeof modelVal === "string" &&
      modelVal.startsWith("tinker/") &&
      flow.params &&
      "reasoning" in flow.params &&
      effectiveKnobs["reasoning"] === undefined
    ) {
      effectiveKnobs["reasoning"] = "high";
    }
  }
  const widened = grantWidenedBy(flow, effectiveKnobs, deps.strut.getRegistry());
  if (widened) {
    throw new CandidateFixError(
      `candidate ${fix.lever} fix may not widen what workflow "${fix.target_ref}" allows: ${widened}`,
    );
  }

  await branches.create({
    name: branch_id,
    from: "main",
    by: actor,
    params: { [fix.target_ref]: effectiveKnobs },
  });

  let cleaned = false;
  return {
    branch_id,
    lever: fix.lever,
    base_ref: `${fix.target_ref}@${meta.active}`,
    candidate_ref: `branch:${branch_id}/params/${fix.target_ref}`,
    isolation: "params_branch",
    fix,
    run: (workflow, input = {}, ro = {}) =>
      deps.strut.run(workflow, input, {
        ...(ro as StrutRunOptions<unknown>),
        branch: branch_id,
        actor: ro.actor ?? actor,
        principal: ro.principal ?? ro.actor ?? actor,
      }),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await branches.drop(branch_id);
    },
  };
}

// ── Lever 4: Tool (Custom Step) in Throwaway Strut ─────────────────────────

async function isolateToolFix(
  fix: CandidateFix<"tool">,
  branch_id: string,
  actor: string,
  deps: IsolateCandidateFixDeps,
  opts: IsolateCandidateFixOptions,
): Promise<CandidateFixHandle<"tool">> {
  const { workspace } = deps.strut;
  const meta = await workspace.getStepMetadata(fix.target_ref);
  let candidateCode: string;

  if (fix.diff.edits?.length) {
    if (!meta) throw new CandidateFixError(`custom step "${fix.target_ref}" not found in workspace to edit`);
    const current = await workspace.getStepVersionSource(fix.target_ref, meta.active);
    candidateCode = applySourceEdits(current, fix.diff.edits);
  } else {
    candidateCode = fix.diff.code!;
  }

  const workflows = await snapshotWorkflows(workspace, opts.contextWorkflows ?? []);
  const throwaway = await openThrowaway(
    {
      registry: deps.strut.getRegistry(),
      admin: actor,
      label: `candidate-${branch_id}`,
      ...(opts.throwawayGraph ? { graph: true } : {}),
      ...(opts.throwawayFeatures?.length ? { on: opts.throwawayFeatures } : {}),
      ...(deps.kit ? { kit: deps.kit } : {}),
      ...(deps.webDist ? { webDist: deps.webDist } : {}),
      ...(deps.models ? { models: deps.models } : {}),
    },
    {
      steps: [
        {
          name: fix.target_ref,
          code: candidateCode,
          ...(fix.diff.description !== undefined ? { description: fix.diff.description } : {}),
        },
      ],
      workflows,
    },
  );

  let cleaned = false;
  return {
    branch_id,
    lever: "tool",
    base_ref: `${fix.target_ref}@${meta?.active ?? "new"}`,
    candidate_ref: `throwaway:${branch_id}/step/${fix.target_ref}`,
    isolation: "throwaway",
    fix,
    throwaway,
    run: (workflow, input = {}, ro = {}) =>
      throwaway.strut.run(workflow, input, {
        ...(ro as StrutRunOptions<unknown>),
        actor: ro.actor ?? actor,
        principal: ro.principal ?? ro.actor ?? actor,
      }),
    step: (type, config = {}, input = {}) => throwaway.step(type, config, input),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await throwaway.close();
    },
  };
}

// ── Lever 5: Workflow / App in Throwaway Strut ─────────────────────────────

async function isolateWorkflowOrAppFix(
  fix: CandidateFix<"workflow">,
  branch_id: string,
  actor: string,
  deps: IsolateCandidateFixDeps,
  opts: IsolateCandidateFixOptions,
): Promise<CandidateFixHandle<"workflow">> {
  const { workspace } = deps.strut;

  if (fix.diff.kind === "app") {
    return isolateAppFix(fix, branch_id, actor, deps, opts);
  }

  const meta = await workspace.getWorkflowMetadata(fix.target_ref);
  let candidateYaml: string;
  if (fix.diff.edits?.length) {
    if (!meta) throw new CandidateFixError(`workflow "${fix.target_ref}" not found in workspace to edit`);
    const current = await workspace.getWorkflowSource(fix.target_ref, meta.active);
    candidateYaml = applySourceEdits(current, fix.diff.edits);
  } else {
    candidateYaml = fix.diff.yaml!;
  }

  const contextWorkflows = await snapshotWorkflows(workspace, opts.contextWorkflows ?? [], fix.target_ref);
  const workflows = [...contextWorkflows, { name: fix.target_ref, yaml: candidateYaml }];

  const throwaway = await openThrowaway(
    {
      registry: deps.strut.getRegistry(),
      admin: actor,
      label: `candidate-${branch_id}`,
      ...(opts.throwawayGraph ? { graph: true } : {}),
      ...(opts.throwawayFeatures?.length ? { on: opts.throwawayFeatures } : {}),
      ...(deps.kit ? { kit: deps.kit } : {}),
      ...(deps.webDist ? { webDist: deps.webDist } : {}),
      ...(deps.models ? { models: deps.models } : {}),
    },
    { workflows },
  );

  let cleaned = false;
  return {
    branch_id,
    lever: "workflow",
    base_ref: `${fix.target_ref}@${meta?.active ?? "new"}`,
    candidate_ref: `throwaway:${branch_id}/workflow/${fix.target_ref}`,
    isolation: "throwaway",
    fix,
    throwaway,
    run: (workflow, input = {}, ro = {}) =>
      throwaway.strut.run(workflow, input, {
        ...(ro as StrutRunOptions<unknown>),
        actor: ro.actor ?? actor,
        principal: ro.principal ?? ro.actor ?? actor,
      }),
    step: (type, config = {}, input = {}) => throwaway.step(type, config, input),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await throwaway.close();
    },
  };
}

async function isolateAppFix(
  fix: CandidateFix<"workflow">,
  branch_id: string,
  actor: string,
  deps: IsolateCandidateFixDeps,
  opts: IsolateCandidateFixOptions,
): Promise<CandidateFixHandle<"workflow">> {
  const { workspace } = deps.strut;
  const appRecord = await workspace.getApp(fix.target_ref);
  const stagingRoot = await mkdtemp(join(tmpdir(), `strut-candidate-app-${branch_id}-`));
  const appDir = join(stagingRoot, "app");

  try {
    if (fix.diff.appDir) {
      await cp(fix.diff.appDir, appDir, {
        recursive: true,
        filter: (f) => !/(^|\/)(node_modules|dist|\.state|\.usage|data\.db.*)$/.test(f),
      });
    } else if (appRecord) {
      const mat = await workspace.materializeAppVersion(fix.target_ref, appRecord.active);
      await cp(mat.path, appDir, {
        recursive: true,
        filter: (f) => !/(^|\/)(node_modules|dist|\.state|\.usage|data\.db.*)$/.test(f),
      });
    } else {
      await mkdir(appDir, { recursive: true });
    }

    for (const [relPath, content] of Object.entries(fix.diff.files ?? {})) {
      const dest = safeRelativePath(appDir, relPath);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content, "utf-8");
    }

    const grantedWorkflows = appRecord?.manifest.grants?.workflows ?? [];
    const workflows = await snapshotWorkflows(workspace, [...grantedWorkflows, ...(opts.contextWorkflows ?? [])]);

    const throwaway = await openThrowaway(
      {
        registry: deps.strut.getRegistry(),
        admin: actor,
        label: `candidate-${branch_id}`,
        ...(opts.throwawayGraph ? { graph: true } : {}),
        ...(opts.throwawayFeatures?.length ? { on: opts.throwawayFeatures } : {}),
        ...(deps.kit ? { kit: deps.kit } : {}),
        ...(deps.webDist ? { webDist: deps.webDist } : {}),
        ...(deps.models ? { models: deps.models } : {}),
      },
      {
        workflows,
        apps: [{ name: fix.target_ref, from: appDir }],
      },
    );

    let cleaned = false;
    return {
      branch_id,
      lever: "workflow",
      base_ref: `app:${fix.target_ref}@${appRecord?.active ?? "new"}`,
      candidate_ref: `throwaway:${branch_id}/app/${fix.target_ref}`,
      isolation: "throwaway",
      fix,
      throwaway,
      run: (workflow, input = {}, ro = {}) =>
        throwaway.strut.run(workflow, input, {
          ...(ro as StrutRunOptions<unknown>),
          actor: ro.actor ?? actor,
          principal: ro.principal ?? ro.actor ?? actor,
        }),
      step: (type, config = {}, input = {}) => throwaway.step(type, config, input),
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        try {
          await throwaway.close();
        } finally {
          await rm(stagingRoot, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
