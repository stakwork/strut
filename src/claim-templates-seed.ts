/**
 * Starter ClaimTemplate nodes and versioned evidence-collection StrutWorkflows,
 * derived from live Stadeum graph patterns (plans/claim-templates.md Step 3a).
 *
 * Seeds six starter ClaimTemplate nodes in the Epistemic domain:
 *   1. Deterministic / Contract    (`starter-deterministic`    -> `collect-deterministic`)
 *   2. Interactive UI / Journey    (`starter-ui-journey`       -> `collect-ui-journey`)
 *   3. Behavioral / Concept        (`starter-behavioral`       -> `collect-behavioral`)
 *   4. Data / Log-Sourced          (`starter-data-log`         -> `collect-data-log`)
 *   5. Human Deliverable           (`starter-deliverable`      -> `collect-deliverable`)
 *   6. Delayed Outcome / Drift     (`starter-delayed-outcome`  -> `collect-delayed-outcome`)
 *
 * Each template declares typed `collection_stages` (timing, estimated cost,
 * reliability error bars, and impact-gating thresholds) and links via the
 * reused generic `USES_WORKFLOW` edge to its versioned collector StrutWorkflow.
 *
 * Idempotent across boots on both Neo4j and LadybugDB; never overwrites a
 * user-owned ClaimTemplate with a different publisher.
 */
import { readFile } from "node:fs/promises";
import type { GraphBackend } from "./graph/backend.js";
import type { WorkspaceStore } from "./workspace.js";
import {
  CLAIM_TEMPLATE_TYPE,
  DEFAULT_BUDGET_RATIO,
  claimTemplateNodeSchema,
  type ClaimType,
  type CollectionStage,
  type ImpactTier,
} from "./claim-templates.js";

export const CLAIM_TEMPLATE_CATEGORY = "collectors";
export const CLAIM_TEMPLATE_PUBLISHER = "strut";

export interface StarterClaimTemplate {
  /** Stable lowercase alphanumeric slug (ClaimTemplate.id). */
  readonly id: string;
  /** Human-readable template name. */
  readonly name: string;
  /** Plain-language summary of what claims this template governs. */
  readonly description: string;
  /** Natural Epistemic claim category. */
  readonly claim_type: ClaimType;
  /** Valid target node types for claims derived from this template. */
  readonly subject_kinds: readonly string[];
  /** Default downside tier when a Claim omits explicit impact fields. */
  readonly default_impact_tier: ImpactTier;
  /** Max fraction of aggregate downside spendable on evidence collection. */
  readonly budget_ratio: number;
  /** Declarative collection stages evaluated before invoking the collector. */
  readonly collection_stages: readonly CollectionStage[];
  /** Shipped collector workflow name (under src/workflows/collectors/<workflow>.yaml). */
  readonly workflow: string;
  /** One-line workflow summary for the workspace catalog. */
  readonly workflowDescription: string;
}

/**
 * Six starter ClaimTemplates modeled from live Stadeum Claim/Check/Evidence
 * distributions: deterministic exec/HTTP checks, browser/journey UI checks,
 * concept/behavioral LLM judges, graph/log data audits, human deliverables,
 * and delayed post-deploy outcome/drift windows.
 */
