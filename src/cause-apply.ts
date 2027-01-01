/**
 * STRUTPROPOSAL-GATED CAUSE APPLY & ONE-CLICK ROLLBACK (Epistemic Graph, Milestone 4):
 *
 * Provides the single approval and rollback boundary exclusively for fixes driven
 * by the new Epistemic Graph `Cause` nodes across all five controllable levers:
 *   - `concept`  → local Concept snapshot apply/restore (or git PR/package handoff
 *                  when the Concept is seeded from git)
 *   - `prompt`   → workflow `params` default update (grant-widening refused) +
 *                  rollback via `setActiveVersion`
 *   - `model`    → workflow `params` model routing update (grant-widening refused) +
 *                  rollback via `setActiveVersion`
 *   - `tool`     → custom step publish + rollback via `setActiveVersion` (or delete)
 *   - `workflow` → workflow YAML publish + rollback via `setActiveVersion`, or
 *                  `kind: "app"` app publish/promote + rollback to prior live release
 *                  / active version
 *
 * CRITICAL RULE:
 *   This gate applies STRICTLY to fixes driven by `Cause` nodes (`cause/apply-fix`
 *   proposals carrying `cause_id` + `CandidateFix`). Existing automated fixes tied
 *   to the Claim/Evidence process (such as `dream`, `knowledge/edit-page`, or
 *   existing automated workflows) are never intercepted or altered.
 */
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { z } from "zod";
import type { AppsCapability } from "./apps/apps.js";
import type { AuthoringCapability } from "./authoring.js";
import {
  applySourceEdits,
  candidateFixSchema,
  parseCandidateFix,
  type CandidateFix,
  type ConceptFixDiff,
  type FixLever,
  type ModelFixDiff,
  type PromptFixDiff,
  type ToolFixDiff,
  type WorkflowFixDiff,
} from "./candidate-fix.js";
import { grantWidenedBy } from "./closure.js";
import type { ConceptSources } from "./concept-sources.js";
import type { CardField, StepContext, StepRegistry } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { CLAIM_TEMPLATE_TYPE } from "./claim-templates.js";
import { CONCEPT_TYPE } from "./graph/seed-types.js";
import { applyTextEdits } from "./graph/text-edits.js";
import { buildCard, formatDiff, type ProposalCard } from "./proposal-card.js";
import {
  proposalUrl,
  type Proposal,
  type ProposalsCapability,
} from "./proposals.js";
import type { WorkspaceStore } from "./workspace.js";
import { dumpYaml, loadYaml } from "./yaml.js";

// ── Constants & Errors ─────────────────────────────────────────────────────

/** Step type recorded on `StrutProposal` for every Cause-driven fix. */
export const CAUSE_APPLY_STEP = "cause/apply-fix";

/** Step type for human-triggered one-click rollback of an applied Cause fix. */
export const CAUSE_ROLLBACK_STEP = "cause/rollback-fix";

const PARENT_OF = "PARENT_OF";
const ROLLBACK_DIR = "cause-rollbacks";
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type CauseApplyErrorCode =
  | "INVALID"
  | "UNAPPROVED"
  | "NOT_FOUND"
  | "NOT_APPLIED"
  | "ALREADY_ROLLED_BACK"
  | "GRANT_WIDENED"
  | "ROLLBACK_UNAVAILABLE";

export class CauseApplyError extends Error {
  readonly code: CauseApplyErrorCode;
  constructor(code: CauseApplyErrorCode, message: string) {
    super(message);
    this.name = "CauseApplyError";
    this.code = code;
  }
}

// ── Schemas & Contracts ────────────────────────────────────────────────────

export const causeChainRungSchema = z.object({
  ref_id: z.string().min(1),
  identity_key: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  mechanism: z.string().optional(),
  root_kind: z.enum(["concept", "prompt", "tool", "workflow", "model"]).optional(),
  cause_type: z.string().optional(),
  target_ref: z.string().optional(),
  target_label: z.string().optional(),
  why_level: z.number().int().min(1).optional(),
  tier_label: z.string().optional(),
  evidence_excerpt: z.string().optional(),
  source_run: z.string().optional(),
});

export type CauseChainRung = z.infer<typeof causeChainRungSchema>;

export const gitArtifactTargetSchema = z.object({
  kind: z.enum(["pr", "package_commit"]),
  repo: z.string().min(1).optional(),
  package: z.string().min(1).optional(),
  file: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  message: z.string().min(1).optional(),
});

export type GitArtifactTarget = z.infer<typeof gitArtifactTargetSchema>;

export const causeFixProposalInputSchema = z
  .object({
    cause_id: z.string().min(1),
    candidate_fix: candidateFixSchema,
    cause_chain: z.array(causeChainRungSchema).optional(),
    /** Trial Compare / `knowledge/test-result` evidence for the Cause Review App. */
    compare: z.record(z.string(), z.unknown()).optional(),
    test_ref: z
      .object({
        concept: z.string().min(1),
        test: z.string().min(1),
      })
      .optional(),
    branch: z.string().min(1).optional(),
    target_label: z.string().min(1).optional(),
    diff: z.string().optional(),
    git_target: gitArtifactTargetSchema.optional(),
    /** Recursion depth of the learning signal that produced this proposal (0 = initial failure). */
    signal_depth: z.number().int().min(0).optional(),
    /** Graph `ref_id` of the prior feedback learning signal that triggered this proposal, if any. */
    parent_signal_ref_id: z.string().min(1).optional(),
  })
  .refine((d) => d.cause_id === d.candidate_fix.cause_id, {
    message: "cause_id must match candidate_fix.cause_id",
  });

export type CauseFixProposalInput = {
  cause_id: string;
  candidate_fix: CandidateFix;
  cause_chain?: CauseChainRung[];
  compare?: Record<string, unknown>;
  test_ref?: { concept: string; test: string };
  branch?: string;
  target_label?: string;
  diff?: string;
  git_target?: GitArtifactTarget;
  signal_depth?: number;
  parent_signal_ref_id?: string;
};

/** Validate and parse an unknown payload into a `CauseFixProposalInput`. */
export function parseCauseFixProposalInput(input: unknown): CauseFixProposalInput {
  const parsed = causeFixProposalInputSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    throw new CauseApplyError("INVALID", `invalid CauseFixProposalInput: ${issues}`);
  }
  parseCandidateFix(parsed.data.candidate_fix);
  return parsed.data as CauseFixProposalInput;
}

// ── Rollback Snapshots & Receipts ──────────────────────────────────────────

