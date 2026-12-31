/**
 * `GraphWorkspaceStore` — the graph-backed `WorkspaceStore`
 * (plans/generic-storage.md §7) over any `GraphBackend`: Neo4j (the swarm's
 * jarvis graph) or a LadybugDB file (plans/ladybug-backend.md). Workflows,
 * versions, steps, and step versions are nodes of strut's own types
 * (`StrutWorkflow`, `StrutWorkflowVersion`, `StrutStep`, `StrutStepVersion` —
 * the registry in `strut-schemas.ts`), linked by `VERSION_OF`,
 * `ACTIVE_VERSION`, `USES_STEP`, and `DEPENDS_ON` edges, and to the job and
 * the person who published a version by `PUBLISHED`. Every write goes
 * through the shared node/edge writers; every read is one of a dozen
 * pattern-level statements written with the backend's dialect helpers
 * (`engine.ts`), so one class serves both engines. The two list reads are
 * two statements each (the parents, then every live version with the
 * `VERSION_OF` target it belongs to), joined and ordered in TS.
 *
 * Semantics mirror `FileWorkspaceStore` (the conformance suite in
 * `src/test-util/workspace-conformance.ts` is the contract), with one
 * deliberate difference: versions are CONTENT-ADDRESSED. A version node is
 * keyed by `(name, content_hash)`, and the user-facing `v1`/`v2` label is a
 * property on it. Publishing content that already exists under another
 * label re-labels that version instead of duplicating it. Node keys are
 * the HEX of the exact name (`exact_key` in strut-schemas.ts), so `pod/test`
 * and `pod_test` are two nodes; every lookup here matches on the name
 * attribute (`name` / `step_type`), never on the key.
 *
 * Custom step code is executable, so the store also materializes every
 * active custom step into a scratch directory (`materializeCustomSteps`) for
 * the module loader; the graph stays the record.
 *
 * Deleting a workflow or step soft-deletes its nodes (`deletion.ts`: they
 * stay, stamped `deleted_at`) and hard-deletes their edges. A re-publish
 * under the same name restores the nodes and writes back the edges the store
 * reads (`VERSION_OF`, `ACTIVE_VERSION`, the version's own `USES_STEP` /
 * `DEPENDS_ON`); edges other nodes had to it (another version's `USES_STEP`
 * or `DEPENDS_ON`, a claim's `ABOUT`) do not come back.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { ensureEsmScope, materializePinnedStep, pinnedStepFileOf } from "../workspace.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import type { Automation } from "../automations.js";
import type { Flow, StepRegistry } from "../core.js";
import {
  assertValidWorkflowYaml,
  flowFromYaml,
  renderWorkflowYaml,
  validateStepName,
  validateWorkflowName,
  provenance,
  knownContent,
  upstreamFor,
  fromPackage,
  refuseUnderInstalledPackage,
  UNKNOWN_BUILDER_MODEL,
  type OpenPackages,
  appListEntry,
  appRecord,
  newestVersion,
  newRelease,
  type AppListEntry,
  type AppLock,
  type AppMetadata,
  type AppRelease,
  type AppRecord,
  type AppVersionInfo,
  type PublishAppOptions,
  type PublishByContentOptions,
  type PublishedBy,
  type PublishOptions,
  type VersionSource,
  type WorkflowBuildMetrics,
  type WorkflowVersionInfo,
  type WorkflowContent,
  type StepInfo,
  type StepListEntry,
  type StepVersionsResult,
  type Upstream,
  type WorkflowListEntry,
  type WorkflowMetadata,
  type WorkspaceStore,
} from "../workspace.js";
import type { TokenUsage } from "../pricing.js";
import type { AppManifest } from "../apps/manifest.js";
import { appVersionDir, validateAppName } from "../apps/files.js";
import { readStepSourceFromDisk, type StepSource, type StepSources } from "../steps/registry.js";
import { contentHash, nextVersionLabel } from "../version.js";
import { parseStepRef } from "../step-ref.js";
import { eraseAppUsage } from "../usage.js";
import type { GraphBackend } from "./backend.js";
import { WORKFLOW_USAGE_FIELDS } from "./strut-schemas.js";
import { writeAnew } from "./write-anew.js";
import { jobNodeRef, personNode, type JobReader } from "./projector.js";
import type { PeopleReader } from "../people.js";

export interface GraphWorkspaceStoreOptions {
  /** Where active custom steps are written for the module loader. Default:
   *  a per-(uri, namespace) dir under the OS temp dir. */
  materializeDir?: string;
  /** Where app versions' files live — `<dataDir>/apps` (plans/apps.md §1.3;
   *  `materializeAppVersion` names a directory under it). Default: a
   *  per-(uri, namespace) dir under the OS temp dir. */
  appsDir?: string;
}

interface BuilderMetricCols {
  builder_model?: string;
  builder_reasoning?: string;
  builder_cost_usd?: number;
  builder_input_tokens?: number;
  builder_cache_read_tokens?: number;
  builder_cache_write_tokens?: number;
  builder_output_tokens?: number;
  builder_total_tokens?: number;
}

const BUILDER_METRIC_FIELDS = [
  "builder_model",
  "builder_reasoning",
  "builder_cost_usd",
  "builder_input_tokens",
  "builder_cache_read_tokens",
  "builder_cache_write_tokens",
  "builder_output_tokens",
  "builder_total_tokens",
] as const;

interface WorkflowRow extends BuilderMetricCols {
  ref_id: string;
  name: string;
  description?: string;
  category?: string;
  publisher?: string;
  active_version?: string;
  /** JSON-encoded `Automation[]` (plans/automations.md §2). */
  automations?: string;
  /** The owning actor and per-run cap (plans/mothership-cost-control.md). */
  owner?: string;
  max_run_cost_usd?: number;
  disabled?: boolean;
  /** The run counts the projector writes (`refreshWorkflowUsage`). */
  usage_count?: number;
  usage_count_30d?: number;
  success_count?: number;
  error_count?: number;
  last_run_at?: number;
  last_run_status?: string;
}

/** A workflow row's automations; a blob that fails to parse reads as none. */
function automationsOf(w: WorkflowRow): Automation[] {
  if (!w.automations) return [];
  try {
    const list: unknown = JSON.parse(w.automations);
    return Array.isArray(list) ? (list as Automation[]) : [];
  } catch {
    return [];
  }
}

interface VersionRow extends BuilderMetricCols {
  ref_id: string;
  name: string;
  content_hash: string;
  version_label: string;
  description?: string;
  published_at: number; // epoch seconds
  /** The row's creation, epoch ms (core). */
  created_at?: number;
  source: string;
  publisher?: string;
  /** `WorkflowVersionInfo.source` — `source` is the YAML here. */
  version_source?: VersionSource;
  actor?: string;
  job?: string;
  run_id?: string;
  /** JSON `Upstream`. */
  upstream?: string;
}

interface StepRow {
  ref_id: string;
  step_type: string;
  tier?: StepSource;
  description?: string;
  publisher?: string;
  active_version?: string;
}

interface StepVersionRow {
  ref_id: string;
  step_type: string;
  content_hash: string;
  version_label: string;
  description?: string;
  published_at: number;
  created_at?: number;
  source: string;
  publisher?: string;
  version_source?: VersionSource;
  actor?: string;
  job?: string;
  run_id?: string;
  /** JSON `Upstream`. */
  upstream?: string;
}

interface AppRow {
  ref_id: string;
  name: string;
  title?: string;
  description?: string;
  publisher?: string;
  owner?: string;
  pinned?: boolean;
  active_version?: string;
  /** The live release's id (`AppMetadata.live`). */
  live?: string;
  /** JSON `AppRelease[]`. */
  releases?: string;
  /** `AppMetadata.usageWeek`. */
  usage_week?: string;
}

interface AppVersionRow {
  ref_id: string;
  name: string;
  content_hash: string;
  version_label: string;
  published_at: number;
  created_at?: number;
  /** JSON `AppManifest`. */
  manifest?: string;
  publisher?: string;
  version_source?: VersionSource;
  actor?: string;
  job?: string;
  run_id?: string;
  /** JSON `Upstream`. */
  upstream?: string;
  summary?: string;
}

const APP_FIELDS = ["ref_id", "name", "title", "description", "publisher", "owner", "pinned", "active_version", "live", "releases", "usage_week"] as const;
const APP_VERSION_FIELDS = ["ref_id", "name", "content_hash", "version_label", "published_at", "manifest", "publisher", "version_source", "actor", "job", "run_id", "upstream", "summary", "created_at"] as const;

/** A JSON attribute, or undefined when absent or unreadable. */
function parseJson<T>(text: string | undefined): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

const WORKFLOW_FIELDS = ["ref_id", "name", "description", "category", "publisher", "active_version", ...BUILDER_METRIC_FIELDS, "automations", "owner", "max_run_cost_usd", "disabled", ...WORKFLOW_USAGE_FIELDS] as const;
const VERSION_FIELDS = ["ref_id", "name", "content_hash", "version_label", "description", "published_at", "source", "publisher", "version_source", "actor", "job", "run_id", ...BUILDER_METRIC_FIELDS, "upstream", "created_at"] as const;
const STEP_FIELDS = ["ref_id", "step_type", "tier", "description", "publisher", "active_version"] as const;
/** Predicate selecting custom-tier `StrutStep` nodes (including legacy nodes
 *  written before `tier` existed, whose `tier` is NULL). */
const CUSTOM_STEP = "(s.tier IS NULL OR s.tier = 'custom')";
/** The ledger stamp of the one-time step backfill (`backfillWorkflowSteps`),
 *  per namespace. */
const STEPS_BACKFILL_MIGRATION_ID = "strut_workflow_steps_backfill_v1";
/** The ledger stamp of the one-time builder-model backfill
 *  (`backfillWorkflowBuilderModels`), per namespace. */
const BUILDER_MODEL_BACKFILL_MIGRATION_ID = "strut_workflow_builder_model_backfill_v1";
const STEP_VERSION_FIELDS = ["ref_id", "step_type", "content_hash", "version_label", "description", "published_at", "source", "publisher", "version_source", "actor", "job", "run_id", "upstream", "created_at"] as const;
/** A version's fields for its metadata record: all but the source. */
const META_VERSION_FIELDS = VERSION_FIELDS.filter((f) => f !== "source");
const META_STEP_VERSION_FIELDS = STEP_VERSION_FIELDS.filter((f) => f !== "source");

