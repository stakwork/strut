// Pure helpers for ClaimTemplate detail display and live StrutRun telemetry
// aggregation in strut/knowledge (no React; tested in src/apps/knowledge.test.ts).
import type { Neighbor } from "./ontology";

export const CLAIM_TEMPLATE_TYPE = "ClaimTemplate";

const CLAIM_TYPE_LABELS: Record<string, string> = {
  deterministic: "Deterministic",
  ui_journey: "UI Journey",
  behavioral: "Behavioral",
  data_log: "Data / Log",
  deliverable: "Deliverable",
  delayed_outcome: "Delayed Outcome",
};

export interface ClaimTypeBadge {
  key: string;
  label: string;
}

function humanizeKey(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  const mapped = CLAIM_TYPE_LABELS[clean.toLowerCase()];
  if (mapped) return mapped;
  return clean
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Parse a ClaimTemplate's `claim_type` (single string, JSON array, or CSV) into unique display badges. */
export function parseClaimTypes(raw: unknown): ClaimTypeBadge[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v === "string" && v.trim()) items.push(v.trim());
    }
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const v of parsed) {
            if (typeof v === "string" && v.trim()) items.push(v.trim());
          }
        }
      } catch {
        // Fall through to plain string handling below.
      }
    }
    if (items.length === 0 && trimmed) {
      for (const part of trimmed.split(",")) {
        if (part.trim()) items.push(part.trim());
      }
    }
  }
  const seen = new Set<string>();
  const out: ClaimTypeBadge[] = [];
  for (const key of items) {
    const norm = key.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({ key, label: humanizeKey(key) });
  }
  return out;
}

/** Parse `subject_kinds` (JSON array string or string[]) into unique target node types. */
export function parseSubjectKinds(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v === "string" && v.trim()) items.push(v.trim());
    }
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const v of parsed) {
            if (typeof v === "string" && v.trim()) items.push(v.trim());
          }
        }
      } catch {
        // Fall through to CSV splitting.
      }
    }
    if (items.length === 0 && trimmed) {
      for (const part of trimmed.split(",")) {
        if (part.trim()) items.push(part.trim());
      }
    }
  }
  return [...new Set(items)];
}

/** Extract unique linked collector workflows (`ClaimTemplate -[:USES_WORKFLOW]-> StrutWorkflow`). */
export function extractCollectorWorkflows(neighbors: readonly Neighbor[]): Neighbor[] {
  const seen = new Set<string>();
  const out: Neighbor[] = [];
  for (const n of neighbors) {
    if (n.edge_type !== "USES_WORKFLOW" || n.direction !== "forward") continue;
    if (seen.has(n.ref_id)) continue;
    seen.add(n.ref_id);
    out.push(n);
  }
  return out;
}

/** Count unique Claims instantiated from this template (`Claim -[:DERIVED_FROM]-> ClaimTemplate`). */
export function countDerivedClaims(neighbors: readonly Neighbor[]): number {
  const seen = new Set<string>();
  for (const n of neighbors) {
    if (n.edge_type === "DERIVED_FROM" && n.direction === "reverse" && n.node_type === "Claim") {
      seen.add(n.ref_id);
    }
  }
  return seen.size;
}

export type RunStatusBucket = "succeeded" | "failed" | "running" | "other";

export interface TemplateRunRow {
  refId: string;
  runId: string;
  workflowName: string;
  status: string;
  bucket: RunStatusBucket;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  costUsd: number | null;
  errorMessage: string | null;
  summary: string | null;
  trial: boolean;
}

export interface TemplateRunSummary {
  totalRuns: number;
  sampledRuns: number;
  truncated: boolean;
  succeeded: number;
  failed: number;
  running: number;
  other: number;
  lastRun: TemplateRunRow | null;
  totalCostUsd: number;
  avgCostUsd: number | null;
  recentRuns: TemplateRunRow[];
}

/** Normalize an ISO datetime string, epoch seconds, or epoch milliseconds to epoch ms. */
export function normalizeTimestamp(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    // Timestamps below 1e11 are epoch seconds (Neo4j/Ladybug datetime storage).
    return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string" && v.trim()) {
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function classifyRunStatus(status: string): RunStatusBucket {
  const s = status.toLowerCase();
  if (s === "completed" || s === "success" || s === "succeeded" || s === "ok") return "succeeded";
  if (s === "error" || s === "failed" || s === "timeout") return "failed";
  if (s === "running" || s === "pending" || s === "queued" || s === "paused" || s === "waiting") return "running";
  return "other";
}

function numOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Derive run count, last run, recent results, and cost metrics live from `StrutRun` nodes. */
export function summarizeTemplateRuns(
  nodes: ReadonlyArray<{ ref_id: string; name?: string; properties?: Record<string, unknown> }>,
  total?: number,
  recentLimit = 5,
): TemplateRunSummary {
  const rows: TemplateRunRow[] = nodes.map((n) => {
    const p = n.properties ?? {};
    const status = strOrNull(p["run_status"]) ?? "unknown";
    const startedAt = normalizeTimestamp(p["started_at"]);
    const finishedAt = normalizeTimestamp(p["finished_at"]);
    const durationMs = numOrNull(p["duration_ms"]) ?? (startedAt && finishedAt && finishedAt >= startedAt ? finishedAt - startedAt : null);
    return {
      refId: n.ref_id,
      runId: strOrNull(p["run_id"]) ?? n.name ?? n.ref_id.slice(0, 8),
      workflowName: strOrNull(p["workflow_name"]) ?? "",
      status,
      bucket: classifyRunStatus(status),
      startedAt,
      finishedAt,
      durationMs,
      costUsd: numOrNull(p["cost_usd"]),
      errorMessage: strOrNull(p["error_message"]),
      summary: strOrNull(p["summary"]),
      trial: p["trial"] === true,
    };
  });

  rows.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

  let succeeded = 0;
  let failed = 0;
  let running = 0;
  let other = 0;
  let totalCostUsd = 0;

  for (const r of rows) {
    if (r.bucket === "succeeded") succeeded++;
    else if (r.bucket === "failed") failed++;
    else if (r.bucket === "running") running++;
    else other++;
    if (r.costUsd !== null && r.costUsd >= 0) totalCostUsd += r.costUsd;
  }

  const totalRuns = typeof total === "number" && total >= rows.length ? total : rows.length;
  const truncated = totalRuns > rows.length;
  const avgCostUsd = rows.length > 0 ? totalCostUsd / rows.length : null;

  return {
    totalRuns,
    sampledRuns: rows.length,
    truncated,
    succeeded,
    failed,
    running,
    other,
    lastRun: rows[0] ?? null,
    totalCostUsd,
    avgCostUsd,
    recentRuns: rows.slice(0, Math.max(0, recentLimit)),
  };
}

export function formatUsd(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return "—";
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatRelativeTime(ms: number | null, now = Date.now()): string {
  if (ms === null || !Number.isFinite(ms)) return "Never";
  const diff = Math.max(0, now - ms);
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}