export type CauseRollbackSnapshot =
  | {
      kind: "concept";
      name: string;
      ref_id?: string;
      existed: boolean;
      docs?: string;
      description?: string;
      deleted?: boolean;
    }
  | {
      kind: "params";
      lever: "prompt" | "model";
      workflow: string;
      previousVersion: string;
      previousParams: Record<string, unknown>;
      /** Present when a `model` fix also updated a `ClaimTemplate`'s narrow Tinker routing. */
      template?: {
        id: string;
        ref_id: string;
        previousTinkerEnabled?: boolean;
        previousTinkerModelId?: string;
      };
    }
  | {
      kind: "tool";
      step: string;
      existed: boolean;
      previousVersion?: string;
    }
  | {
      kind: "workflow";
      workflow: string;
      existed: boolean;
      previousVersion?: string;
    }
  | {
      kind: "app";
      app: string;
      existed: boolean;
      previousActiveVersion?: string;
      previousLiveRelease: string | null;
    }
  | {
      kind: "git";
      lever: FixLever;
      target_ref: string;
      mode: "pr" | "package_commit" | "handoff";
      repo?: string;
      package?: string;
      file?: string;
      branch?: string;
      prUrl?: string;
      commitSha?: string;
    };

export interface CauseApplyReceipt {
  proposal_id: string;
  cause_id: string;
  lever: FixLever;
  target_ref: string;
  applied_at: string;
  applied_by?: string;
  applied: Record<string, unknown>;
  snapshot: CauseRollbackSnapshot;
  git_handoff?: boolean;
}

export interface CauseRollbackReceipt {
  proposal_id: string;
  cause_id: string;
  lever: FixLever;
  target_ref: string;
  rolled_back_at: string;
  rolled_back_by?: string;
  restored: Record<string, unknown>;
  snapshot: CauseRollbackSnapshot;
}

// ── Git Handler Hook (for git-backed Concepts / packages) ──────────────────

export interface GitApplyContext {
  proposalId: string;
  fix: CandidateFix;
  target: GitArtifactTarget;
  by?: string;
}

export interface GitApplyResult {
  mode: "pr" | "package_commit" | "handoff";
  repo?: string;
  package?: string;
  file?: string;
  branch?: string;
  prUrl?: string;
  commitSha?: string;
  note?: string;
}

export interface CauseGitHandlers {
  apply?: (ctx: GitApplyContext) => Promise<GitApplyResult>;
  revert?: (
    snapshot: Extract<CauseRollbackSnapshot, { kind: "git" }>,
    opts: { by?: string; reason?: string },
  ) => Promise<Record<string, unknown>>;
}

// ── Dependencies ───────────────────────────────────────────────────────────

export interface CauseApplyDeps {
  proposals?: ProposalsCapability;
  graph?: GraphBackend;
  workspace?: WorkspaceStore;
  authoring?: AuthoringCapability;
  apps?: AppsCapability;
  conceptSources?: ConceptSources;
  registry?: StepRegistry;
  /** Data directory for persisting rollback receipts (`<dataDir>/cause-rollbacks/`). */
  dataDir?: string;
  /** Optional git PR / `package/commit` handlers for git-backed artifacts. */
  git?: CauseGitHandlers;
}

/** Build `CauseApplyDeps` from a Strut `StepContext` (`ctx.services` + `ctx.registry`). */
export function depsFromStepContext(ctx: Pick<StepContext, "services" | "registry">): CauseApplyDeps {
  const bag = (ctx.services ?? {}) as Record<string, unknown>;
  return {
    ...(bag["proposals"] ? { proposals: bag["proposals"] as ProposalsCapability } : {}),
    ...(bag["graph"] ? { graph: bag["graph"] as GraphBackend } : {}),
    ...(bag["authoring"] ? { authoring: bag["authoring"] as AuthoringCapability } : {}),
    ...(bag["apps"] ? { apps: bag["apps"] as AppsCapability } : {}),
    ...(bag["conceptSources"] ? { conceptSources: bag["conceptSources"] as ConceptSources } : {}),
    ...(typeof bag["dataDir"] === "string" ? { dataDir: bag["dataDir"] } : {}),
    ...(ctx.registry ? { registry: ctx.registry } : {}),
  };
}

export interface ProposeCauseFixOptions {
  rationale?: string;
  title?: string;
  summary?: string;
  /** Who may approve this proposal (default `"admin"`). */
  approver?: "admin";
  by?: Partial<Proposal["by"]>;
}

export interface ProposeCauseFixResult {
  proposal: Proposal;
  status: "pending";
  url: string;
}

// ── Strict Cause-Proposal Predicate ────────────────────────────────────────

/**
 * Identify whether a `Proposal` belongs to the Cause-driven approval gate.
 * Existing Claim/Evidence proposals (`dream`, ad-hoc `knowledge/edit-page`,
 * `meta/publish-workflow`, etc.) return `false` and remain completely untouched.
 */
export function isCauseProposal(proposal: Pick<Proposal, "step" | "input">): boolean {
  if (proposal.step === CAUSE_APPLY_STEP || proposal.step.startsWith("cause/")) return true;
  if (typeof proposal.input === "object" && proposal.input !== null) {
    const inp = proposal.input as Record<string, unknown>;
    if (typeof inp["cause_id"] === "string" && inp["cause_id"].length > 0) return true;
    const cf = inp["candidate_fix"];
    if (typeof cf === "object" && cf !== null && typeof (cf as Record<string, unknown>)["cause_id"] === "string") {
      return true;
    }
  }
  return false;
}

// ── Diff & Card Formatting ─────────────────────────────────────────────────

const LEVER_LABELS: Record<FixLever, string> = {
  concept: "Concept",
  prompt: "Prompt",
  tool: "Tool",
  workflow: "Workflow",
  model: "Model",
};