const isoFromSeconds = (s: number | undefined): string =>
  new Date((s ?? 0) * 1000).toISOString();

/** Versions in publish order: `published_at` (seconds), then the row's
 *  `created_at` (ms), then the ref_id. */
const byCreation = <T extends { published_at: number; created_at?: number; ref_id: string }>(a: T, b: T) =>
  a.published_at - b.published_at || (a.created_at ?? 0) - (b.created_at ?? 0) || (a.ref_id < b.ref_id ? -1 : a.ref_id > b.ref_id ? 1 : 0);

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/** The fields a version row keeps of who and what published it: its door is
 *  `version_source` here, since a row's `source` is the code. */
type PublisherRow = Pick<VersionRow, "version_source" | "actor" | "job" | "run_id">;

/** `provenance`, as a version row's fields. */
function publisherRow(opts?: PublishOptions): PublisherRow {
  const { source: version_source, actor, job, runId: run_id } = provenance(opts);
  return { version_source, actor, job, run_id };
}

/** A row's publisher fields, as a version's info names them. */
function publisherInfo(v: PublisherRow): Pick<WorkflowVersionInfo, "source" | "actor" | "job" | "runId"> {
  return {
    ...(v.version_source ? { source: v.version_source } : {}),
    ...(v.actor ? { actor: v.actor } : {}),
    ...(v.job ? { job: v.job } : {}),
    ...(v.run_id ? { runId: v.run_id } : {}),
  };
}

/** Build-cost and token-usage columns from a `WorkflowBuildMetrics` or `PublishOptions`. */
function builderUsageColsOf(costUsd?: number, usage?: TokenUsage): Omit<BuilderMetricCols, "builder_model" | "builder_reasoning"> {
  return {
    ...(costUsd !== undefined && Number.isFinite(costUsd) ? { builder_cost_usd: costUsd } : {}),
    ...(usage
      ? {
          builder_input_tokens: usage.inputTokens,
          builder_cache_read_tokens: usage.cacheReadTokens,
          builder_cache_write_tokens: usage.cacheWriteTokens,
          builder_output_tokens: usage.outputTokens,
          builder_total_tokens: usage.totalTokens,
        }
      : {}),
  };
}

function builderMetricColsOf(opts?: PublishOptions): BuilderMetricCols {
  return {
    ...(opts?.builderModel ? { builder_model: opts.builderModel } : {}),
    ...(opts?.builderReasoning ? { builder_reasoning: opts.builderReasoning } : {}),
    ...builderUsageColsOf(opts?.builderCostUsd, opts?.builderUsage),
  };
}

/** Pick all `BuilderMetricCols` (defined or undefined) so `activate` mirrors or clears them cleanly. */
function pickBuilderCols(r: BuilderMetricCols | undefined): BuilderMetricCols {
  return {
    builder_model: r?.builder_model,
    builder_reasoning: r?.builder_reasoning,
    builder_cost_usd: r?.builder_cost_usd != null ? Number(r.builder_cost_usd) : undefined,
    builder_input_tokens: r?.builder_input_tokens != null ? Number(r.builder_input_tokens) : undefined,
    builder_cache_read_tokens: r?.builder_cache_read_tokens != null ? Number(r.builder_cache_read_tokens) : undefined,
    builder_cache_write_tokens: r?.builder_cache_write_tokens != null ? Number(r.builder_cache_write_tokens) : undefined,
    builder_output_tokens: r?.builder_output_tokens != null ? Number(r.builder_output_tokens) : undefined,
    builder_total_tokens: r?.builder_total_tokens != null ? Number(r.builder_total_tokens) : undefined,
  };
}

function builderUsageOf(r: BuilderMetricCols): TokenUsage | undefined {
  if (
    r.builder_input_tokens == null &&
    r.builder_cache_read_tokens == null &&
    r.builder_cache_write_tokens == null &&
    r.builder_output_tokens == null &&
    r.builder_total_tokens == null
  ) {
    return undefined;
  }
  const inputTokens = Number(r.builder_input_tokens ?? 0);
  const cacheReadTokens = Number(r.builder_cache_read_tokens ?? 0);
  const cacheWriteTokens = Number(r.builder_cache_write_tokens ?? 0);
  const outputTokens = Number(r.builder_output_tokens ?? 0);
  const totalTokens = r.builder_total_tokens != null ? Number(r.builder_total_tokens) : inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens };
}

/** A workflow/version row's builder fields, as `WorkflowVersionInfo` / `WorkflowListEntry` name them. */
function builderMetricsInfo(
  r: BuilderMetricCols | undefined,
): Pick<WorkflowVersionInfo, "builderModel" | "builderReasoning" | "builderCostUsd" | "builderUsage"> {
  if (!r) return {};
  const usage = builderUsageOf(r);
  return {
    ...(r.builder_model ? { builderModel: r.builder_model } : {}),
    ...(r.builder_reasoning ? { builderReasoning: r.builder_reasoning } : {}),
    ...(r.builder_cost_usd != null ? { builderCostUsd: Number(r.builder_cost_usd) } : {}),
    ...(usage ? { builderUsage: usage } : {}),
  };
}

/** A version's entry in its metadata record (workflow or step). */
function versionInfo(v: VersionRow | StepVersionRow) {
  const upstream = parseJson<Upstream>(v.upstream);
  return {
    createdAt: isoFromSeconds(v.published_at),
    ...(v.description !== undefined ? { description: v.description } : {}),
    hash: v.content_hash,
    ...publisherInfo(v),
    ...("step_type" in v ? {} : builderMetricsInfo(v)),
    ...(upstream ? { upstream } : {}),
  };
}

/** A workflow's metadata record from its row and its versions (in publish order). */
function workflowMetadata(w: WorkflowRow, versions: VersionRow[]): WorkflowMetadata {
  const active = versions.find((v) => v.content_hash === w.active_version);
  const meta: WorkflowMetadata = { active: active?.version_label ?? "", versions: {} };
  for (const v of versions) meta.versions[v.version_label] = versionInfo(v);
  if (w.category) meta.category = w.category;
  if (w.publisher) meta.publisher = w.publisher;
  if (w.owner) meta.owner = w.owner;
  if (w.max_run_cost_usd != null) meta.maxRunCostUsd = Number(w.max_run_cost_usd);
  if (w.disabled) meta.disabled = true;
  if (automationsOf(w).length) meta.automations = automationsOf(w);
  return meta;
}

/** A custom step's record from its row and its versions (in publish order). */
function stepInfo(s: StepRow, versions: StepVersionRow[]): StepInfo {
  const out: StepInfo = { active: "", versions: {}, ...(s.publisher ? { publisher: s.publisher } : {}) };
  for (const v of versions) {
    out.versions[v.version_label] = versionInfo(v);
    if (v.content_hash === s.active_version) out.active = v.version_label;
  }
  return out;
}

/** Drop undefined/null values so the writer sees only real attributes. */
function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/** A patch that makes a node's attributes equal `desired` for the given
 *  keys: set the defined ones, remove the ones now undefined. */
function patchFor(
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
): { set: Record<string, unknown>; remove: string[] } | null {
  const set: Record<string, unknown> = {};
  const remove: string[] = [];
  for (const [k, v] of Object.entries(desired)) {
    if (v === undefined || v === null || v === "") {
      if (current[k] !== undefined && current[k] !== null) remove.push(k);
    } else if (current[k] !== v) {
      set[k] = v;
    }
  }
  return Object.keys(set).length || remove.length ? { set, remove } : null;
}

/** One step object of a workflow (`collectStepRefs`). */
interface StepRefAt {
  /** The bare step type (`parseStepRef`): a pinned `type@vN` is `type`. */
  type: string;
  /** A pinned reference's version. */
  version?: string;
  config: Record<string, unknown>;
  id: string;
  /** The ids from the top-level step down to this one, dot-joined. */
  path: string;
  /** The path of the step it is nested in; none for a top-level step. */
  parent?: string;
  depends?: unknown;
  when?: unknown;
}

/** Every `{ id, type, config }` step object in a parsed workflow, at any
 *  depth (loop/foreach bodies and `options.onError` nest steps inside a
 *  step), in document order. */
function collectStepRefs(node: unknown, out: StepRefAt[] = [], parent?: string): StepRefAt[] {
  if (Array.isArray(node)) {
    for (const x of node) collectStepRefs(x, out, parent);
  } else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    let within = parent;
    if (typeof o["type"] === "string" && typeof o["id"] === "string") {
      const ref = parseStepRef(o["type"]);
      within = parent ? `${parent}.${o["id"]}` : o["id"];
      out.push({
        type: ref.type,
        ...(ref.version ? { version: ref.version } : {}),
        config: (o["config"] as Record<string, unknown>) ?? {},
        id: o["id"],
        path: within,
        ...(parent ? { parent } : {}),
        depends: o["depends"],
        when: o["when"],
      });
    }
    for (const v of Object.values(o)) if (v && typeof v === "object") collectStepRefs(v, out, within);
  }
  return out;
}

export class GraphWorkspaceStore implements WorkspaceStore {
  private readonly ns: string;
  private openPackages?: OpenPackages;

  setOpenPackages(check: OpenPackages): void {
    this.openPackages = check;
  }
  /** Where the nodes a version's `PUBLISHED` links start from are read
   *  (createStrut sets it: both are made after the workspace is). Until then
   *  no version is linked: an import from files (fs-import.ts) runs before,
   *  and a file does not say whose name nobody had verified. */
  private publishers?: { jobs?: () => JobReader | undefined; people?: PeopleReader };

  setPublishers(readers: { jobs?: () => JobReader | undefined; people?: PeopleReader }): void {
    this.publishers = readers;
  }
  private readonly materializeDir: string;
  private readonly appsDir: string;

