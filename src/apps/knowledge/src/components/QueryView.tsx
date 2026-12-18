// Admin-only read-only Cypher query console in place of the graph.
// Calls `knowledge/query` (server-enforced read-only + admin-only) and
// exposes a result slot (`renderResult`) for graph and text viewers.
import { useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { AlertCircle, Check, Copy, Loader2, Play, ShieldAlert, SlidersHorizontal, Terminal, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCypherQuery } from "../lib/read";
import {
  DEFAULT_ROW_LIMIT,
  ROW_LIMIT_OPTIONS,
  classifyQueryError,
  formatElapsed,
  isRunShortcut,
  parseQueryParams,
  type QueryResult,
} from "../lib/query";

export type QueryResultRenderer = (result: QueryResult) => ReactNode;

export interface QueryViewProps {
  onClose: () => void;
  lead?: ReactNode;
  /** Optional custom viewer for query results (e.g. graph and text viewers). */
  renderResult?: QueryResultRenderer;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function DefaultResultViewer({ result }: { result: QueryResult }) {
  const [copied, setCopied] = useState(false);
  const formatted = useMemo(() => JSON.stringify(result.rows, null, 2), [result.rows]);

  const copyJson = useCallback(() => {
    void navigator.clipboard?.writeText(formatted).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [formatted]);

  if (result.rowCount === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground" data-testid="query-empty-result">
        Query returned 0 rows.
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-testid="query-default-result">
      <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-mono">
          Columns: {result.columns.length ? result.columns.join(", ") : "(none)"}
        </span>
        <button
          type="button"
          onClick={copyJson}
          className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          data-testid="query-copy-json"
        >
          {copied ? <Check className="size-3 text-emerald-600" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy JSON"}
        </button>
      </div>
      <pre className="min-h-0 flex-1 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs leading-relaxed text-foreground">
        {formatted}
      </pre>
    </div>
  );
}

export function QueryView({ onClose, lead, renderResult }: QueryViewProps) {
  const [cypher, setCypher] = useState("");
  const [paramsText, setParamsText] = useState("");
  const [showParams, setShowParams] = useState(false);
  const [maxRows, setMaxRows] = useState<number>(DEFAULT_ROW_LIMIT);

  const mutation = useCypherQuery();
  const parsedParams = useMemo(() => parseQueryParams(paramsText), [paramsText]);
  const hasParams = paramsText.trim().length > 0;
  const canRun = cypher.trim().length > 0 && parsedParams.ok && !mutation.isPending;

  const execute = useCallback(() => {
    const trimmed = cypher.trim();
    if (!trimmed || mutation.isPending) return;
    const parsed = parseQueryParams(paramsText);
    if (!parsed.ok) {
      setShowParams(true);
      return;
    }
    mutation.mutate({
      cypher: trimmed,
      ...(parsed.params ? { params: parsed.params } : {}),
      maxRows,
    });
  }, [cypher, paramsText, maxRows, mutation]);

  const onEditorKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (isRunShortcut(e)) {
        e.preventDefault();
        execute();
      }
    },
    [execute],
  );

  const errorInfo = mutation.isError ? classifyQueryError(errorText(mutation.error)) : null;
  const result = mutation.data ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="query-view">
      <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        {lead}
        <Terminal className="size-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">Cypher query</h2>
        <span className="rounded border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          Read-only
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded p-1 text-muted-foreground hover:text-foreground"
          data-testid="query-close"
        >
          <X className="size-4" />
        </button>
      </header>

      <section className="shrink-0 space-y-2.5 border-b p-3" aria-label="Cypher query editor">
        <textarea
          value={cypher}
          onChange={(e) => setCypher(e.target.value)}
          onKeyDown={onEditorKeyDown}
          rows={5}
          spellCheck={false}
          placeholder="MATCH (n) RETURN n LIMIT 25"
          aria-label="Cypher query"
          data-testid="query-editor"
          className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-xs leading-relaxed text-foreground shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />

        {showParams && (
          <div className="space-y-1">
            <label htmlFor="knowledge-query-params" className="block text-xs font-medium text-muted-foreground">
              Parameters (JSON object)
            </label>
            <textarea
              id="knowledge-query-params"
              value={paramsText}
              onChange={(e) => setParamsText(e.target.value)}
              onKeyDown={onEditorKeyDown}
              rows={3}
              spellCheck={false}
              placeholder='{"name": "Job"}'
              aria-label="Query parameters (JSON)"
              data-testid="query-params"
              className={cn(
                "w-full resize-y rounded-md border bg-background px-3 py-2 font-mono text-xs leading-relaxed text-foreground shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                !parsedParams.ok ? "border-destructive focus-visible:ring-destructive" : "border-input",
              )}
            />
            {!parsedParams.ok && (
              <p className="text-xs text-destructive" role="alert" data-testid="query-params-error">
                {parsedParams.error}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={execute}
            disabled={!canRun}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground shadow-xs hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            data-testid="query-run"
          >
            {mutation.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            {mutation.isPending ? "Running…" : "Run"}
            {!mutation.isPending && <span className="ml-1 text-[10px] opacity-75">⌘/Ctrl+↵</span>}
          </button>

          <button
            type="button"
            onClick={() => setShowParams((v) => !v)}
            aria-expanded={showParams}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium hover:bg-muted",
              showParams || hasParams ? "border-foreground/30 text-foreground" : "text-muted-foreground",
            )}
            data-testid="query-params-toggle"
          >
            <SlidersHorizontal className="size-3.5" />
            Params
            {hasParams && (
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  parsedParams.ok ? "bg-emerald-500" : "bg-destructive",
                )}
                aria-hidden
              />
            )}
          </button>

          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Row limit</span>
            <select
              value={maxRows}
              onChange={(e) => setMaxRows(Number(e.target.value))}
              aria-label="Row limit"
              data-testid="query-max-rows"
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {ROW_LIMIT_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      {mutation.isPending && (
        <div
          className="flex shrink-0 items-center gap-2 border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          role="status"
          data-testid="query-running"
        >
          <Loader2 className="size-3.5 animate-spin" />
          Running read-only Cypher query…
        </div>
      )}

      {errorInfo && (
        <div
          className={cn(
            "flex shrink-0 items-start gap-2 border-b px-3 py-2.5 text-xs",
            errorInfo.kind === "read-only"
              ? "bg-amber-500/10 text-amber-900 dark:text-amber-200"
              : "bg-destructive/10 text-destructive",
          )}
          role="alert"
          data-testid="query-error"
          data-error-kind={errorInfo.kind}
        >
          {errorInfo.kind === "read-only" ? (
            <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          ) : (
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
          )}
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">{errorInfo.title}</p>
            <p className="break-words font-mono text-[11px] opacity-90">{errorInfo.detail}</p>
          </div>
        </div>
      )}

      {result && !mutation.isPending && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
          role="status"
          data-testid="query-status"
        >
          <span className="font-medium tabular-nums text-foreground" data-testid="query-row-count">
            {result.rowCount.toLocaleString()} {result.rowCount === 1 ? "row" : "rows"}
          </span>
          <span className="tabular-nums" data-testid="query-elapsed">
            {formatElapsed(result.elapsedMs)}
          </span>
          <span className="tabular-nums">
            {result.columns.length} {result.columns.length === 1 ? "column" : "columns"}
          </span>
          {result.truncated && (
            <span
              className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
              data-testid="query-truncated"
            >
              Truncated — raise row limit or refine query
            </span>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="query-result-slot">
        {result ? (
          renderResult ? renderResult(result) : <DefaultResultViewer result={result} />
        ) : !mutation.isPending && !errorInfo ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center text-sm text-muted-foreground">
            <p className="text-foreground">Run a read-only Cypher query</p>
            <p className="max-w-md text-xs">
              Press Cmd/Ctrl+Enter or click Run. Write clauses (CREATE, MERGE, SET, DELETE) are blocked.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