export const STARTER_CLAIM_TEMPLATES: readonly StarterClaimTemplate[] = [
  {
    id: "starter-deterministic",
    name: "Deterministic / Contract",
    description:
      "Free, immediate contract checks (shell commands, exit codes, HTTP status/JSON assertions) with zero error bar.",
    claim_type: "deterministic",
    subject_kinds: ["StrutStep", "StrutWorkflow", "StrutJob"],
    default_impact_tier: "low",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "immediate-contract",
        evidence_kind: "literal_immediate",
        trigger: "immediate",
        delay_hours: 0,
        estimated_cost_usd: 0,
        reliability_error_bar: 0,
      },
    ],
    workflow: "collect-deterministic",
    workflowDescription:
      "Starter evidence collector for Deterministic / Contract claims — executes free HTTP endpoint verification or shell command checks and emits typed literal_immediate evidence.",
  },
  {
    id: "starter-ui-journey",
    name: "Interactive UI / Journey",
    description:
      "Synthetic browser verification and multi-step user journey checks on running apps and pages with screenshot locators.",
    claim_type: "ui_journey",
    subject_kinds: ["StrutApp", "StrutJob", "StrutWorkflow"],
    default_impact_tier: "medium",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "immediate-ui-verify",
        evidence_kind: "synthetic_ui",
        trigger: "on_change",
        delay_hours: 0,
        estimated_cost_usd: 0.02,
        reliability_error_bar: 0.15,
      },
    ],
    workflow: "collect-ui-journey",
    workflowDescription:
      "Starter evidence collector for Interactive UI / Journey claims — drives a real browser check against a running page and emits typed synthetic_ui evidence with screenshot locator and reliability error bar.",
  },
  {
    id: "starter-behavioral",
    name: "Behavioral / Concept",
    description:
      "Model-judged adherence to Concept rules, agent behavior guidelines, and qualitative output standards.",
    claim_type: "behavioral",
    subject_kinds: ["Concept", "StrutWorkflow", "StrutJob"],
    default_impact_tier: "medium",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "on-change-model-judge",
        evidence_kind: "model_judged",
        trigger: "on_change",
        delay_hours: 0,
        estimated_cost_usd: 0.03,
        reliability_error_bar: 0.2,
      },
    ],
    workflow: "collect-behavioral",
    workflowDescription:
      "Starter evidence collector for Behavioral / Concept claims — judges subject outputs against a behavioral claim with a structured model judge and emits asserted model_judged evidence.",
  },
  {
    id: "starter-data-log",
    name: "Data / Log-Sourced",
    description:
      "Read-only graph queries and telemetry/log audits combining free immediate queries with impact-gated 24-hour windowed log checks.",
    claim_type: "data_log",
    subject_kinds: ["StrutWorkflow", "StrutStep", "StrutApp", "node"],
    default_impact_tier: "medium",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "immediate-log-query",
        evidence_kind: "literal_immediate",
        trigger: "immediate",
        delay_hours: 0,
        estimated_cost_usd: 0,
        reliability_error_bar: 0.05,
      },
      {
        stage: "windowed-log-audit",
        evidence_kind: "delayed_derived",
        trigger: "delayed",
        delay_hours: 24,
        window_hours: 24,
        estimated_cost_usd: 0.01,
        reliability_error_bar: 0.1,
        min_impact_usd: 10,
      },
    ],
    workflow: "collect-data-log",
    workflowDescription:
      "Starter evidence collector for Data / Log-Sourced claims — runs a read-only graph query or evaluates log payloads and emits typed literal_immediate or delayed_derived evidence.",
  },
  {
    id: "starter-deliverable",
    name: "Human Deliverable",
    description:
      "Two-stage review for pull requests, plans, and human-facing job deliverables: fast model triage followed by impact-gated human feedback.",
    claim_type: "deliverable",
    subject_kinds: ["StrutJob", "StrutWorkflow", "StrutApp"],
    default_impact_tier: "high",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "immediate-artifact-triage",
        evidence_kind: "model_judged",
        trigger: "immediate",
        delay_hours: 0,
        estimated_cost_usd: 0.02,
        reliability_error_bar: 0.2,
      },
      {
        stage: "human-review",
        evidence_kind: "human_feedback",
        trigger: "manual",
        delay_hours: 0,
        estimated_cost_usd: 0.5,
        reliability_error_bar: 0.05,
        min_impact_usd: 25,
      },
    ],
    workflow: "collect-deliverable",
    workflowDescription:
      "Starter evidence collector for Human Deliverable claims — runs immediate artifact triage or records explicit human review verdicts with cost and reliability error bars.",
  },
  {
    id: "starter-delayed-outcome",
    name: "Delayed Outcome / Drift",
    description:
      "Durable post-deploy and post-merge outcome tracking across +24h and +7d observation windows to detect regressions and behavioral drift.",
    claim_type: "delayed_outcome",
    subject_kinds: ["StrutWorkflow", "StrutApp", "Concept", "node"],
    default_impact_tier: "high",
    budget_ratio: DEFAULT_BUDGET_RATIO,
    collection_stages: [
      {
        stage: "day-1-outcome",
        evidence_kind: "delayed_derived",
        trigger: "delayed",
        delay_hours: 24,
        window_hours: 24,
        estimated_cost_usd: 0.01,
        reliability_error_bar: 0.1,
        min_impact_usd: 10,
      },
      {
        stage: "day-7-drift",
        evidence_kind: "delayed_derived",
        trigger: "delayed",
        delay_hours: 168,
        window_hours: 168,
        estimated_cost_usd: 0.02,
        reliability_error_bar: 0.12,
        min_impact_usd: 50,
      },
    ],
    workflow: "collect-delayed-outcome",
    workflowDescription:
      "Starter evidence collector for Delayed Outcome / Drift claims — evaluates post-deploy or windowed telemetry (+24h / +7d) via graph query, HTTP health endpoint, or observation summary and emits delayed_derived evidence.",
  },
];