function renderDiffPreview(fix: CandidateFix): string | undefined {
  switch (fix.lever) {
    case "concept": {
      const d = fix.diff as ConceptFixDiff;
      if (d.edits?.length) {
        return d.edits
          .map((e) => formatDiff(e.old, e.new) || `- ${e.old}\n+ ${e.new}`)
          .join("\n");
      }
      if (d.docs === null) return `- [delete Concept "${fix.target_ref}"]`;
      if (typeof d.docs === "string") return formatDiff("", d.docs) || `+ ${d.docs}`;
      if (typeof d.description === "string") return `+ description: ${d.description}`;
      return undefined;
    }
    case "prompt": {
      const d = fix.diff as PromptFixDiff;
      return Object.entries(d.params)
        .map(([k, v]) => `+ params.${k} = ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join("\n");
    }
    case "model": {
      const d = fix.diff as ModelFixDiff;
      const lines: string[] = [];
      if (d.model !== undefined) lines.push(`+ params.${d.param ?? "model"} = ${d.model}`);
      for (const [k, v] of Object.entries(d.params ?? {})) {
        lines.push(`+ params.${k} = ${typeof v === "string" ? v : JSON.stringify(v)}`);
      }
      return lines.join("\n") || undefined;
    }
    case "tool": {
      const d = fix.diff as ToolFixDiff;
      if (d.edits?.length) {
        return d.edits
          .map((e) => formatDiff(e.old, e.new) || `- ${e.old}\n+ ${e.new}`)
          .join("\n");
      }
      return d.code ? formatDiff("", d.code) : undefined;
    }
    case "workflow": {
      const d = fix.diff as WorkflowFixDiff;
      if (d.kind === "app") {
        const names = Object.keys(d.files ?? {});
        if (names.length) return names.map((f) => `+ ${f}`).join("\n");
        return d.appDir ? `+ app directory: ${d.appDir}` : undefined;
      }
      if (d.edits?.length) {
        return d.edits
          .map((e) => formatDiff(e.old, e.new) || `- ${e.old}\n+ ${e.new}`)
          .join("\n");
      }
      return d.yaml ? formatDiff("", d.yaml) : undefined;
    }
  }
}

function summarizeCompare(compare: Record<string, unknown> | undefined): string | undefined {
  if (!compare) return undefined;
  const before = compare["before"] as { passed?: number; judged?: number } | undefined;
  const after = compare["after"] as { passed?: number; judged?: number } | undefined;
  if (before && after && typeof before.judged === "number" && typeof after.judged === "number") {
    const pVal = typeof compare["p"] === "number" ? ` (p = ${compare["p"].toFixed(3)})` : "";
    return `${before.passed ?? 0}/${before.judged} → ${after.passed ?? 0}/${after.judged}${pVal}`;
  }
  const outcome = typeof compare["outcome"] === "string" ? compare["outcome"] : undefined;
  return outcome ? `trial outcome: ${outcome}` : undefined;
}

export function buildCauseProposalCard(input: CauseFixProposalInput, title: string, summary?: string): ProposalCard {
  const fix = input.candidate_fix;
  const diffText = input.diff ?? renderDiffPreview(fix);
  const compareText = summarizeCompare(input.compare);
  const fields: CardField[] = [
    { label: "Lever", value: LEVER_LABELS[fix.lever] },
    { label: "Target", value: input.target_label ?? fix.target_ref },
    { label: "Cause", value: input.cause_id },
  ];
  if (compareText) fields.push({ label: "Trial compare", value: compareText });
  if (input.branch) fields.push({ label: "Branch", value: input.branch });
  if (diffText) fields.push({ label: "Proposed change", value: diffText, kind: "diff" });

  return buildCard({
    input,
    title,
    ...(summary ? { summary } : {}),
    described: {
      title,
      ...(summary ? { summary } : {}),
      fields,
      actions: { accept: "Approve & Apply", reject: "Reject" },
    },
  });
}

// ── Step 1: Create Pending StrutProposal (never applies live) ──────────────

/**
 * Record a pending `StrutProposal` for a Cause-driven `CandidateFix` carrying
 * its `cause_id`, `CandidateFix`, and optional `ReviewCard` trial evidence.
 *
 * Nothing is applied live here; live mutation can ONLY happen after a human
 * approves the proposal (via `decideProposal` / `POST /proposals/:id/decide`
 * / Cause Review App).
 */
export async function proposeCauseFix(
  rawInput: CauseFixProposalInput,
  deps: Pick<CauseApplyDeps, "proposals">,
  opts: ProposeCauseFixOptions = {},
): Promise<ProposeCauseFixResult> {
  if (!deps.proposals) {
    throw new CauseApplyError("INVALID", "proposeCauseFix requires a proposals capability");
  }
  const input = parseCauseFixProposalInput(rawInput);
  const fix = input.candidate_fix;
  const diffText = input.diff ?? renderDiffPreview(fix);
  const normalizedInput: CauseFixProposalInput = {
    ...input,
    ...(diffText ? { diff: diffText } : {}),
  };

  const title = opts.title?.trim() || `${LEVER_LABELS[fix.lever]} fix: ${fix.summary}`;
  const summary = opts.summary?.trim() || fix.summary;
  const card = buildCauseProposalCard(normalizedInput, title, summary);

  const proposal = await deps.proposals.propose({
    step: CAUSE_APPLY_STEP,
    input: normalizedInput,
    title,
    summary,
    card,
    approver: opts.approver ?? "admin",
    ...(opts.rationale ? { rationale: opts.rationale } : { rationale: fix.summary }),
    by: {
      workflow: opts.by?.workflow ?? "cause-fix",
      runId: opts.by?.runId ?? `cause:${input.cause_id}`,
      path: opts.by?.path ?? "cause/propose",
      ...(opts.by?.job ? { job: opts.by.job } : {}),
      ...(opts.by?.session ? { session: opts.by.session } : {}),
      ...(opts.by?.conversation ? { conversation: opts.by.conversation } : {}),
      ...(opts.by?.actor ? { actor: opts.by.actor } : {}),
      ...(opts.by?.principal ? { principal: opts.by.principal } : {}),
    },
  });

  return {
    proposal,
    status: "pending",
    url: proposalUrl(proposal.id),
  };
}

// ── Step 2: Approval-Gated Live Apply (5 Levers + Git-Backed Handoff) ──────

/**
 * Verify that `proposalId` has a recorded human approval (`decideProposal`)
 * before any Cause-driven fix may apply live.
 */
async function assertApprovedProposal(
  proposalId: string | undefined,
  proposals: ProposalsCapability | undefined,
): Promise<string> {
  if (!proposalId) {
    throw new CauseApplyError(
      "UNAPPROVED",
      "Cause-driven fix cannot apply live without an approved StrutProposal (ctx.proposal is required)",
    );
  }
  if (proposals) {
    const rec = await proposals.get(proposalId);
    if (!rec) {
      throw new CauseApplyError("NOT_FOUND", `StrutProposal "${proposalId}" not found`);
    }
    if (!isCauseProposal(rec)) {
      throw new CauseApplyError("INVALID", `Proposal "${proposalId}" is not a Cause-driven fix proposal`);
    }
    if (rec.status !== "accepted" || rec.decision?.action !== "accept") {
      throw new CauseApplyError(
        "UNAPPROVED",
        `Cause-driven fix proposal "${proposalId}" is "${rec.status}" — human approval is required before applying live`,
      );
    }
  }
  return proposalId;
}

/**
 * Apply a Cause-driven fix ONLY when triggered by a human-approved `StrutProposal`.
 * Captures a pre-apply `CauseRollbackSnapshot` before mutating live state so a
 * subsequent one-click rollback restores the exact prior state cleanly.
 */
export async function applyCauseFixFromProposal(
  rawInput: unknown,
  ctx: Pick<StepContext, "proposal" | "actor" | "principal" | "job" | "runId">,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  const proposalId = await assertApprovedProposal(ctx.proposal?.id, deps.proposals);
  const input = parseCauseFixProposalInput(rawInput);
  const fix = input.candidate_fix;
  const appliedAt = new Date().toISOString();
  const appliedBy = ctx.actor;

  // Explicit git-backed target (PR or package/commit)
  if (input.git_target) {
    return applyGitBackedFix(proposalId, fix, input.git_target, appliedAt, appliedBy, deps);
  }

  switch (fix.lever) {
    case "concept":
      return applyConceptFix(proposalId, fix as CandidateFix<"concept">, appliedAt, appliedBy, deps);
    case "prompt":
      return applyParamsFix(
        proposalId,
        fix as CandidateFix<"prompt">,
        (fix.diff as PromptFixDiff).params,
        appliedAt,
        appliedBy,
        deps,
      );
    case "model": {
      const diff = fix.diff as ModelFixDiff;
      const merged: Record<string, unknown> = {
        ...(diff.params ?? {}),
        ...(diff.model !== undefined ? { [diff.param ?? "model"]: diff.model } : {}),
      };
      return applyParamsFix(proposalId, fix as CandidateFix<"model">, merged, appliedAt, appliedBy, deps);
    }
    case "tool":
      return applyToolFix(proposalId, fix as CandidateFix<"tool">, appliedAt, appliedBy, deps);
    case "workflow": {
      const diff = fix.diff as WorkflowFixDiff;
      if (diff.kind === "app") {
        return applyAppFix(proposalId, fix as CandidateFix<"workflow">, appliedAt, appliedBy, deps);
      }
      return applyWorkflowFix(proposalId, fix as CandidateFix<"workflow">, appliedAt, appliedBy, deps);
    }
  }
}

// ── Lever 1: Concept Apply (with git-backed Concept protection) ────────────

async function applyConceptFix(
  proposalId: string,
  fix: CandidateFix<"concept">,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  // Respect "Edit Repo-Backed Concepts in Git": never mutate a git-seeded Concept locally.
  if (deps.conceptSources) {
    const gitMap = await deps.conceptSources.fromGit([fix.target_ref]);
    const gitSource = gitMap.get(fix.target_ref);
    if (gitSource) {
      return applyGitBackedFix(
        proposalId,
        fix,
        {
          kind: "pr",
          repo: gitSource.set,
          file: gitSource.file,
          message: fix.summary,
        },
        appliedAt,
        appliedBy,
        deps,
      );
    }
  }

  const graph = deps.graph;
  if (!graph) {
    throw new CauseApplyError("INVALID", "graph backend is required to apply concept fixes");
  }
  const conceptSchema = await graph.schemas.schema(CONCEPT_TYPE);
  if (!conceptSchema) {
    throw new CauseApplyError("INVALID", "graph has no Concept schema");
  }

  const keyFor = (name: string) => composeNodeKey(conceptSchema, { name });
  const existing = await graph.reader.getNodeByKey(CONCEPT_TYPE, keyFor(fix.target_ref), graph.namespace);
  const { edits, docs, description, parent } = fix.diff;

  const prevDocs = typeof existing?.properties?.["docs"] === "string" ? (existing.properties["docs"] as string) : undefined;
  const prevDesc =
    typeof existing?.properties?.["description"] === "string" ? (existing.properties["description"] as string) : undefined;

  const snapshot: CauseRollbackSnapshot = {
    kind: "concept",
    name: fix.target_ref,
    ...(existing ? { ref_id: existing.ref_id } : {}),
    existed: !!existing,
    ...(prevDocs !== undefined ? { docs: prevDocs } : {}),
    ...(prevDesc !== undefined ? { description: prevDesc } : {}),
    ...(docs === null ? { deleted: true } : {}),
  };

  let applied: Record<string, unknown>;
  if (docs === null) {
    if (!existing) {
      throw new CauseApplyError("NOT_FOUND", `concept "${fix.target_ref}" not found on main to delete`);
    }
    await graph.nodes.softDelete(existing.ref_id);
    applied = { ref_id: existing.ref_id, deleted: true };
  } else if (edits?.length) {
    if (!existing) {
      throw new CauseApplyError("NOT_FOUND", `concept "${fix.target_ref}" not found on main to edit`);
    }
    const updated = applyTextEdits(existing.properties, edits);
    await graph.nodes.update(existing.ref_id, {
      set: {
        ...updated,
        ...(description !== undefined ? { description } : {}),
      },
    });
    applied = { ref_id: existing.ref_id, updated: Object.keys(updated) };
  } else if (existing) {
    await graph.nodes.update(existing.ref_id, {
      set: {
        ...(docs !== undefined ? { docs } : {}),
        ...(description !== undefined ? { description } : {}),
      },
    });
    applied = { ref_id: existing.ref_id, updated: true };
  } else {
    const created = await graph.nodes.write(
      {
        type: CONCEPT_TYPE,
        data: {
          name: fix.target_ref,
          ...(description !== undefined ? { description } : {}),
          ...(docs !== undefined ? { docs } : {}),
        },
      },
      "upsert",
      { namespace: graph.namespace },
    );
    if (parent) {
      const parentNode = await graph.reader.getNodeByKey(CONCEPT_TYPE, keyFor(parent), graph.namespace);
      if (!parentNode) {
        throw new CauseApplyError("NOT_FOUND", `parent concept "${parent}" not found on main`);
      }
      await graph.edges.write({ edge: PARENT_OF, source_ref_id: parentNode.ref_id, target_ref_id: created.ref_id });
    }
    applied = { ref_id: created.ref_id, created: true };
  }

  return {
    proposal_id: proposalId,
    cause_id: fix.cause_id,
    lever: "concept",
    target_ref: fix.target_ref,
    applied_at: appliedAt,
    ...(appliedBy ? { applied_by: appliedBy } : {}),
    applied,
    snapshot,
  };
}

// ── Levers 2 & 3: Prompt & Model Params Apply ──────────────────────────────

async function readActiveWorkflow(
  name: string,
  deps: CauseApplyDeps,
): Promise<{ active: string; yaml: string } | null> {
  if (deps.workspace) {
    const meta = await deps.workspace.getWorkflowMetadata(name);
    if (!meta) return null;
    const yaml = await deps.workspace.getWorkflowSource(name, meta.active);
    return { active: meta.active, yaml };
  }
  if (deps.authoring) {
    const res = (await deps.authoring.getWorkflow(name)) as {
      error?: string;
      activeVersion?: string;
      version?: string;
      yaml?: string;
    };
    if (!res || res.error || typeof res.yaml !== "string") return null;
    return { active: res.activeVersion ?? res.version ?? "v1", yaml: res.yaml };
  }
  throw new CauseApplyError("INVALID", "workspace or authoring capability is required");
}

async function applyParamsFix<L extends "prompt" | "model">(
  proposalId: string,
  fix: CandidateFix<L>,
  knobs: Record<string, unknown>,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  const current = await readActiveWorkflow(fix.target_ref, deps);
  if (!current) {
    throw new CauseApplyError("NOT_FOUND", `workflow "${fix.target_ref}" not found in workspace`);
  }

  const parsedDoc = loadYaml(current.yaml);
  if (!parsedDoc || typeof parsedDoc !== "object" || Array.isArray(parsedDoc)) {
    throw new CauseApplyError("INVALID", `workflow "${fix.target_ref}" YAML is not an object`);
  }
  const doc = parsedDoc as Record<string, unknown>;

  if (deps.registry) {
    const flow = deps.workspace
      ? await deps.workspace.getWorkflow(fix.target_ref)
      : ({ steps: (doc["steps"] as never) ?? [], params: doc["params"] as Record<string, unknown> | undefined });
    const widened = grantWidenedBy(flow, knobs, deps.registry);
    if (widened) {
      throw new CauseApplyError(
        "GRANT_WIDENED",
        `Cause ${fix.lever} fix may not widen what workflow "${fix.target_ref}" allows: ${widened}`,
      );
    }
  }

  const previousVersion = current.active;
  const existingParams =
    doc["params"] && typeof doc["params"] === "object" && !Array.isArray(doc["params"])
      ? { ...(doc["params"] as Record<string, unknown>) }
      : {};

  const effectiveKnobs: Record<string, unknown> = { ...knobs };
  if (fix.lever === "model") {
    const modelDiff = fix.diff as ModelFixDiff;
    const modelKey = modelDiff.param ?? "model";
    const modelVal = effectiveKnobs[modelKey];
    if (
      typeof modelVal === "string" &&
      modelVal.startsWith("tinker/") &&
      "reasoning" in existingParams &&
      effectiveKnobs["reasoning"] === undefined
    ) {
      effectiveKnobs["reasoning"] = "high";
    }
  }

  const nextParams: Record<string, unknown> = { ...existingParams, ...effectiveKnobs };
  const nextDoc = { ...doc, params: nextParams };
  const nextYaml = dumpYaml(nextDoc);

  let version: string;
  if (deps.authoring) {
    const res = (await deps.authoring.publishWorkflow(fix.target_ref, nextYaml, undefined, undefined, undefined, {
      ...(appliedBy ? { actor: appliedBy } : {}),
    })) as { version?: string };
    version = res?.version ?? (await readActiveWorkflow(fix.target_ref, deps))?.active ?? "v2";
  } else {
    const published = await deps.workspace!.publishWorkflowByContent(
      fix.target_ref,
      nextYaml,
      undefined,
      undefined,
      undefined,
      {
        source: "promote",
        ...(appliedBy ? { actor: appliedBy } : {}),
      },
    );
    version = published.version;
  }

  let templateSnapshot:
    | { id: string; ref_id: string; previousTinkerEnabled?: boolean; previousTinkerModelId?: string }
    | undefined;
  let templateApplied: Record<string, unknown> | undefined;
  if (fix.lever === "model" && deps.graph) {
    const modelDiff = fix.diff as ModelFixDiff;
    if (modelDiff.template_id) {
      const tplSchema = await deps.graph.schemas.schema(CLAIM_TEMPLATE_TYPE);
      if (!tplSchema) {
        throw new CauseApplyError("INVALID", "graph has no ClaimTemplate schema");
      }
      const key = composeNodeKey(tplSchema, { id: modelDiff.template_id });
      const tplNode = await deps.graph.reader.getNodeByKey(CLAIM_TEMPLATE_TYPE, key, deps.graph.namespace);
      if (!tplNode) {
        throw new CauseApplyError("NOT_FOUND", `ClaimTemplate "${modelDiff.template_id}" not found on main`);
      }
      const prevEnabled =
        typeof tplNode.properties?.["tinker_enabled"] === "boolean"
          ? (tplNode.properties["tinker_enabled"] as boolean)
          : undefined;
      const prevModelId =
        typeof tplNode.properties?.["tinker_model_id"] === "string"
          ? (tplNode.properties["tinker_model_id"] as string)
          : undefined;
      templateSnapshot = {
        id: modelDiff.template_id,
        ref_id: tplNode.ref_id,
        ...(prevEnabled !== undefined ? { previousTinkerEnabled: prevEnabled } : {}),
        ...(prevModelId !== undefined ? { previousTinkerModelId: prevModelId } : {}),
      };
      const nextEnabled = modelDiff.tinker_enabled ?? true;
      const nextModelId =
        modelDiff.model ??
        (typeof effectiveKnobs[modelDiff.param ?? "model"] === "string"
          ? (effectiveKnobs[modelDiff.param ?? "model"] as string)
          : undefined);
      const setProps: Record<string, unknown> = {
        tinker_enabled: nextEnabled,
        ...(nextModelId !== undefined ? { tinker_model_id: nextModelId } : {}),
      };
      await deps.graph.nodes.update(tplNode.ref_id, { set: setProps });
      templateApplied = { id: modelDiff.template_id, ref_id: tplNode.ref_id, ...setProps };
    }
  }

  const snapshot: CauseRollbackSnapshot = {
    kind: "params",
    lever: fix.lever,
    workflow: fix.target_ref,
    previousVersion,
    previousParams: existingParams,
    ...(templateSnapshot ? { template: templateSnapshot } : {}),
  };

  return {
    proposal_id: proposalId,
    cause_id: fix.cause_id,
    lever: fix.lever,
    target_ref: fix.target_ref,
    applied_at: appliedAt,
    ...(appliedBy ? { applied_by: appliedBy } : {}),
    applied: {
      version,
      params: effectiveKnobs,
      ...(templateApplied ? { template: templateApplied } : {}),
    },
    snapshot,
  };
}

// ── Lever 4: Tool (Custom Step) Apply ──────────────────────────────────────

async function readActiveStep(
  type: string,
  deps: CauseApplyDeps,
): Promise<{ active: string; source: string } | null> {
  if (deps.workspace) {
    const meta = await deps.workspace.getStepMetadata(type);
    if (!meta) return null;
    const source = await deps.workspace.getStepVersionSource(type, meta.active);
    return { active: meta.active, source };
  }
  if (deps.authoring) {
    const res = (await deps.authoring.getStep(type, { source: true })) as {
      error?: string;
      version?: string;
      source?: string;
    };
    if (!res || res.error || typeof res.source !== "string") return null;
    return { active: res.version ?? "v1", source: res.source };
  }
  throw new CauseApplyError("INVALID", "workspace or authoring capability is required");
}

async function applyToolFix(
  proposalId: string,
  fix: CandidateFix<"tool">,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  if (!deps.workspace && !deps.authoring) {
    throw new CauseApplyError("INVALID", "workspace or authoring capability is required to apply tool fixes");
  }

  const existing = await readActiveStep(fix.target_ref, deps);
  let nextCode: string;
  if (fix.diff.edits?.length) {
    if (!existing) {
      throw new CauseApplyError("NOT_FOUND", `custom step "${fix.target_ref}" not found in workspace to edit`);
    }
    nextCode = applySourceEdits(existing.source, fix.diff.edits);
  } else {
    nextCode = fix.diff.code!;
  }

  const snapshot: CauseRollbackSnapshot = {
    kind: "tool",
    step: fix.target_ref,
    existed: !!existing,
    ...(existing?.active ? { previousVersion: existing.active } : {}),
  };

  let version: string;
  if (deps.authoring) {
    const res = existing
      ? await deps.authoring.editStep(fix.target_ref, nextCode, fix.diff.description, undefined, {
          ...(appliedBy ? { actor: appliedBy } : {}),
        })
      : await deps.authoring.createStep(fix.target_ref, nextCode, fix.diff.description, undefined, {
          ...(appliedBy ? { actor: appliedBy } : {}),
        });
    if (res.error || !res.version) {
      throw new CauseApplyError("INVALID", res.error ?? `failed to publish custom step "${fix.target_ref}"`);
    }
    version = res.version;
  } else {
    const res = await deps.workspace!.publishStep(fix.target_ref, nextCode, fix.diff.description, undefined, {
      source: "agent",
      ...(appliedBy ? { actor: appliedBy } : {}),
    });
    version = res.version;
  }

  return {
    proposal_id: proposalId,
    cause_id: fix.cause_id,
    lever: "tool",
    target_ref: fix.target_ref,
    applied_at: appliedAt,
    ...(appliedBy ? { applied_by: appliedBy } : {}),
    applied: { version },
    snapshot,
  };
}

// ── Lever 5a: Workflow Apply ───────────────────────────────────────────────

async function applyWorkflowFix(
  proposalId: string,
  fix: CandidateFix<"workflow">,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  if (!deps.workspace && !deps.authoring) {
    throw new CauseApplyError("INVALID", "workspace or authoring capability is required to apply workflow fixes");
  }

  const existing = await readActiveWorkflow(fix.target_ref, deps);
  let nextYaml: string;
  if (fix.diff.edits?.length) {
    if (!existing) {
      throw new CauseApplyError("NOT_FOUND", `workflow "${fix.target_ref}" not found in workspace to edit`);
    }
    nextYaml = applySourceEdits(existing.yaml, fix.diff.edits);
  } else {
    nextYaml = fix.diff.yaml!;
  }

  const snapshot: CauseRollbackSnapshot = {
    kind: "workflow",
    workflow: fix.target_ref,
    existed: !!existing,
    ...(existing?.active ? { previousVersion: existing.active } : {}),
  };

  let version: string;
  if (deps.authoring) {
    const res = (await deps.authoring.publishWorkflow(fix.target_ref, nextYaml, undefined, undefined, undefined, {
      ...(appliedBy ? { actor: appliedBy } : {}),
    })) as { version?: string };
    version = res?.version ?? (await readActiveWorkflow(fix.target_ref, deps))?.active ?? "v1";
  } else {
    const res = await deps.workspace!.publishWorkflowByContent(fix.target_ref, nextYaml, undefined, undefined, undefined, {
      source: "agent",
      ...(appliedBy ? { actor: appliedBy } : {}),
    });
    version = res.version;
  }

  return {
    proposal_id: proposalId,
    cause_id: fix.cause_id,
    lever: "workflow",
    target_ref: fix.target_ref,
    applied_at: appliedAt,
    ...(appliedBy ? { applied_by: appliedBy } : {}),
    applied: { version },
    snapshot,
  };
}

// ── Lever 5b: App Apply ────────────────────────────────────────────────────

function safeRelativePath(root: string, rel: string): string {
  const norm = normalize(rel).replace(/^[/\\]+/, "");
  const abs = resolve(root, norm);
  if (!abs.startsWith(resolve(root) + "/") && abs !== resolve(root)) {
    throw new CauseApplyError("INVALID", `unsafe app file path "${rel}"`);
  }
  return abs;
}

async function applyAppFix(
  proposalId: string,
  fix: CandidateFix<"workflow">,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  const apps = deps.apps;
  if (!apps) {
    throw new CauseApplyError("INVALID", "apps capability is required to apply app fixes");
  }

  const appRecord = deps.workspace
    ? await deps.workspace.getApp(fix.target_ref)
    : await apps.get(fix.target_ref).catch(() => null);
  const previousActive = appRecord?.active;
  let previousLive: string | null = null;
  if (deps.workspace) {
    previousLive = (appRecord as { live?: string } | null)?.live ?? null;
  } else if (appRecord) {
    const rels = await apps.releases(fix.target_ref).catch(() => null);
    previousLive = rels?.live && rels.live !== "latest" ? rels.live : null;
  }

  const snapshot: CauseRollbackSnapshot = {
    kind: "app",
    app: fix.target_ref,
    existed: !!appRecord,
    ...(previousActive ? { previousActiveVersion: previousActive } : {}),
    previousLiveRelease: previousLive,
  };

  const stagingRoot = await mkdtemp(join(tmpdir(), `strut-cause-apply-app-`));
  const appDir = join(stagingRoot, "app");
  try {
    if (fix.diff.appDir) {
      await cp(fix.diff.appDir, appDir, {
        recursive: true,
        filter: (f) => !/(^|\/)(node_modules|dist|\.state|\.usage|data\.db.*)$/.test(f),
      });
    } else if (appRecord && previousActive) {
      if (deps.workspace) {
        const mat = await deps.workspace.materializeAppVersion(fix.target_ref, previousActive);
        await cp(mat.path, appDir, {
          recursive: true,
          filter: (f) => !/(^|\/)(node_modules|dist|\.state|\.usage|data\.db.*)$/.test(f),
        });
      } else {
        await apps.checkout(fix.target_ref, appDir, previousActive);
      }
    } else {
      await mkdir(appDir, { recursive: true });
    }

    for (const [relPath, content] of Object.entries(fix.diff.files ?? {})) {
      const dest = safeRelativePath(appDir, relPath);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content, "utf-8");
    }

    const published = await apps.publish(appDir, fix.target_ref, {
      surface: "person",
      ...(appliedBy ? { actor: appliedBy } : {}),
      source: "agent",
    });
    if (!published.ok) {
      throw new CauseApplyError(
        "INVALID",
        `app "${fix.target_ref}" build failed: ${published.errors.join("; ")}`,
      );
    }

    let promotedRelease: string | undefined;
    if (previousLive) {
      const rel = await apps.promote(fix.target_ref, published.version, { ...(appliedBy ? { by: appliedBy } : {}) });
      promotedRelease = rel.id;
    }

    return {
      proposal_id: proposalId,
      cause_id: fix.cause_id,
      lever: "workflow",
      target_ref: fix.target_ref,
      applied_at: appliedAt,
      ...(appliedBy ? { applied_by: appliedBy } : {}),
      applied: {
        kind: "app",
        version: published.version,
        ...(promotedRelease ? { liveRelease: promotedRelease } : {}),
      },
      snapshot,
    };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ── Git-Backed Artifact Handoff (PR / package/commit) ──────────────────────

async function applyGitBackedFix(
  proposalId: string,
  fix: CandidateFix,
  target: GitArtifactTarget,
  appliedAt: string,
  appliedBy: string | undefined,
  deps: CauseApplyDeps,
): Promise<CauseApplyReceipt> {
  let result: GitApplyResult;
  if (deps.git?.apply) {
    result = await deps.git.apply({ proposalId, fix, target, ...(appliedBy ? { by: appliedBy } : {}) });
  } else {
    result = {
      mode: "handoff",
      ...(target.repo ? { repo: target.repo } : {}),
      ...(target.package ? { package: target.package } : {}),
      ...(target.file ? { file: target.file } : {}),
      ...(target.branch ? { branch: target.branch } : {}),
      note:
        target.kind === "package_commit"
          ? `Git-backed package "${target.package ?? fix.target_ref}" approved for package/commit`
          : `Git-backed artifact "${target.file ?? fix.target_ref}" in "${target.repo ?? "repo"}" approved for pull request`,
    };
  }

  const snapshot: CauseRollbackSnapshot = {
    kind: "git",
    lever: fix.lever,
    target_ref: fix.target_ref,
    mode: result.mode,
    ...(result.repo ? { repo: result.repo } : {}),
    ...(result.package ? { package: result.package } : {}),
    ...(result.file ? { file: result.file } : {}),
    ...(result.branch ? { branch: result.branch } : {}),
    ...(result.prUrl ? { prUrl: result.prUrl } : {}),
    ...(result.commitSha ? { commitSha: result.commitSha } : {}),
  };

  return {
    proposal_id: proposalId,
    cause_id: fix.cause_id,
    lever: fix.lever,
    target_ref: fix.target_ref,
    applied_at: appliedAt,
    ...(appliedBy ? { applied_by: appliedBy } : {}),
    applied: { ...result },
    snapshot,
    git_handoff: true,
  };
}

// ── Step 3: One-Click Rollback Persistence & Execution ─────────────────────

const memoryRollbacks = new Map<string, CauseRollbackReceipt>();

function rollbackFilePath(dataDir: string, proposalId: string): string {
  if (!ID_RE.test(proposalId)) {
    throw new CauseApplyError("INVALID", `invalid proposal id "${proposalId}"`);
  }
  return join(dataDir, ROLLBACK_DIR, `${proposalId}.json`);
}

/** Read a recorded rollback receipt for `proposalId`, or `null` if not rolled back. */
export async function getCauseRollback(proposalId: string, dataDir?: string): Promise<CauseRollbackReceipt | null> {
  if (dataDir) {
    try {
      const raw = await readFile(rollbackFilePath(dataDir, proposalId), "utf-8");
      return JSON.parse(raw) as CauseRollbackReceipt;
    } catch {
      return null;
    }
  }
  return memoryRollbacks.get(proposalId) ?? null;
}

async function saveCauseRollback(receipt: CauseRollbackReceipt, dataDir?: string): Promise<void> {
  if (dataDir) {
    const file = rollbackFilePath(dataDir, receipt.proposal_id);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  } else {
    memoryRollbacks.set(receipt.proposal_id, receipt);
  }
}

function extractReceipt(proposal: Proposal): CauseApplyReceipt {
  const out = proposal.result?.output;
  if (!out || typeof out !== "object") {
    throw new CauseApplyError(
      "ROLLBACK_UNAVAILABLE",
      `Proposal "${proposal.id}" has no recorded pre-apply snapshot to roll back`,
    );
  }
  const rec = out as Partial<CauseApplyReceipt>;
  if (!rec.snapshot || typeof rec.snapshot !== "object" || !("kind" in rec.snapshot)) {
    throw new CauseApplyError(
      "ROLLBACK_UNAVAILABLE",
      `Proposal "${proposal.id}" output does not contain a valid CauseRollbackSnapshot`,
    );
  }
  return rec as CauseApplyReceipt;
}

export interface RollbackCauseFixOptions {
  by?: string;
  reason?: string;
}

/**
 * Human-triggered one-click rollback for an applied Cause-driven `StrutProposal`.
 * Restores the exact pre-apply state recorded in the proposal's `CauseRollbackSnapshot`.
 */
export async function rollbackCauseFix(
  proposalId: string,
  deps: CauseApplyDeps,
  opts: RollbackCauseFixOptions = {},
): Promise<CauseRollbackReceipt> {
  if (!deps.proposals) {
    throw new CauseApplyError("INVALID", "rollbackCauseFix requires a proposals capability");
  }
  const proposal = await deps.proposals.get(proposalId);
  if (!proposal) {
    throw new CauseApplyError("NOT_FOUND", `StrutProposal "${proposalId}" not found`);
  }
  if (!isCauseProposal(proposal)) {
    throw new CauseApplyError("INVALID", `Proposal "${proposalId}" is not a Cause-driven fix proposal`);
  }
  if (proposal.status !== "applied") {
    throw new CauseApplyError(
      "NOT_APPLIED",
      `Proposal "${proposalId}" is "${proposal.status}" — only applied Cause fixes can be rolled back`,
    );
  }

  const existingRollback = await getCauseRollback(proposalId, deps.dataDir);
  if (existingRollback) {
    throw new CauseApplyError(
      "ALREADY_ROLLED_BACK",
      `Proposal "${proposalId}" was already rolled back at ${existingRollback.rolled_back_at}`,
    );
  }

  const applyReceipt = extractReceipt(proposal);
  const snapshot = applyReceipt.snapshot;
  let restored: Record<string, unknown>;

  switch (snapshot.kind) {
    case "concept":
      restored = await rollbackConcept(snapshot, applyReceipt.applied, deps);
      break;
    case "params": {
      const wfRestored = await rollbackWorkflowVersion(snapshot.workflow, snapshot.previousVersion, deps);
      if (snapshot.template && deps.graph) {
        const set: Record<string, unknown> = {};
        const remove: string[] = [];
        if (snapshot.template.previousTinkerEnabled !== undefined) {
          set["tinker_enabled"] = snapshot.template.previousTinkerEnabled;
        } else {
          set["tinker_enabled"] = false;
        }
        if (snapshot.template.previousTinkerModelId !== undefined) {
          set["tinker_model_id"] = snapshot.template.previousTinkerModelId;
        } else {
          remove.push("tinker_model_id");
        }
        await deps.graph.nodes.update(snapshot.template.ref_id, {
          ...(Object.keys(set).length ? { set } : {}),
          ...(remove.length ? { remove } : {}),
        });
        restored = { ...wfRestored, template: { id: snapshot.template.id, restored: true } };
      } else {
        restored = wfRestored;
      }
      break;
    }
    case "tool":
      restored = await rollbackTool(snapshot, deps);
      break;
    case "workflow":
      restored = await rollbackWorkflow(snapshot, deps);
      break;
    case "app":
      restored = await rollbackApp(snapshot, deps);
      break;
    case "git":
      restored = deps.git?.revert
        ? await deps.git.revert(snapshot, opts)
        : {
            mode: snapshot.mode,
            reverted: false,
            note: `Manual git revert required for ${snapshot.repo ?? snapshot.package ?? snapshot.target_ref}`,
          };
      break;
  }

  const receipt: CauseRollbackReceipt = {
    proposal_id: proposalId,
    cause_id: applyReceipt.cause_id,
    lever: applyReceipt.lever,
    target_ref: applyReceipt.target_ref,
    rolled_back_at: new Date().toISOString(),
    ...(opts.by ? { rolled_back_by: opts.by } : {}),
    restored,
    snapshot,
  };
  await saveCauseRollback(receipt, deps.dataDir);
  return receipt;
}

async function rollbackConcept(
  snapshot: Extract<CauseRollbackSnapshot, { kind: "concept" }>,
  applied: Record<string, unknown>,
  deps: CauseApplyDeps,
): Promise<Record<string, unknown>> {
  const graph = deps.graph;
  if (!graph) {
    throw new CauseApplyError("INVALID", "graph backend is required to roll back concept fixes");
  }

  if (!snapshot.existed) {
    const createdRef = typeof applied["ref_id"] === "string" ? applied["ref_id"] : undefined;
    if (!createdRef) {
      throw new CauseApplyError("ROLLBACK_UNAVAILABLE", `no created Concept ref_id recorded for "${snapshot.name}"`);
    }
    await graph.nodes.softDelete(createdRef);
    return { ref_id: createdRef, softDeleted: true };
  }

  if (snapshot.deleted) {
    // Restore soft-deleted Concept on LadybugDB, or re-upsert on Neo4j.
    if (snapshot.ref_id) {
      try {
        const res = await graph.nodes.restoreNode(snapshot.ref_id);
        if (res === "restored" || res === "live") {
          return { ref_id: snapshot.ref_id, restored: true };
        }
      } catch {
        // Neo4j has no restoreNode; re-create with exact prior snapshot below.
      }
    }
    const recreated = await graph.nodes.write(
      {
        type: CONCEPT_TYPE,
        data: {
          name: snapshot.name,
          ...(snapshot.docs !== undefined ? { docs: snapshot.docs } : {}),
          ...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
        },
      },
      "upsert",
      { namespace: graph.namespace },
    );
    return { ref_id: recreated.ref_id, recreated: true };
  }

  if (!snapshot.ref_id) {
    throw new CauseApplyError("ROLLBACK_UNAVAILABLE", `no prior Concept ref_id recorded for "${snapshot.name}"`);
  }
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  if (snapshot.docs !== undefined) set["docs"] = snapshot.docs;
  else unset.push("docs");
  if (snapshot.description !== undefined) set["description"] = snapshot.description;
  else unset.push("description");

  await graph.nodes.update(snapshot.ref_id, {
    ...(Object.keys(set).length ? { set } : {}),
    ...(unset.length ? { unset } : {}),
  });
  return { ref_id: snapshot.ref_id, restored: true };
}

async function rollbackWorkflowVersion(
  workflow: string,
  previousVersion: string,
  deps: CauseApplyDeps,
): Promise<Record<string, unknown>> {
  if (deps.authoring) {
    await deps.authoring.setActiveVersion("workflow", workflow, previousVersion);
  } else if (deps.workspace) {
    await deps.workspace.setActiveVersion(workflow, previousVersion);
  } else {
    throw new CauseApplyError("INVALID", "authoring or workspace capability is required to roll back workflow version");
  }
  return { workflow, activeVersion: previousVersion };
}

async function rollbackTool(
  snapshot: Extract<CauseRollbackSnapshot, { kind: "tool" }>,
  deps: CauseApplyDeps,
): Promise<Record<string, unknown>> {
  if (snapshot.previousVersion) {
    if (deps.authoring) {
      await deps.authoring.setActiveVersion("step", snapshot.step, snapshot.previousVersion);
    } else if (deps.workspace) {
      await deps.workspace.setActiveStepVersion(snapshot.step, snapshot.previousVersion);
    } else {
      throw new CauseApplyError("INVALID", "authoring or workspace capability is required to roll back step version");
    }
    return { step: snapshot.step, activeVersion: snapshot.previousVersion };
  }
  if (!snapshot.existed && deps.workspace) {
    await deps.workspace.deleteStep(snapshot.step);
    return { step: snapshot.step, deleted: true };
  }
  throw new CauseApplyError("ROLLBACK_UNAVAILABLE", `no prior version recorded for custom step "${snapshot.step}"`);
}

async function rollbackWorkflow(
  snapshot: Extract<CauseRollbackSnapshot, { kind: "workflow" }>,
  deps: CauseApplyDeps,
): Promise<Record<string, unknown>> {
  if (snapshot.previousVersion) {
    return rollbackWorkflowVersion(snapshot.workflow, snapshot.previousVersion, deps);
  }
  if (!snapshot.existed && deps.workspace) {
    await deps.workspace.deleteWorkflow(snapshot.workflow);
    return { workflow: snapshot.workflow, deleted: true };
  }
  throw new CauseApplyError("ROLLBACK_UNAVAILABLE", `no prior version recorded for workflow "${snapshot.workflow}"`);
}

async function rollbackApp(
  snapshot: Extract<CauseRollbackSnapshot, { kind: "app" }>,
  deps: CauseApplyDeps,
): Promise<Record<string, unknown>> {
  const apps = deps.apps;
  if (!apps) {
    throw new CauseApplyError("INVALID", "apps capability is required to roll back app fixes");
  }

  if (!snapshot.existed) {
    await apps.delete(snapshot.app);
    return { app: snapshot.app, deleted: true };
  }

  if (snapshot.previousLiveRelease) {
    // setLive restores both the live release pointer AND active version atomically.
    await apps.setLive(snapshot.app, snapshot.previousLiveRelease);
  } else if (snapshot.previousActiveVersion) {
    if (deps.workspace) {
      await deps.workspace.setActiveAppVersion(snapshot.app, snapshot.previousActiveVersion);
    } else {
      // Re-publishing the exact prior version's files re-activates that version without creating a duplicate.
      const staging = await mkdtemp(join(tmpdir(), "strut-cause-rollback-app-"));
      try {
        const dir = join(staging, "app");
        await apps.checkout(snapshot.app, dir, snapshot.previousActiveVersion);
        const res = await apps.publish(dir, snapshot.app, {
          surface: "person",
          source: "agent",
        });
        if (!res.ok) {
          throw new CauseApplyError(
            "ROLLBACK_UNAVAILABLE",
            `failed to restore app "${snapshot.app}" to ${snapshot.previousActiveVersion}: ${res.errors.join("; ")}`,
          );
        }
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
  return {
    app: snapshot.app,
    ...(snapshot.previousActiveVersion ? { activeVersion: snapshot.previousActiveVersion } : {}),
    ...(snapshot.previousLiveRelease ? { liveRelease: snapshot.previousLiveRelease } : {}),
  };
}