  constructor(
    private readonly backend: GraphBackend,
    opts: GraphWorkspaceStoreOptions = {},
  ) {
    this.ns = backend.namespace;
    const where = backend.kind === "neo4j" ? `${backend.cfg.uri}|${backend.cfg.database ?? ""}` : backend.cfg.path;
    const stamp = createHash("sha256").update(`${where}|${this.ns}`).digest("hex").slice(0, 16);
    this.materializeDir = opts.materializeDir ?? join(tmpdir(), "strut-graph-steps", stamp);
    this.appsDir = opts.appsDir ?? join(tmpdir(), "strut-graph-apps", stamp);
  }

  /** `WorkspaceStore.graph` — what turns the claims layer on. */
  get graph(): GraphBackend {
    return this.backend;
  }

  private get d() {
    return this.backend.dialect;
  }

  /** A projected row with its null fields dropped, as Neo4j's `properties()`
   *  and the Ladybug handle both report an absent property. */
  private async rows<T>(cypher: string, params: Record<string, unknown>, column = "p"): Promise<T[]> {
    return (await this.backend.query(cypher, params)).map((r) => compact(r[column] as Record<string, unknown>) as T);
  }

  // ── Reads: workflows ───────────────────────────────────────────────────

  private async workflowRow(name: string): Promise<WorkflowRow | null> {
    const d = this.d;
    const rows = await this.rows<WorkflowRow>(
      `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns", name: "$name" })} WHERE ${d.live("w")}
       RETURN ${d.project("w", WORKFLOW_FIELDS)} AS p LIMIT 1`,
      { ns: this.ns, name },
    );
    return rows[0] ?? null;
  }