export interface SeededCollectorWorkflow {
  name: string;
  version: string;
  changed: boolean;
}

export interface SeededClaimTemplateOutcome {
  id: string;
  name: string;
  claim_type: ClaimType;
  workflow: string;
  workflowVersion?: string;
  workflowChanged?: boolean;
  templateRefId?: string;
  workflowRefId?: string;
  edgeCreated?: boolean;
  action: "seeded" | "skipped" | "error";
  error?: string;
}

/** Read a shipped starter collector workflow's YAML source from disk. */
export async function readCollectorWorkflowYaml(workflowName: string): Promise<string> {
  return readFile(new URL(`./workflows/collectors/${workflowName}.yaml`, import.meta.url), "utf-8");
}

/**
 * Seed the six starter collector StrutWorkflows by content hash.
 * A broken file logs a warning and never fails server boot.
 */
export async function seedClaimTemplateWorkflows(
  workspace: WorkspaceStore,
  templates: readonly StarterClaimTemplate[] = STARTER_CLAIM_TEMPLATES,
): Promise<SeededCollectorWorkflow[]> {
  const out: SeededCollectorWorkflow[] = [];
  const seen = new Set<string>();
  for (const tpl of templates) {
    if (seen.has(tpl.workflow)) continue;
    seen.add(tpl.workflow);
    try {
      const yamlText = await readCollectorWorkflowYaml(tpl.workflow);
      const r = await workspace.publishWorkflowByContent(
        tpl.workflow,
        yamlText,
        tpl.workflowDescription,
        CLAIM_TEMPLATE_CATEGORY,
        undefined,
        { source: "seed" },
      );
      out.push({ name: tpl.workflow, ...r });
    } catch (err) {
      console.warn(
        `[claim-templates] could not seed collector workflow "${tpl.workflow}":`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return out;
}

/**
 * Seed the six starter ClaimTemplate nodes in the Epistemic domain, publish
 * their versioned collector StrutWorkflows, and link each template via
 * `ClaimTemplate -[:USES_WORKFLOW]-> StrutWorkflow`.
 */
export async function seedClaimTemplates(
  workspace: WorkspaceStore,
  graph: GraphBackend,
  templates: readonly StarterClaimTemplate[] = STARTER_CLAIM_TEMPLATES,
): Promise<SeededClaimTemplateOutcome[]> {
  const seededWorkflows = await seedClaimTemplateWorkflows(workspace, templates);
  const wfByName = new Map(seededWorkflows.map((w) => [w.name, w]));

  if (!(await graph.schemas.schema(CLAIM_TEMPLATE_TYPE))) {
    console.warn(`[claim-templates] "${CLAIM_TEMPLATE_TYPE}" schema not registered; skipping starter template seeding`);
    return templates.map((tpl) => ({
      id: tpl.id,
      name: tpl.name,
      claim_type: tpl.claim_type,
      workflow: tpl.workflow,
      action: "skipped",
    }));
  }

  const out: SeededClaimTemplateOutcome[] = [];
  const d = graph.dialect;

  for (const tpl of templates) {
    try {
      const validated = claimTemplateNodeSchema.parse({
        id: tpl.id,
        name: tpl.name,
        description: tpl.description,
        claim_type: tpl.claim_type,
        subject_kinds: [...tpl.subject_kinds],
        default_impact_tier: tpl.default_impact_tier,
        budget_ratio: tpl.budget_ratio,
        collection_stages: [...tpl.collection_stages],
        tinker_enabled: false,
        publisher: CLAIM_TEMPLATE_PUBLISHER,
      });

      // Never overwrite a live ClaimTemplate created by another publisher.
      const existing = await graph.query(
        `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns", id: "$id" })} WHERE ${d.live("t")} RETURN t.ref_id AS ref_id, t.publisher AS publisher LIMIT 1`,
        { ns: graph.namespace, id: validated.id },
      );
      const existingPublisher = existing[0]?.["publisher"];
      if (typeof existingPublisher === "string" && existingPublisher !== "" && existingPublisher !== CLAIM_TEMPLATE_PUBLISHER) {
        out.push({
          id: tpl.id,
          name: tpl.name,
          claim_type: tpl.claim_type,
          workflow: tpl.workflow,
          templateRefId: existing[0]?.["ref_id"] as string | undefined,
          action: "skipped",
        });
        continue;
      }

      const written = await graph.nodes.write(
        {
          type: CLAIM_TEMPLATE_TYPE,
          data: {
            id: validated.id,
            name: validated.name,
            description: validated.description,
            claim_type: validated.claim_type,
            subject_kinds: JSON.stringify(validated.subject_kinds ?? []),
            default_impact_tier: validated.default_impact_tier,
            budget_ratio: validated.budget_ratio,
            collection_stages: JSON.stringify(validated.collection_stages),
            tinker_enabled: validated.tinker_enabled,
            publisher: validated.publisher,
          },
        },
        "upsert",
      );

      const wfRows = await graph.query(
        `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns", name: "$name" })} WHERE ${d.live("w")} RETURN w.ref_id AS ref_id LIMIT 1`,
        { ns: graph.namespace, name: tpl.workflow },
      );
      const wfRefId = wfRows[0]?.["ref_id"] as string | undefined;
      let edgeCreated = false;
      if (wfRefId) {
        const edge = await graph.edges.write({
          edge: "USES_WORKFLOW",
          source_ref_id: written.ref_id,
          target_ref_id: wfRefId,
        });
        edgeCreated = edge.created;
      }

      const wfInfo = wfByName.get(tpl.workflow);
      out.push({
        id: tpl.id,
        name: tpl.name,
        claim_type: tpl.claim_type,
        workflow: tpl.workflow,
        ...(wfInfo ? { workflowVersion: wfInfo.version, workflowChanged: wfInfo.changed } : {}),
        templateRefId: written.ref_id,
        ...(wfRefId ? { workflowRefId: wfRefId } : {}),
        edgeCreated,
        action: "seeded",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[claim-templates] could not seed template "${tpl.id}":`, msg);
      out.push({
        id: tpl.id,
        name: tpl.name,
        claim_type: tpl.claim_type,
        workflow: tpl.workflow,
        action: "error",
        error: msg,
      });
    }
  }

  return out;
}
