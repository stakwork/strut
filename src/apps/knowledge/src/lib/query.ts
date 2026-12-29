// Admin-only read-only Cypher query console helpers — pure, no React
// (tested in src/apps/knowledge.test.ts).

/** The step that executes read-only Cypher queries for an admin. */
export const QUERY_STEP = "knowledge/query";

/** Allowed row-limit presets for the query console selector. */
export const ROW_LIMIT_OPTIONS = [25, 100, 250, 500, 1000] as const;
export const DEFAULT_ROW_LIMIT = 100;

export interface QueryRequest {
  cypher: string;
  params?: Record<string, unknown>;
  maxRows?: number;
  timeoutMs?: number;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
}

export type QueryParamsParse =
  | { ok: true; params: Record<string, unknown> | undefined }
  | { ok: false; error: string };

/** Parse optional JSON query parameters. Empty text yields `undefined`; any non-object JSON is rejected. */
export function parseQueryParams(raw: string): QueryParamsParse {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, params: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `Invalid JSON params: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Params must be a JSON object (for example, {\"name\": \"Job\"})." };
  }
  return { ok: true, params: parsed as Record<string, unknown> };
}

export interface QueryErrorInfo {
  kind: "read-only" | "admin" | "timeout" | "error";
  title: string;
  detail: string;
}

/** Classify a `knowledge/query` error into a clear user-facing title and detail. */
export function classifyQueryError(message: string): QueryErrorInfo {
  const clean = message.replace(/^knowledge\/query:\s*/i, "").trim();
  if (/is an admin's/i.test(clean)) {
    return {
      kind: "admin",
      title: "Admin access required",
      detail: "Only an admin of this server can run Cypher debugging queries.",
    };
  }
  if (/read-only Cypher|Writing in read access mode|READ ONLY|not allowed in read/i.test(clean)) {
    return {
      kind: "read-only",
      title: "Read-only query blocked",
      detail: clean,
    };
  }
  if (/timeout|timed out/i.test(clean)) {
    return {
      kind: "timeout",
      title: "Query timed out",
      detail: clean,
    };
  }
  return {
    kind: "error",
    title: "Query failed",
    detail: clean || "The query could not be executed.",
  };
}

/** Format an elapsed duration in milliseconds for the status banner. */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1) return "< 1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** One-line execution summary: e.g. "12 rows in 8 ms" or "100 rows (truncated) in 42 ms". */
export function formatRowSummary(result: Pick<QueryResult, "rowCount" | "truncated" | "elapsedMs">): string {
  const rows = `${result.rowCount.toLocaleString()} ${result.rowCount === 1 ? "row" : "rows"}`;
  const trunc = result.truncated ? " (truncated)" : "";
  return `${rows}${trunc} in ${formatElapsed(result.elapsedMs)}`;
}

/** True when a keyboard event is Cmd+Enter or Ctrl+Enter. */
export function isRunShortcut(e: { key: string; metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return e.key === "Enter" && Boolean(e.metaKey || e.ctrlKey);
}