  private async versionRows(name: string): Promise<VersionRow[]> {
    const d = this.d;
    const rows = await this.rows<VersionRow>(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$name" })} WHERE ${d.live("v")}
       RETURN ${d.project("v", VERSION_FIELDS)} AS p`,
      { ns: this.ns, name },
    );
    return rows.sort(byCreation);
  }

  async listWorkflows(): Promise<WorkflowListEntry[]> {
    const d = this.d;
    const workflows = await this.rows<WorkflowRow>(
      `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })} WHERE ${d.live("w")} RETURN ${d.project("w", WORKFLOW_FIELDS)} AS p`,
      { ns: this.ns },
    );
    // Every live version with the workflow it belongs to, joined here: an
    // OPTIONAL MATCH + collect is a Ladybug bug (plans/ladybug-backend.md §2).
    const versionRows = await this.backend.query(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })}-[:VERSION_OF]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("v")} AND ${d.live("w")}
       RETURN w.ref_id AS wf, ${d.project("v", VERSION_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const byWorkflow = new Map<string, VersionRow[]>();
    for (const r of versionRows) {
      const list = byWorkflow.get(String(r["wf"])) ?? [];
      list.push(compact(r["p"] as Record<string, unknown>) as unknown as VersionRow);
      byWorkflow.set(String(r["wf"]), list);
    }
    const out: WorkflowListEntry[] = [];
    for (const w of workflows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const versions = (byWorkflow.get(w.ref_id) ?? []).filter((v) => v.version_label).sort(byCreation);
      const active = versions.find((v) => v.content_hash === w.active_version);
      const packageCap = parseJson<Upstream>(active?.upstream)?.maxRunCostUsd;
      out.push({
        name: w.name,
        activeVersion: active?.version_label ?? "",
        versions: versions.map((v) => v.version_label),
        description: active?.description,
        ...(w.category ? { category: w.category } : {}),
        ...(w.publisher ? { publisher: w.publisher } : {}),
        ...(active?.version_source ? { activeSource: active.version_source } : {}),
        ...builderMetricsInfo(active),
        ...(w.owner ? { owner: w.owner } : {}),
        ...(w.max_run_cost_usd != null ? { maxRunCostUsd: Number(w.max_run_cost_usd) } : {}),
        ...(packageCap != null ? { packageMaxRunCostUsd: packageCap } : {}),
        ...(w.disabled ? { disabled: true } : {}),
        ...(automationsOf(w).length ? { automations: automationsOf(w) } : {}),
      });
    }
    return out;
  }

  async getWorkflowMetadata(name: string): Promise<WorkflowMetadata | null> {
    const w = await this.workflowRow(name);
    return w ? workflowMetadata(w, await this.versionRows(name)) : null;
  }

  async listWorkflowMetadata(): Promise<Record<string, WorkflowMetadata>> {
    const d = this.d;
    const workflows = await this.rows<WorkflowRow>(
      `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })} WHERE ${d.live("w")} RETURN ${d.project("w", WORKFLOW_FIELDS)} AS p`,
      { ns: this.ns },
    );
    // Every live version of the namespace in one read, matched by name as
    // `versionRows` matches them; never the source, which metadata leaves out.
    const versions = await this.rows<VersionRow>(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })} WHERE ${d.live("v")}
       RETURN ${d.project("v", META_VERSION_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const byName = groupBy(versions, (v) => v.name);
    const out: Record<string, WorkflowMetadata> = {};
    for (const w of workflows) out[w.name] ??= workflowMetadata(w, (byName.get(w.name) ?? []).sort(byCreation));
    return out;
  }

  private async versionByLabel(name: string, label: string): Promise<VersionRow | null> {
    return (await this.versionRows(name)).find((v) => v.version_label === label) ?? null;
  }

  private async activeVersion(name: string): Promise<VersionRow> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const v = (await this.versionRows(name)).find((x) => x.content_hash === w.active_version);
    if (!v) throw new Error(`Workflow "${name}" has no active version`);
    return v;
  }

  async getWorkflow(name: string): Promise<Flow> {
    const v = await this.activeVersion(name);
    return flowFromYaml(name, v.version_label, v.source);
  }

  async getWorkflowVersion(name: string, version: string): Promise<Flow> {
    return flowFromYaml(name, version, await this.getWorkflowSource(name, version));
  }

  async getWorkflowSource(name: string, version: string): Promise<string> {
    const v = await this.versionByLabel(name, version);
    if (!v) throw new Error(`Version "${version}" of workflow "${name}" not found`);
    return v.source;
  }

  async listWorkflowSources(): Promise<Record<string, { version: string; yaml: string }>> {
    const d = this.d;
    const rows = await this.backend.query(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })}-[:VERSION_OF]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("v")} AND ${d.live("w")} AND v.content_hash = w.active_version
       RETURN w.name AS name, v.version_label AS version, v.source AS yaml`,
      { ns: this.ns },
    );
    const out: Record<string, { version: string; yaml: string }> = {};
    for (const r of rows) if (typeof r["yaml"] === "string") out[String(r["name"])] = { version: String(r["version"]), yaml: r["yaml"] };
    return out;
  }

  async getWorkflowHash(name: string, version?: string): Promise<string | null> {
    try {
      const v = version ? await this.versionByLabel(name, version) : await this.activeVersion(name);
      return v?.content_hash ?? null;
    } catch {
      return null;
    }
  }

  // ── Writes: workflows ──────────────────────────────────────────────────

  async createWorkflow(
    name: string,
    content: WorkflowContent | string,
    description?: string,
    category?: string,
    publisher?: string,
    opts?: PublishOptions,
  ): Promise<{ name: string; version: string }> {
    let finalName = name;
    let n = 2;
    while (await this.workflowRow(finalName)) finalName = `${name}-${n++}`;
    let resolvedContent = content;
    if (finalName !== name && typeof content === "string") {
      const parsed = yaml.load(content) as any;
      if (parsed && typeof parsed === "object") {
        parsed.name = finalName;
        resolvedContent = yaml.dump(parsed, { lineWidth: 120, noRefs: true });
      }
    }
    await this.publishWorkflow(finalName, "v1", resolvedContent, description, category, publisher, opts);
    return { name: finalName, version: "v1" };
  }

  async publishWorkflow(
    name: string,
    version: string,
    content: WorkflowContent | string,
    description?: string,
    category?: string,
    publisher?: string,
    opts?: PublishOptions,
  ): Promise<void> {
    const yamlStr = renderWorkflowYaml(name, content);
    assertValidWorkflowYaml(yamlStr);
    await this.writeVersion(name, version, yamlStr, description, category, publisher, opts);
  }

  /** The one write path behind publish/publishByContent/setParam: ensure the
   *  version node exists (creating, restoring, or re-labeling it), then
   *  point the workflow at it — unless `opts.activate` is false and the
   *  workflow has an active version to keep. */
  private async writeVersion(
    name: string,
    label: string,
    yamlStr: string,
    description: string | undefined,
    category: string | undefined,
    publisher: string | undefined,
    opts?: PublishByContentOptions,
  ): Promise<VersionRow> {
    validateWorkflowName(name);
    const hash = contentHash(yamlStr);
    const { nodes } = this.backend;
    const w = await this.workflowRow(name);
    if (!w) await refuseUnderInstalledPackage("workflow", name, opts, (prefix) => this.installedUnder(prefix), this.openPackages);
    const versions = await this.versionRows(name);
    const upstream = upstreamFor(opts, parseJson<Upstream>(versions.find((v) => v.content_hash === w?.active_version)?.upstream));
    const existing = versions.find((v) => v.content_hash === hash);
    let versionRef: string;
    if (existing) {
      // Content-addressed: same content under a new label re-labels, and is
      // still its first publish's.
      const source = knownContent({ source: existing.version_source, actor: existing.actor }, opts)?.source;
      const patch = patchFor(existing as unknown as Record<string, unknown>, {
        version_label: label,
        ...(description !== undefined ? { description } : {}),
        ...(source ? { version_source: source } : {}),
        upstream: upstream ? JSON.stringify(upstream) : undefined,
      });
      if (patch) await nodes.update(existing.ref_id, patch);
      versionRef = existing.ref_id;
    } else {
      const parsed = (yaml.load(yamlStr) as Record<string, unknown> | null) ?? {};
      versionRef = await this.writeVersionNode("StrutWorkflowVersion", opts, {
        name,
        content_hash: hash,
        version_label: label,
        description,
        source: yamlStr,
        params_json: parsed["params"] != null ? JSON.stringify(parsed["params"]) : undefined,
        publisher,
        ...builderMetricColsOf(opts),
        upstream: upstream ? JSON.stringify(upstream) : undefined,
      });
    }
    const builderCols = existing ? pickBuilderCols(existing) : pickBuilderCols(builderMetricColsOf(opts));
    await this.activate(name, { ref_id: versionRef, hash, description, ...builderCols }, category, publisher, !w || opts?.activate !== false);
    await this.linkVersionDeps(versionRef, yamlStr);
    await this.writeVersionSteps(versionRef, name, hash, yamlStr);
    if (!existing) await this.linkPublishers(versionRef, opts);
    return (await this.versionRows(name)).find((v) => v.ref_id === versionRef)!;
  }

  /** Point the workflow node (creating it if needed) at a version: mirror the
   *  version's description and builder metrics onto the workflow, swap the ACTIVE_VERSION edge.
   *  With `move` false the version only joins the workflow (VERSION_OF), and
   *  the pointer and description stay. */
  private async activate(
    name: string,
    version: { ref_id: string; hash: string; description: string | undefined } & BuilderMetricCols,
    category?: string,
    publisher?: string,
    move = true,
  ): Promise<void> {
    const { nodes, edges } = this.backend;
    const w = await this.workflowRow(name);
    const builderCols = pickBuilderCols(version);
    let wfRef: string;
    if (!w) {
      const r = await nodes.write({
        type: "StrutWorkflow",
        data: compact({ name, description: version.description, category, publisher, active_version: version.hash, ...builderCols }),
      });
      wfRef = r.ref_id;
    } else {
      wfRef = w.ref_id;
      const desired: Record<string, unknown> = move
        ? { active_version: version.hash, description: version.description, ...builderCols }
        : {};
      if (category !== undefined) desired["category"] = category;
      if (publisher !== undefined) desired["publisher"] = publisher;
      const patch = patchFor(w as unknown as Record<string, unknown>, desired);
      if (patch) await nodes.update(wfRef, patch);
    }
    await edges.write({ edge: "VERSION_OF", source_ref_id: version.ref_id, target_ref_id: wfRef });
    if (w && !move) return;
    await this.swapActiveEdge("StrutWorkflow", wfRef, "StrutWorkflowVersion", version.ref_id);
  }

  /** The node of a version this publish makes, with who made it and when.
   *  Deleted content that is published again is new (`writeAnew`): nothing
   *  of who made the old one, or of its use, stays. */
  private async writeVersionNode(type: "StrutWorkflowVersion" | "StrutStepVersion" | "StrutAppVersion", opts: PublishOptions | undefined, fields: Record<string, unknown>): Promise<string> {
    const data = compact({ ...fields, published_at: opts?.publishedAt ?? new Date().toISOString(), ...publisherRow(opts) });
    return this.backend.tx(async (tx) => (await writeAnew(this.backend, type, data, ["PUBLISHED"], tx)).ref);
  }

  /** What a publish of a known version's content writes on it (`knownContent`). */
  private async writeKnown(row: { ref_id: string; version_source?: VersionSource; actor?: string; upstream?: string }, opts?: PublishOptions): Promise<void> {
    const next = knownContent({ source: row.version_source, actor: row.actor, upstream: parseJson<Upstream>(row.upstream) }, opts);
    if (!next) return;
    const patch = patchFor(row as unknown as Record<string, unknown>, {
      ...(next.source ? { version_source: next.source } : {}),
      ...(next.upstream ? { upstream: JSON.stringify(next.upstream) } : {}),
    });
    if (patch) await this.backend.nodes.update(row.ref_id, patch);
  }

  /** `PUBLISHED` → a version, from the job whose run made it and from the
   *  person who published it, when one is known (`unknownActor`): written
   *  with the version's own fields, which are the record, so a link that
   *  fails is a warning and the publish stands. The job's node is made from
   *  its record when no run of it has ended yet (`jobNodeRef`). */
  private async linkPublishers(versionRef: string, by: PublishedBy = {}): Promise<void> {
    const readers = this.publishers;
    if (!readers) return;
    const { job, actor } = by;
    const sources = [
      ...(job ? [() => jobNodeRef(this.backend, readers.jobs?.(), job)] : []),
      ...(actor && !by.unknownActor ? [() => personNode(this.backend, actor, readers.people)] : []),
    ];
    for (const source of sources) {
      try {
        const from = await source();
        if (from) await this.backend.edges.write({ edge: "PUBLISHED", source_ref_id: from, target_ref_id: versionRef });
      } catch (e) {
        console.warn(`[workspace] PUBLISHED not written: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** Point a workflow, step or app at one version: its other ACTIVE_VERSION
   *  edges deleted and this one written, in one write transaction. Through
   *  `tx`, not `query`: on a LadybugDB file `query` is the read connection,
   *  and a DELETE there fails while another write transaction is open — a
   *  run's end projection, after every run. */
  private async swapActiveEdge(sourceType: string, sourceRef: string, versionType: string, versionRef: string): Promise<void> {
    const d = this.d;
    await this.backend.tx(async (tx) => {
      await tx.run(
        `MATCH ${d.node("s", sourceType, { ref_id: "$s" })}-[r:ACTIVE_VERSION]->${d.node("v", versionType)} WHERE v.ref_id <> $v DELETE r`,
        { s: sourceRef, v: versionRef },
      );
      await this.backend.edges.write({ edge: "ACTIVE_VERSION", source_ref_id: sourceRef, target_ref_id: versionRef }, tx);
    });
  }

  /** USES_STEP → every step type the version references (core, lib and
   *  custom: one hop from a type to the versions that use it); DEPENDS_ON →
   *  every workflow its subflow steps call. Only targets that exist are
   *  linked (the graph pays off in "which workflows use step X"). */
  private async linkVersionDeps(versionRef: string, yamlStr: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = yaml.load(yamlStr);
    } catch {
      return;
    }
    const refs = collectStepRefs((parsed as Record<string, unknown> | null)?.["steps"]);
    const stepTypes = [...new Set(refs.filter((r) => r.type !== "subflow").map((r) => r.type))];
    const subflows = [
      ...new Set(refs.filter((r) => r.type === "subflow" && typeof r.config["workflow"] === "string").map((r) => r.config["workflow"] as string)),
    ];
    const inputs: Array<{ edge: string; source_ref_id: string; target_ref_id: string }> = [];
    const d = this.d;
    if (stepTypes.length) {
      const rows = await this.backend.query(
        `MATCH ${d.node("s", "StrutStep", { namespace: "$ns" })} WHERE s.step_type IN $types AND ${d.live("s")} RETURN s.ref_id AS ref_id`,
        { ns: this.ns, types: stepTypes },
      );
      for (const r of rows) inputs.push({ edge: "USES_STEP", source_ref_id: versionRef, target_ref_id: r["ref_id"] as string });
    }
    if (subflows.length) {
      const rows = await this.backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })} WHERE w.name IN $names AND ${d.live("w")} RETURN w.ref_id AS ref_id`,
        { ns: this.ns, names: subflows },
      );
      for (const r of rows) inputs.push({ edge: "DEPENDS_ON", source_ref_id: versionRef, target_ref_id: r["ref_id"] as string });
    }
    if (inputs.length) await this.backend.edges.writeMany(inputs);
  }

  /** A version's steps as `StrutWorkflowStep` nodes (`collectStepRefs`), and
   *  their edges: `FIRST_STEP` from the version to each top-level step that
   *  waits for none, `NEXT` from each step to every step that waits for it
   *  (its `depends`, or with none the top-level step before it), and
   *  `HAS_CHILD_STEP` to the steps nested in it; `STEP_TYPE` to the step
   *  type's node, where the graph has one. Keyed by workflow, content hash
   *  and path, so a publish of known content (or a restore) writes the same
   *  nodes and edges again. */
  private async writeVersionSteps(versionRef: string, workflowName: string, hash: string, yamlStr: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = yaml.load(yamlStr);
    } catch {
      return;
    }
    const seen = new Set<string>();
    const steps = collectStepRefs((parsed as Record<string, unknown> | null)?.["steps"]).filter((s) => !seen.has(s.path) && seen.add(s.path));
    if (!steps.length) return;
    const siblings = new Map<string | undefined, number>();
    const written = await this.backend.nodes.writeMany(
      steps.map((s) => {
        const step_index = siblings.get(s.parent) ?? 0;
        siblings.set(s.parent, step_index + 1);
        return {
          type: "StrutWorkflowStep",
          data: compact({
            workflow_name: workflowName,
            content_hash: hash,
            step_id: s.id,
            step_path: s.path,
            step_type: s.type,
            step_version: s.version,
            step_index,
            when_gate: typeof s.when === "boolean" ? s.when : undefined,
            parent_step_id: s.parent,
            config_json: JSON.stringify(s.config),
          }),
        };
      }),
      "upsert",
    );
    const ref = new Map(steps.map((s, i) => [s.path, written[i]!.ref_id]));
    const edges: Array<{ edge: string; source_ref_id: string; target_ref_id: string }> = [];
    const top = steps.filter((s) => !s.parent);
    top.forEach((s, i) => {
      const named = typeof s.depends === "string" ? [s.depends] : Array.isArray(s.depends) ? s.depends.filter((d): d is string => typeof d === "string") : undefined;
      const after = [...new Set((named ?? (i > 0 ? [top[i - 1]!.id] : [])).filter((d) => ref.has(d)))];
      if (!after.length) edges.push({ edge: "FIRST_STEP", source_ref_id: versionRef, target_ref_id: ref.get(s.path)! });
      for (const d of after) edges.push({ edge: "NEXT", source_ref_id: ref.get(d)!, target_ref_id: ref.get(s.path)! });
    });
    for (const s of steps) if (s.parent) edges.push({ edge: "HAS_CHILD_STEP", source_ref_id: ref.get(s.parent)!, target_ref_id: ref.get(s.path)! });
    const d = this.d;
    const types = await this.backend.query(
      `MATCH ${d.node("t", "StrutStep", { namespace: "$ns" })} WHERE t.step_type IN $types AND ${d.live("t")} RETURN t.step_type AS type, t.ref_id AS ref_id`,
      { ns: this.ns, types: [...new Set(steps.map((s) => s.type))] },
    );
    const typeRef = new Map(types.map((r) => [String(r["type"]), String(r["ref_id"])]));
    for (const s of steps) {
      const t = typeRef.get(s.type);
      if (t) edges.push({ edge: "STEP_TYPE", source_ref_id: ref.get(s.path)!, target_ref_id: t });
    }
    if (edges.length) await this.backend.edges.writeMany(edges);
  }

  async publishWorkflowByContent(
    name: string,
    yamlStr: string,
    description?: string,
    category?: string,
    publisher?: string,
    opts?: PublishByContentOptions,
  ): Promise<{ version: string; changed: boolean }> {
    const hash = contentHash(yamlStr);
    const w = await this.workflowRow(name);
    if (w) {
      if (category !== undefined && (w.category ?? undefined) !== category) {
        await this.setWorkflowCategory(name, category);
      }
      const match = (await this.versionRows(name)).find((v) => v.content_hash === hash);
      if (match) {
        await this.writeKnown(match, opts);
        if (w.active_version === hash || opts?.reactivateKnown === false || opts?.activate === false) {
          return { version: match.version_label, changed: false };
        }
        await this.setActiveVersion(name, match.version_label);
        return { version: match.version_label, changed: true };
      }
    }
    const next = nextVersionLabel((await this.versionRows(name)).map((v) => v.version_label));
    assertValidWorkflowYaml(yamlStr);
    await this.writeVersion(name, next, yamlStr, description, category, publisher, opts);
    return { version: next, changed: true };
  }

  async setWorkflowCategory(name: string, category: string | null): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const patch = patchFor(w as unknown as Record<string, unknown>, { category: category || undefined });
    if (patch) await this.backend.nodes.update(w.ref_id, patch);
  }

  async setWorkflowOwner(name: string, owner: string | null): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const patch = patchFor(w as unknown as Record<string, unknown>, { owner: owner || undefined });
    if (patch) await this.backend.nodes.update(w.ref_id, patch);
  }

  async setWorkflowRunCap(name: string, maxRunCostUsd: number | null): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const patch = patchFor(w as unknown as Record<string, unknown>, { max_run_cost_usd: maxRunCostUsd ?? undefined });
    if (patch) await this.backend.nodes.update(w.ref_id, patch);
  }

  async setWorkflowDisabled(name: string, disabled: boolean): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const patch = patchFor(w as unknown as Record<string, unknown>, { disabled: disabled || undefined });
    if (patch) await this.backend.nodes.update(w.ref_id, patch);
  }

  async setWorkflowAutomations(name: string, automations: Automation[]): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const blob = automations.length > 0 ? JSON.stringify(automations) : undefined;
    const patch = patchFor(w as unknown as Record<string, unknown>, { automations: blob });
    if (patch) await this.backend.nodes.update(w.ref_id, patch);
  }

  /** Soft, like `deleteStep`: the nodes stay, stamped `deleted_at`, and
   *  their edges go. A later publish under the same name RESTORES the
   *  workflow node (the node writer clears the markers on a key match), so the metadata that would otherwise
   *  ride along — schedules, owner, cap, category, the publisher stamp, the run counts — is cleared first: the
   *  new workflow is a new one, not this one back. Versions stay deleted
   *  unless their exact content is published again. */
  async deleteWorkflow(name: string): Promise<boolean> {
    const w = await this.workflowRow(name);
    if (!w) return false;
    const remove = (["automations", "owner", "max_run_cost_usd", "disabled", "category", "publisher", ...WORKFLOW_USAGE_FIELDS] as const).filter((k) => w[k] != null);
    if (remove.length) await this.backend.nodes.update(w.ref_id, { remove: [...remove] });
    const versions = await this.versionRows(name);
    if (versions.length > 0) {
      const d = this.d;
      const hashes = versions.map((v) => v.content_hash);
      const stepRows = await this.backend.query(
        `MATCH ${d.node("st", "StrutWorkflowStep", { namespace: "$ns", workflow_name: "$name" })} WHERE st.content_hash IN $hashes AND ${d.live("st")} RETURN st.ref_id AS ref_id`,
        { ns: this.ns, name, hashes },
      );
      for (const r of stepRows) {
        if (typeof r["ref_id"] === "string") await this.backend.nodes.softDelete(r["ref_id"]);
      }
    }
    for (const v of versions) await this.backend.nodes.softDelete(v.ref_id);
    await this.backend.nodes.softDelete(w.ref_id);
    return true;
  }

  async setActiveVersion(name: string, version: string): Promise<void> {
    const w = await this.workflowRow(name);
    if (!w) throw new Error(`Workflow "${name}" not found`);
    const versions = await this.versionRows(name);
    const v = versions.find((x) => x.version_label === version);
    if (!v) {
      throw new Error(
        `Version "${version}" not found for workflow "${name}". Available: ${versions.map((x) => x.version_label).join(", ")}`,
      );
    }
    await this.activate(name, { ref_id: v.ref_id, hash: v.content_hash, description: v.description, ...pickBuilderCols(v) });
  }

  async setParam(
    name: string,
    param: string,
    value: unknown,
    actor?: string,
  ): Promise<{ version: string; before: unknown; after: unknown }> {
    const active = await this.activeVersion(name);
    const obj = (yaml.load(active.source) as Record<string, unknown>) ?? {};
    if (!obj["name"]) obj["name"] = name;
    const params =
      obj["params"] && typeof obj["params"] === "object" ? (obj["params"] as Record<string, unknown>) : {};
    const before = params[param];
    params[param] = value;
    obj["params"] = params;
    const yamlStr = yaml.dump(obj, { lineWidth: 120, noRefs: true });
    const next = nextVersionLabel((await this.versionRows(name)).map((v) => v.version_label));
    await this.publishWorkflow(name, next, yamlStr, undefined, undefined, undefined, { source: "promote", actor });
    return { version: next, before, after: value };
  }

  // ── Reads: steps ───────────────────────────────────────────────────────

  private async stepRow(type: string): Promise<StepRow | null> {
    const d = this.d;
    const rows = await this.rows<StepRow>(
      `MATCH ${d.node("s", "StrutStep", { namespace: "$ns", step_type: "$type" })} WHERE ${d.live("s")} AND ${CUSTOM_STEP} RETURN ${d.project("s", STEP_FIELDS)} AS p LIMIT 1`,
      { ns: this.ns, type },
    );
    return rows[0] ?? null;
  }

  private async stepVersionRows(type: string): Promise<StepVersionRow[]> {
    const d = this.d;
    const rows = await this.rows<StepVersionRow>(
      `MATCH ${d.node("v", "StrutStepVersion", { namespace: "$ns", step_type: "$type" })} WHERE ${d.live("v")}
       RETURN ${d.project("v", STEP_VERSION_FIELDS)} AS p`,
      { ns: this.ns, type },
    );
    return rows.sort(byCreation);
  }

  /** Every visible custom step with its active version's row (null when the
   *  pointer dangles). Helpers (`_`-prefixed segments) included; built-in
   *  `core`/`lib` step nodes are excluded. Two statements joined here (see
   *  `listWorkflows`). */
  private async stepsWithActive(): Promise<Array<{ step: StepRow; active: StepVersionRow | null }>> {
    const d = this.d;
    const steps = await this.rows<StepRow>(
      `MATCH ${d.node("s", "StrutStep", { namespace: "$ns" })} WHERE ${d.live("s")} AND ${CUSTOM_STEP} RETURN ${d.project("s", STEP_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const actives = await this.backend.query(
      `MATCH ${d.node("v", "StrutStepVersion", { namespace: "$ns" })}-[:VERSION_OF]->${d.node("s", "StrutStep", { namespace: "$ns" })}
       WHERE ${d.live("v")} AND ${d.live("s")} AND ${CUSTOM_STEP} AND v.content_hash = s.active_version
       RETURN s.ref_id AS step, ${d.project("v", STEP_VERSION_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const active = new Map(actives.map((r) => [String(r["step"]), compact(r["p"] as Record<string, unknown>) as unknown as StepVersionRow]));
    return steps
      .sort((a, b) => (a.step_type < b.step_type ? -1 : a.step_type > b.step_type ? 1 : 0))
      .map((step) => ({ step, active: active.get(step.ref_id) ?? null }));
  }

  private static isHelper(type: string): boolean {
    return type.split("/").some((seg) => seg.startsWith("_"));
  }

  async listSteps(filter?: { publisher?: string }): Promise<StepListEntry[]> {
    const out: StepListEntry[] = [];
    for (const { step, active } of await this.stepsWithActive()) {
      if (GraphWorkspaceStore.isHelper(step.step_type)) continue;
      if (filter?.publisher && step.publisher !== filter.publisher) continue;
      const upstream = parseJson<Upstream>(active?.upstream);
      out.push({
        type: step.step_type,
        description: active?.description,
        createdAt: active ? isoFromSeconds(active.published_at) : undefined,
        publisher: step.publisher,
        ...(upstream ? { upstream } : {}),
      });
    }
    return out;
  }

  async listStepSources(): Promise<Record<string, { hash: string; code: string }>> {
    const out: Record<string, { hash: string; code: string }> = {};
    for (const { step, active } of await this.stepsWithActive()) if (active) out[step.step_type] = { hash: active.content_hash, code: active.source };
    return out;
  }

  /** Every version of each custom step (its label, content, and what it came
   *  with: a package's fence) and which is active, and nothing of the
   *  sources: one small read. Not the active ones alone: a registry keeps the
   *  pinned versions (`type@v1`) it has loaded, and the labels of a step
   *  deleted and published again start over. */
  async stepsStamp(): Promise<string> {
    const d = this.d;
    const rows = await this.backend.query(
      `MATCH ${d.node("v", "StrutStepVersion", { namespace: "$ns" })}-[:VERSION_OF]->${d.node("s", "StrutStep", { namespace: "$ns" })}
       WHERE ${d.live("v")} AND ${d.live("s")} AND ${CUSTOM_STEP}
       RETURN s.step_type AS type, s.active_version AS active, v.version_label AS label, v.content_hash AS hash, v.upstream AS upstream`,
      { ns: this.ns },
    );
    return contentHash(rows.map((r) => JSON.stringify([r["type"], r["active"], r["label"], r["hash"], r["upstream"] ?? null])).sort().join("\n"));
  }

  async getActiveStepHashes(): Promise<Record<string, string>> {
    // `active_version` IS the active version's content hash (it mirrors the
    // ACTIVE_VERSION edge), so this is one read of the step nodes.
    const d = this.d;
    const rows = await this.backend.query(
      `MATCH ${d.node("s", "StrutStep", { namespace: "$ns" })} WHERE ${d.live("s")} AND s.active_version IS NOT NULL AND ${CUSTOM_STEP}
       RETURN s.step_type AS type, s.active_version AS hash`,
      { ns: this.ns },
    );
    const out: Record<string, string> = {};
    for (const r of rows) if (typeof r["hash"] === "string" && r["hash"]) out[String(r["type"])] = r["hash"] as string;
    return out;
  }

  async listStepVersions(name: string): Promise<StepVersionsResult> {
    validateStepName(name);
    const s = await this.stepRow(name);
    if (!s) throw new Error(`Step "${name}" not found`);
    const versions = await this.stepVersionRows(name);
    return {
      active: versions.find((v) => v.content_hash === s.active_version)?.version_label ?? "",
      versions: versions.map((v) => v.version_label),
    };
  }

  async getStepMetadata(name: string): Promise<StepInfo | null> {
    validateStepName(name);
    const s = await this.stepRow(name);
    return s ? stepInfo(s, await this.stepVersionRows(name)) : null;
  }

  async listStepMetadata(): Promise<Record<string, StepInfo>> {
    const d = this.d;
    const steps = await this.rows<StepRow>(
      `MATCH ${d.node("s", "StrutStep", { namespace: "$ns" })} WHERE ${d.live("s")} AND ${CUSTOM_STEP} RETURN ${d.project("s", STEP_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const versions = await this.rows<StepVersionRow>(
      `MATCH ${d.node("v", "StrutStepVersion", { namespace: "$ns" })} WHERE ${d.live("v")}
       RETURN ${d.project("v", META_STEP_VERSION_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const byType = groupBy(versions, (v) => v.step_type);
    const out: Record<string, StepInfo> = {};
    for (const s of steps) out[s.step_type] ??= stepInfo(s, (byType.get(s.step_type) ?? []).sort(byCreation));
    return out;
  }

  async getStepVersionSource(name: string, version: string): Promise<string> {
    validateStepName(name);
    const v = (await this.stepVersionRows(name)).find((x) => x.version_label === version);
    if (!v) throw new Error(`Version "${version}" of step "${name}" not found`);
    return v.source;
  }

  /** Written into the active-step scratch dir, beside the active steps it
   *  imports (`materializePinnedStep`) — materialized first, so they are
   *  there whoever calls. The sweep there keeps it while its step is live. */
  async materializeStepVersion(name: string, version: string): Promise<{ path: string; hash: string; upstream?: Upstream }> {
    validateStepName(name);
    const v = (await this.stepVersionRows(name)).find((x) => x.version_label === version);
    if (!v) throw new Error(`Version "${version}" of step "${name}" not found`);
    const dir = await this.materializeCustomSteps();
    const path = await materializePinnedStep(dir, name, version, v.content_hash, v.source);
    const upstream = parseJson<Upstream>(v.upstream);
    return { path, hash: v.content_hash, ...(upstream ? { upstream } : {}) };
  }

  /** Is an item of `prefix`'s package here — a live step, workflow or app
   *  version under `<prefix>/` that came from it? */
  private async installedUnder(prefix: string): Promise<boolean> {
    const d = this.d;
    for (const [type, field] of [["StrutWorkflowVersion", "name"], ["StrutStepVersion", "step_type"], ["StrutAppVersion", "name"]] as const) {
      const rows = await this.backend.query(
        `MATCH ${d.node("v", type, { namespace: "$ns" })} WHERE ${d.live("v")} AND v.${field} STARTS WITH $under AND v.upstream IS NOT NULL
         RETURN v.upstream AS upstream`,
        { ns: this.ns, under: `${prefix}/` },
      );
      if (fromPackage(prefix, rows.map((r) => ({ upstream: parseJson<Upstream>(r["upstream"] as string | undefined) })))) return true;
    }
    return false;
  }

  // ── Writes: steps ──────────────────────────────────────────────────────

  async publishStep(
    name: string,
    code: string,
    description?: string,
    publisher?: string,
    opts?: PublishByContentOptions,
  ): Promise<{ version: string; changed: boolean }> {
    validateStepName(name);
    const hash = contentHash(code);
    const { nodes } = this.backend;
    const existing = await this.stepRow(name);
    const versions = existing ? await this.stepVersionRows(name) : [];
    if (!existing) await refuseUnderInstalledPackage("step", name, opts, (prefix) => this.installedUnder(prefix), this.openPackages);

    if (existing) {
      const match = versions.find((v) => v.content_hash === hash);
      if (match) {
        let changed = false;
        const desired: Record<string, unknown> = {};
        if (existing.active_version !== hash && opts?.reactivateKnown !== false && opts?.activate !== false) {
          desired["active_version"] = hash;
          desired["description"] = match.description;
          changed = true;
        }
        if (publisher !== undefined && existing.publisher !== publisher) desired["publisher"] = publisher;
        const patch = patchFor(existing as unknown as Record<string, unknown>, desired);
        if (patch) await nodes.update(existing.ref_id, patch);
        if (changed) await this.swapActiveEdge("StrutStep", existing.ref_id, "StrutStepVersion", match.ref_id);
        await this.writeKnown(match, opts);
        return { version: match.version_label, changed };
      }
    }

    const vid = nextVersionLabel(versions.map((v) => v.version_label));
    const upstream = upstreamFor(opts, parseJson<Upstream>(versions.find((v) => v.content_hash === existing?.active_version)?.upstream));
    const versionRef = await this.writeVersionNode("StrutStepVersion", opts, {
      step_type: name,
      content_hash: hash,
      version_label: vid,
      description,
      source: code,
      publisher: publisher ?? existing?.publisher,
      upstream: upstream ? JSON.stringify(upstream) : undefined,
    });
    const move = !existing || opts?.activate !== false;
    let stepRef: string;
    if (!existing) {
      const s = await nodes.write({
        type: "StrutStep",
        data: compact({ step_type: name, tier: "custom", description, publisher, active_version: hash }),
      });
      stepRef = s.ref_id;
      await this.linkStepType(name, stepRef);
    } else {
      stepRef = existing.ref_id;
      const desired: Record<string, unknown> = move ? { active_version: hash, description } : {};
      if (!existing.tier) desired["tier"] = "custom";
      if (publisher !== undefined) desired["publisher"] = publisher;
      const patch = patchFor(existing as unknown as Record<string, unknown>, desired);
      if (patch) await nodes.update(stepRef, patch);
    }
    await this.backend.edges.write({ edge: "VERSION_OF", source_ref_id: versionRef, target_ref_id: stepRef });
    if (move) await this.swapActiveEdge("StrutStep", stepRef, "StrutStepVersion", versionRef);
    await this.linkPublishers(versionRef, opts);
    return { version: vid, changed: true };
  }

  async setActiveStepVersion(name: string, version: string): Promise<void> {
    validateStepName(name);
    const s = await this.stepRow(name);
    if (!s) throw new Error(`Step "${name}" not found`);
    const versions = await this.stepVersionRows(name);
    const v = versions.find((x) => x.version_label === version);
    if (!v) {
      throw new Error(
        `Version "${version}" not found for step "${name}". Available: ${versions.map((x) => x.version_label).join(", ")}`,
      );
    }
    const patch = patchFor(s as unknown as Record<string, unknown>, { active_version: v.content_hash, description: v.description });
    if (patch) await this.backend.nodes.update(s.ref_id, patch);
    await this.swapActiveEdge("StrutStep", s.ref_id, "StrutStepVersion", v.ref_id);
  }

  async deleteStep(name: string): Promise<boolean> {
    validateStepName(name);
    const s = await this.stepRow(name);
    if (!s) return false;
    for (const v of await this.stepVersionRows(name)) await this.backend.nodes.softDelete(v.ref_id);
    await this.backend.nodes.softDelete(s.ref_id);
    return true;
  }

  async deleteStepsByPublisher(publisher: string): Promise<string[]> {
    const names = (await this.stepsWithActive())
      .filter(({ step }) => step.publisher === publisher)
      .map(({ step }) => step.step_type);
    for (const n of names) await this.deleteStep(n);
    return names;
  }

  // ── Apps (plans/apps.md §1.3) ──────────────────────────────────────────
  //
  // `StrutApp` and `StrutAppVersion`, `VERSION_OF` + `ACTIVE_VERSION` as the
  // workflow and step pairs, and `USES_WORKFLOW` from a version to each
  // workflow its grants name — the pointers. The files are under `appsDir`
  // (`<dataDir>/apps`), never on a node. Versions are content-addressed by
  // the TREE hash, labelled `vN` like the others.

  private async appRow(name: string): Promise<AppRow | null> {
    const d = this.d;
    const rows = await this.rows<AppRow>(
      `MATCH ${d.node("a", "StrutApp", { namespace: "$ns", name: "$name" })} WHERE ${d.live("a")} RETURN ${d.project("a", APP_FIELDS)} AS p LIMIT 1`,
      { ns: this.ns, name },
    );
    return rows[0] ?? null;
  }

  private async appVersionRows(name: string): Promise<AppVersionRow[]> {
    const d = this.d;
    const rows = await this.rows<AppVersionRow>(
      `MATCH ${d.node("v", "StrutAppVersion", { namespace: "$ns", name: "$name" })} WHERE ${d.live("v")} RETURN ${d.project("v", APP_VERSION_FIELDS)} AS p`,
      { ns: this.ns, name },
    );
    return rows.sort(byCreation);
  }

  /** The record an `AppMetadata` reader expects, from the rows. */
  private appMetadata(app: AppRow, versions: AppVersionRow[]): AppMetadata | null {
    const out: AppMetadata = { active: "", versions: {} };
    for (const v of versions) {
      const manifest = parseJson<AppManifest>(v.manifest);
      if (!manifest || !v.version_label) continue;
      const upstream = parseJson<Upstream>(v.upstream);
      const info: AppVersionInfo = {
        createdAt: isoFromSeconds(v.published_at),
        hash: v.content_hash,
        manifest,
        ...(v.publisher ? { publisher: v.publisher } : {}),
        ...publisherInfo(v),
        ...(upstream ? { upstream } : {}),
        ...(v.summary ? { summary: v.summary } : {}),
      };
      out.versions[v.version_label] = info;
      if (v.content_hash === app.active_version) out.active = v.version_label;
    }
    if (app.publisher) out.publisher = app.publisher;
    if (app.owner) out.owner = app.owner;
    if (app.pinned) out.pinned = true;
    const releases = parseJson<AppRelease[]>(app.releases);
    if (releases?.length) out.releases = releases;
    if (app.live) out.live = app.live;
    if (app.usage_week) out.usageWeek = app.usage_week;
    return Object.keys(out.versions).length ? out : null;
  }

  async listApps(): Promise<AppListEntry[]> {
    const d = this.d;
    const apps = await this.rows<AppRow>(
      `MATCH ${d.node("a", "StrutApp", { namespace: "$ns" })} WHERE ${d.live("a")} RETURN ${d.project("a", APP_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const versionRows = await this.rows<AppVersionRow>(
      `MATCH ${d.node("v", "StrutAppVersion", { namespace: "$ns" })} WHERE ${d.live("v")} RETURN ${d.project("v", APP_VERSION_FIELDS)} AS p`,
      { ns: this.ns },
    );
    const byApp = new Map<string, AppVersionRow[]>();
    for (const v of versionRows) {
      const g = byApp.get(v.name);
      if (g) g.push(v);
      else byApp.set(v.name, [v]);
    }
    const out: AppListEntry[] = [];
    for (const a of apps.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
      const meta = this.appMetadata(a, (byApp.get(a.name) ?? []).sort(byCreation));
      const active = meta?.versions[meta.active];
      if (!meta || !active) continue;
      out.push(appListEntry(a.name, meta, active));
    }
    return out;
  }

  async getApp(name: string, version?: string): Promise<AppRecord | null> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) return null;
    const meta = this.appMetadata(a, await this.appVersionRows(name));
    if (!meta) return null;
    const label = version ?? meta.active;
    const info = meta.versions[label];
    return info ? appRecord(name, meta, label, info) : null;
  }

  async publishApp(name: string, hash: string, manifest: AppManifest, opts?: PublishAppOptions): Promise<{ version: string; changed: boolean }> {
    validateAppName(name);
    const { nodes } = this.backend;
    const existing = await this.appRow(name);
    if (!existing) await refuseUnderInstalledPackage("app", name, opts, (prefix) => this.installedUnder(prefix), this.openPackages);
    const versions = existing ? await this.appVersionRows(name) : [];
    const owner = opts?.owner ?? opts?.actor;

    if (existing) {
      const match = versions.find((v) => v.content_hash === hash);
      if (match) {
        let changed = false;
        const desired: Record<string, unknown> = {};
        if (existing.active_version !== hash && opts?.reactivateKnown !== false && opts?.activate !== false && !existing.live) {
          const m = parseJson<AppManifest>(match.manifest);
          Object.assign(desired, { active_version: hash, title: m?.title, description: m?.description });
          changed = true;
        }
        if (opts?.publisher !== undefined && existing.publisher !== opts.publisher) desired["publisher"] = opts.publisher;
        if (!existing.owner && owner) desired["owner"] = owner;
        const patch = patchFor(existing as unknown as Record<string, unknown>, desired);
        if (patch) await nodes.update(existing.ref_id, patch);
        if (changed) await this.swapActiveEdge("StrutApp", existing.ref_id, "StrutAppVersion", match.ref_id);
        await this.writeKnown(match, opts);
        return { version: match.version_label, changed };
      }
    }

    const upstream = upstreamFor(opts, parseJson<Upstream>(versions.find((v) => v.content_hash === existing?.active_version)?.upstream));
    const vid = nextVersionLabel(versions.map((v) => v.version_label));
    const publisher = opts?.publisher ?? existing?.publisher;
    const versionRef = await this.writeVersionNode("StrutAppVersion", opts, {
      name,
      content_hash: hash,
      version_label: vid,
      description: manifest.description,
      manifest: JSON.stringify(manifest),
      publisher,
      upstream: upstream ? JSON.stringify(upstream) : undefined,
    });
    let appRef: string;
    if (!existing) {
      const a = await nodes.write({
        type: "StrutApp",
        data: compact({ name, title: manifest.title, description: manifest.description, publisher, owner, active_version: hash }),
      });
      appRef = a.ref_id;
    } else {
      appRef = existing.ref_id;
      // Held (or `activate: false`), the new version is a draft: `active` stays.
      const desired: Record<string, unknown> = existing.live || opts?.activate === false ? {} : { active_version: hash, title: manifest.title, description: manifest.description };
      if (publisher !== undefined) desired["publisher"] = publisher;
      if (!existing.owner && owner) desired["owner"] = owner;
      const patch = patchFor(existing as unknown as Record<string, unknown>, desired);
      if (patch) await nodes.update(appRef, patch);
    }
    await this.backend.edges.write({ edge: "VERSION_OF", source_ref_id: versionRef, target_ref_id: appRef });
    if (!existing || (!existing.live && opts?.activate !== false)) await this.swapActiveEdge("StrutApp", appRef, "StrutAppVersion", versionRef);
    // USES_WORKFLOW → every workflow the grants name that the graph holds.
    const names = [...new Set(manifest.grants.workflows)];
    if (names.length) {
      const d = this.d;
      const rows = await this.backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })} WHERE w.name IN $names AND ${d.live("w")} RETURN w.ref_id AS ref_id`,
        { ns: this.ns, names },
      );
      for (const r of rows) await this.backend.edges.write({ edge: "USES_WORKFLOW", source_ref_id: versionRef, target_ref_id: r["ref_id"] as string });
    }
    await this.linkPublishers(versionRef, opts);
    return { version: vid, changed: true };
  }

  async setActiveAppVersion(name: string, version: string): Promise<void> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) throw new Error(`App "${name}" not found`);
    const versions = await this.appVersionRows(name);
    const v = versions.find((x) => x.version_label === version);
    if (!v) throw new Error(`Version "${version}" not found for app "${name}". Available: ${versions.map((x) => x.version_label).join(", ")}`);
    await this.pointAppAt(a, v, null);
  }

  /** Move `active` (and `ACTIVE_VERSION`) to a version and set `live` —
   *  null clears it — writing `releases` when given. */
  private async pointAppAt(a: AppRow, v: AppVersionRow, live: string | null, releases?: AppRelease[]): Promise<void> {
    const m = parseJson<AppManifest>(v.manifest);
    const patch = patchFor(a as unknown as Record<string, unknown>, {
      active_version: v.content_hash,
      title: m?.title,
      description: m?.description,
      live,
      ...(releases ? { releases: JSON.stringify(releases) } : {}),
    });
    if (patch) await this.backend.nodes.update(a.ref_id, patch);
    await this.swapActiveEdge("StrutApp", a.ref_id, "StrutAppVersion", v.ref_id);
  }

  async addAppRelease(name: string, release: { version: string; lock: AppLock; createdAt?: string; by?: string }): Promise<AppRelease> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) throw new Error(`App "${name}" not found`);
    const v = (await this.appVersionRows(name)).find((x) => x.version_label === release.version);
    if (!v) throw new Error(`Version "${release.version}" not found for app "${name}"`);
    const releases = parseJson<AppRelease[]>(a.releases) ?? [];
    const made = newRelease(releases, release);
    await this.pointAppAt(a, v, made.id, [...releases, made]);
    return made;
  }

  async setAppLive(name: string, live: string | null): Promise<void> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) throw new Error(`App "${name}" not found`);
    const versions = await this.appVersionRows(name);
    let label: string;
    if (live === null) {
      label = newestVersion(versions.map((x) => x.version_label));
    } else {
      const r = (parseJson<AppRelease[]>(a.releases) ?? []).find((x) => x.id === live);
      if (!r) throw new Error(`Release "${live}" not found for app "${name}"`);
      label = r.version;
    }
    const v = versions.find((x) => x.version_label === label);
    if (!v) throw new Error(`Version "${label}" not found for app "${name}"`);
    await this.pointAppAt(a, v, live);
  }

  async setAppVersionSummary(name: string, version: string, summary: string): Promise<void> {
    validateAppName(name);
    const v = (await this.appVersionRows(name)).find((x) => x.version_label === version);
    if (!v) throw new Error(`Version "${version}" not found for app "${name}"`);
    await this.backend.nodes.update(v.ref_id, { set: { summary } });
  }

  async setAppPinned(name: string, pinned: boolean): Promise<void> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) throw new Error(`App "${name}" not found`);
    if (pinned && !a.pinned) await this.backend.nodes.update(a.ref_id, { set: { pinned: true } });
    if (!pinned && a.pinned != null) await this.backend.nodes.update(a.ref_id, { remove: ["pinned"] });
  }

  async setAppUsageWeek(name: string, sentence: string | null): Promise<void> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) throw new Error(`App "${name}" not found`);
    if ((a.usage_week ?? null) === sentence) return;
    await this.backend.nodes.update(a.ref_id, sentence ? { set: { usage_week: sentence } } : { remove: ["usage_week"] });
  }

  /** Soft, like `deleteWorkflow`: the stamps that would ride along on a
   *  restore are cleared first, its use with them, then the nodes are marked. */
  async deleteApp(name: string): Promise<boolean> {
    validateAppName(name);
    const a = await this.appRow(name);
    if (!a) return false;
    const remove = (["owner", "publisher", "pinned", "title", "description", "active_version", "live", "releases", "usage_week"] as const).filter((k) => a[k] != null);
    if (remove.length) await this.backend.nodes.update(a.ref_id, { remove: [...remove] });
    await eraseAppUsage(this.backend, name);
    for (const v of await this.appVersionRows(name)) await this.backend.nodes.softDelete(v.ref_id);
    await this.backend.nodes.softDelete(a.ref_id);
    return true;
  }

  async materializeAppVersion(name: string, version: string): Promise<{ path: string; hash: string }> {
    validateAppName(name);
    const v = (await this.appVersionRows(name)).find((x) => x.version_label === version);
    if (!v) throw new Error(`Version "${version}" of app "${name}" not found`);
    return { path: appVersionDir(this.appsDir, name, version), hash: v.content_hash };
  }

  // ── Step source + code loading ─────────────────────────────────────────

  async getStepSource(type: string): Promise<{ code: string; origin: StepSource } | null> {
    const s = await this.stepRow(type);
    if (s) {
      const v = (await this.stepVersionRows(type)).find((x) => x.content_hash === s.active_version);
      if (v) return { code: v.source, origin: "custom" };
    }
    // Core + lib ship with the engine; a non-existent custom dir keeps the
    // disk reader from ever serving a stale materialized file as "custom".
    return readStepSourceFromDisk(type, join(this.materializeDir, ".none"));
  }

  /**
   * Write every active custom step (helpers included) to the scratch dir as
   * `<name>.ts`, skipping unchanged files and deleting files for steps that
   * are no longer in the graph, so the loader never imports a stale step —
   * a pinned version's file (`materializeStepVersion`) goes with its step.
   * Cheap to call on every registry rebuild.
   */
  async materializeCustomSteps(): Promise<string> {
    const dir = this.materializeDir;
    await mkdir(dir, { recursive: true });
    await ensureEsmScope(dir);
    const wanted = new Map<string, string>();
    const live = new Set<string>();
    for (const { step, active } of await this.stepsWithActive()) {
      live.add(join(dir, `${step.step_type}.ts`));
      if (active) wanted.set(join(dir, `${step.step_type}.ts`), active.source);
    }
    for (const [file, code] of wanted) {
      let current: string | null = null;
      try {
        current = await readFile(file, "utf-8");
      } catch {
        // absent
      }
      if (current !== code) {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, code, "utf-8");
      }
    }
    for (const file of await walkTs(dir)) {
      if (!wanted.has(file) && !live.has(pinnedStepFileOf(file) ?? "")) await rm(file, { force: true });
    }
    return dir;
  }

  /** `STEP_TYPE` from every workflow step of `type` to the type's node, new
   *  to the graph: a workflow published before its custom step was. */
  private async linkStepType(type: string, stepRef: string): Promise<void> {
    const d = this.d;
    const rows = await this.backend.query(
      `MATCH ${d.node("w", "StrutWorkflowStep", { namespace: "$ns", step_type: "$type" })} WHERE ${d.live("w")} RETURN w.ref_id AS ref_id`,
      { ns: this.ns, type },
    );
    if (rows.length) await this.backend.edges.writeMany(rows.map((r) => ({ edge: "STEP_TYPE", source_ref_id: String(r["ref_id"]), target_ref_id: stepRef })));
  }

  /**
   * A `StrutStep` node for each built-in (`core` and `lib`) step type, so a
   * workflow's steps link to theirs (`STEP_TYPE`) as to a custom step's.
   * Built-in nodes carry `tier: "core" | "lib"` and no `active_version`, so
   * custom-step queries ignore them. A custom step's node is never
   * overwritten, and an unchanged built-in is skipped: a boot that changes
   * nothing is one read.
   */
  async seedBuiltinSteps(registry: StepRegistry, sources: StepSources): Promise<{ seeded: number; updated: number }> {
    const d = this.d;
    const rows = await this.backend.query(
      `MATCH ${d.node("s", "StrutStep", { namespace: "$ns" })} WHERE ${d.live("s")}
       RETURN s.step_type AS step_type, s.tier AS tier, s.description AS description, s.active_version AS active_version`,
      { ns: this.ns },
    );
    const existing = new Map(rows.map((r) => [String(r["step_type"]), r]));
    const toWrite: Array<{ type: string; data: Record<string, unknown> }> = [];
    let seeded = 0;
    let updated = 0;
    for (const [stepType, tier] of Object.entries(sources)) {
      if (tier !== "core" && tier !== "lib") continue;
      const def = registry[stepType];
      const description = typeof def?.description === "string" && def.description.trim() ? def.description.trim() : undefined;
      const prev = existing.get(stepType);
      if (prev) {
        // A custom step's node (tier "custom", none from before tiers, or an active version).
        if (!prev["tier"] || prev["tier"] === "custom" || prev["active_version"]) continue;
        if (prev["tier"] === tier && (prev["description"] ?? undefined) === description) continue;
        updated++;
      } else {
        seeded++;
      }
      toWrite.push({ type: "StrutStep", data: compact({ step_type: stepType, tier, description }) });
    }
    if (toWrite.length) await this.backend.nodes.writeMany(toWrite, "upsert", { embed: "later" });
    return { seeded, updated };
  }

  /**
   * ONCE PER NAMESPACE, the steps (`writeVersionSteps`) of every live
   * version published before versions had them. Versions whose steps the
   * graph already holds are skipped; each other's source is read alone.
   * Stamped in the ledger when done; `stopped()` (strut closing) ends it
   * between versions, unstamped, and the next boot carries on.
   */
  async backfillWorkflowSteps(stopped?: () => boolean): Promise<{ status: "done" | "already_done" | "stopped"; versions: number }> {
    const id = `${STEPS_BACKFILL_MIGRATION_ID}:${this.ns}`;
    const [ledger] = await this.backend.query(`MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c`, { id });
    if (Number(ledger?.["c"] ?? 0) > 0) return { status: "already_done", versions: 0 };
    const d = this.d;
    const held = new Set(
      (
        await this.backend.query(
          `MATCH ${d.node("s", "StrutWorkflowStep", { namespace: "$ns" })} WHERE ${d.live("s")} RETURN DISTINCT s.workflow_name AS name, s.content_hash AS hash`,
          { ns: this.ns },
        )
      ).map((r) => `${r["name"]}\n${r["hash"]}`),
    );
    const versions = await this.backend.query(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })} WHERE ${d.live("v")} RETURN v.ref_id AS ref_id, v.name AS name, v.content_hash AS hash`,
      { ns: this.ns },
    );
    let written = 0;
    for (const v of versions) {
      if (held.has(`${v["name"]}\n${v["hash"]}`)) continue;
      if (stopped?.()) return { status: "stopped", versions: written };
      const [row] = await this.backend.query(`MATCH ${d.node("v", "StrutWorkflowVersion", { ref_id: "$ref" })} RETURN v.source AS source`, { ref: v["ref_id"] });
      if (typeof row?.["source"] !== "string") continue;
      await this.writeVersionSteps(String(v["ref_id"]), String(v["name"]), String(v["hash"]), row["source"]);
      written++;
    }
    await this.backend.schemaSource?.stampMigration(id);
    return { status: "done", versions: written };
  }

  /**
   * ONCE PER NAMESPACE, retroactively mark every existing live
   * `StrutWorkflowVersion` and `StrutWorkflow` without a recorded
   * `builder_model` as `"unknown"`, stamped in the `Migration` ledger so it
   * runs once and never overwrites post-migration publishes.
   */
  async backfillWorkflowBuilderModels(): Promise<{ status: "done" | "already_done"; workflows: number; versions: number }> {
    const id = `${BUILDER_MODEL_BACKFILL_MIGRATION_ID}:${this.ns}`;
    const [ledger] = await this.backend.query(`MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c`, { id });
    if (Number(ledger?.["c"] ?? 0) > 0) return { status: "already_done", workflows: 0, versions: 0 };
    const d = this.d;
    const missingVersions = await this.backend.query(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })}
       WHERE ${d.live("v")} AND (v.builder_model IS NULL OR v.builder_model = '')
       RETURN v.ref_id AS ref_id`,
      { ns: this.ns },
    );
    for (const r of missingVersions) {
      await this.backend.nodes.update(String(r["ref_id"]), { set: { builder_model: UNKNOWN_BUILDER_MODEL } });
    }
    const missingWorkflows = await this.backend.query(
      `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("w")} AND (w.builder_model IS NULL OR w.builder_model = '')
       RETURN w.ref_id AS ref_id`,
      { ns: this.ns },
    );
    const activeModels = new Map<string, string>();
    if (missingWorkflows.length > 0) {
      const activeRows = await this.backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns" })}-[:ACTIVE_VERSION]->${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })}
         WHERE ${d.live("w")} AND ${d.live("v")} AND v.builder_model IS NOT NULL AND v.builder_model <> ''
         RETURN w.ref_id AS wf, v.builder_model AS model`,
        { ns: this.ns },
      );
      for (const r of activeRows) activeModels.set(String(r["wf"]), String(r["model"]));
    }
    for (const r of missingWorkflows) {
      const refId = String(r["ref_id"]);
      await this.backend.nodes.update(refId, { set: { builder_model: activeModels.get(refId) ?? UNKNOWN_BUILDER_MODEL } });
    }
    await this.backend.schemaSource?.stampMigration(id);
    return { status: "done", workflows: missingWorkflows.length, versions: missingVersions.length };
  }

  /** Record build cost (USD) and detailed token usage on a workflow version
   *  after the LLM step that published it finishes. Mirrors onto the
   *  `StrutWorkflow` node when that version is the active version. */
  async setWorkflowVersionBuildMetrics(name: string, version: string, metrics: WorkflowBuildMetrics): Promise<void> {
    const v = await this.versionByLabel(name, version);
    if (!v) return;
    const cols = builderUsageColsOf(metrics.costUsd, metrics.usage);
    if (Object.keys(cols).length === 0) return;
    await this.backend.nodes.update(v.ref_id, { set: cols });
    const w = await this.workflowRow(name);
    if (w && w.active_version === v.content_hash) {
      await this.backend.nodes.update(w.ref_id, { set: cols });
    }
  }
}

async function walkTs(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkTs(full)));
    else if (e.isFile() && e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** The class's first name, kept for hosts that import it (mcp's `createLabStrut`). */
export { GraphWorkspaceStore as Neo4jWorkspaceStore };
export type Neo4jWorkspaceStoreOptions = GraphWorkspaceStoreOptions;
