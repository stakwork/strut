// Result viewer for `knowledge/query`: switches between Graph (`strut/views`
// `NodeGraph`), tabular rows, and formatted copyable JSON for any Cypher
// result shape (nodes/relationships, paths, or scalar aggregations).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Braces, Check, Copy, Filter, Network, Table2 } from "lucide-react";
import { edgeColor, NodeGraph, readableLabel } from "strut/views";
import { cn } from "@/lib/utils";
import type { QueryResult } from "../lib/query";
import {
  defaultResultViewMode,
  extractQueryGraph,
  formatCellValue,
  formatResultJson,
  resolveActiveNodeRef,
  type ResultViewMode,
} from "../lib/query-results";
import { Dot, type Picked } from "./bits";

export interface QueryResultViewerProps {
  result: QueryResult;
  /** Optional callback to open a node in the main Knowledge graph/detail view. */
  onOpenNode?: (node: Picked) => void;
}

const MAX_NODE_PILLS = 50;

function useContainerHeight<T extends HTMLElement>() {
  const [height, setHeight] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    observer.current = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.current.observe(el);
    setHeight(el.clientHeight);
  }, []);
  return [ref, height] as const;
}

export function QueryResultViewer({ result, onOpenNode }: QueryResultViewerProps) {
  const extracted = useMemo(() => extractQueryGraph(result), [result]);
  const [mode, setMode] = useState<ResultViewMode>(() => defaultResultViewMode(extracted));
  const [activeRefId, setActiveRefId] = useState<string | null>(() => resolveActiveNodeRef(extracted, null));
  const [selected, setSelected] = useState<Picked | null>(null);
  const [filterToQueryEdges, setFilterToQueryEdges] = useState(false);
  const [copied, setCopied] = useState(false);
  const [graphRef, graphH] = useContainerHeight<HTMLDivElement>();

  // Reset viewer mode and focused node whenever a new query result arrives.
  useEffect(() => {
    setMode(defaultResultViewMode(extracted));
    setActiveRefId(resolveActiveNodeRef(extracted, null));
    setSelected(null);
    setFilterToQueryEdges(false);
  }, [extracted]);

  const formattedJson = useMemo(() => (mode === "json" ? formatResultJson(result) : ""), [mode, result]);

  const copyJson = useCallback(() => {
    const text = formatResultJson(result);
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [result]);

  const focusNodeInGraph = useCallback((refId: string) => {
    setActiveRefId(refId);
    setSelected(null);
    setMode("graph");
  }, []);

  if (result.rowCount === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground" data-testid="query-empty-result">
        Query returned 0 rows.
      </div>
    );
  }

  const resolvedRefId = resolveActiveNodeRef(extracted, activeRefId);
  const activeExtracted = resolvedRefId ? extracted.nodes.find((n) => n.ref_id === resolvedRefId) ?? null : null;
  const openTarget: Picked | null =
    selected ?? (activeExtracted ? { ref_id: activeExtracted.ref_id, node_type: activeExtracted.node_type, name: activeExtracted.name } : null);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="query-result-viewer" data-view-mode={mode}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/15 px-3 py-1.5">
        <div className="inline-flex items-center rounded-md border bg-background p-0.5" role="tablist" aria-label="Result format">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "graph"}
            disabled={!extracted.hasGraph}
            onClick={() => setMode("graph")}
            title={extracted.hasGraph ? "View extracted graph nodes in NodeGraph" : "No graph nodes in this result"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors",
              mode === "graph"
                ? "bg-primary text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
            )}
            data-testid="query-mode-graph"
          >
            <Network className="size-3.5" />
            Graph
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "table"}
            onClick={() => setMode("table")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors",
              mode === "table"
                ? "bg-primary text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            data-testid="query-mode-table"
          >
            <Table2 className="size-3.5" />
            Table
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "json"}
            onClick={() => setMode("json")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors",
              mode === "json"
                ? "bg-primary text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            data-testid="query-mode-json"
          >
            <Braces className="size-3.5" />
            JSON
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {mode === "graph" && extracted.hasGraph && (
            <>
              <span className="tabular-nums" data-testid="query-graph-summary">
                {extracted.nodes.length.toLocaleString()} {extracted.nodes.length === 1 ? "node" : "nodes"}
                {extracted.relationships.length > 0 &&
                  ` · ${extracted.relationships.length.toLocaleString()} ${extracted.relationships.length === 1 ? "relationship" : "relationships"}`}
              </span>
              {extracted.edgeTypes.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterToQueryEdges((v) => !v)}
                  aria-pressed={filterToQueryEdges}
                  title={`Filter NodeGraph edges to: ${extracted.edgeTypes.join(", ")}`}
                  className={cn(
                    "inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs transition-colors",
                    filterToQueryEdges
                      ? "border-primary/50 bg-primary/10 text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                  data-testid="query-graph-edge-filter"
                >
                  <Filter className="size-3" />
                  Query edges ({extracted.edgeTypes.length})
                </button>
              )}
              {onOpenNode && openTarget && (
                <button
                  type="button"
                  onClick={() => onOpenNode(openTarget)}
                  className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  data-testid="query-open-node"
                >
                  <ArrowUpRight className="size-3" />
                  Open {readableLabel(openTarget.name) || openTarget.ref_id.slice(0, 8)}
                </button>
              )}
            </>
          )}

          {mode === "json" && (
            <button
              type="button"
              onClick={copyJson}
              className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              data-testid="query-copy-json"
            >
              {copied ? <Check className="size-3 text-emerald-600" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy JSON"}
            </button>
          )}
        </div>
      </div>

      {mode === "graph" && resolvedRefId && (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="query-graph-view">
          {extracted.nodes.length > 1 && (
            <div
              className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b bg-muted/10 px-3 py-1.5"
              data-testid="query-graph-nodes"
            >
              {extracted.nodes.slice(0, MAX_NODE_PILLS).map((n) => {
                const isActive = n.ref_id === resolvedRefId;
                return (
                  <button
                    key={n.ref_id}
                    type="button"
                    onClick={() => focusNodeInGraph(n.ref_id)}
                    aria-pressed={isActive}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors",
                      isActive
                        ? "border-primary/50 bg-primary/10 font-medium text-foreground"
                        : "bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                    title={`${n.node_type}: ${n.name}`}
                    data-testid="query-graph-node-pill"
                  >
                    <Dot type={n.node_type} />
                    <span className="max-w-[180px] truncate">{readableLabel(n.name) || n.ref_id.slice(0, 8)}</span>
                  </button>
                );
              })}
              {extracted.nodes.length > MAX_NODE_PILLS && (
                <span className="shrink-0 px-1 text-xs text-muted-foreground">
                  +{(extracted.nodes.length - MAX_NODE_PILLS).toLocaleString()} more
                </span>
              )}
            </div>
          )}
          <div ref={graphRef} className="min-h-0 flex-1">
            <NodeGraph
              refId={resolvedRefId}
              edgeTypes={filterToQueryEdges && extracted.edgeTypes.length > 0 ? extracted.edgeTypes : undefined}
              selected={selected?.ref_id ?? null}
              height={Math.max(320, graphH)}
              className="rounded-none border-0"
              onSelect={(n) => setSelected(n)}
              onDeselect={() => setSelected(null)}
            />
          </div>
        </div>
      )}

      {mode === "table" && (
        <div className="min-h-0 flex-1 overflow-auto" data-testid="query-table-view">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b bg-muted/60 backdrop-blur">
              <tr>
                {result.columns.map((col) => (
                  <th key={col} className="whitespace-nowrap px-3 py-2 font-mono font-medium text-muted-foreground">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {result.rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="hover:bg-muted/25">
                  {result.columns.map((col) => {
                    const cell = formatCellValue(row[col]);
                    return (
                      <td key={col} className="max-w-[360px] px-3 py-2 align-top">
                        {cell.kind === "null" ? (
                          <span className="italic text-muted-foreground">null</span>
                        ) : cell.kind === "number" || cell.kind === "boolean" ? (
                          <span className="font-mono tabular-nums text-foreground">{cell.text}</span>
                        ) : cell.kind === "node" ? (
                          cell.ref_id ? (
                            <button
                              type="button"
                              onClick={() => focusNodeInGraph(cell.ref_id!)}
                              className="inline-flex max-w-full items-center gap-1.5 rounded border bg-background px-1.5 py-0.5 text-left text-xs hover:bg-muted"
                              title={`Inspect ${cell.node_type} "${cell.name}" in Graph view`}
                            >
                              <Dot type={cell.node_type} />
                              <span className="truncate font-medium text-foreground">{readableLabel(cell.name)}</span>
                              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{cell.node_type}</span>
                            </button>
                          ) : (
                            <span className="inline-flex max-w-full items-center gap-1.5 rounded border bg-muted/40 px-1.5 py-0.5 text-xs">
                              <Dot type={cell.node_type} />
                              <span className="truncate font-medium text-foreground">{readableLabel(cell.name)}</span>
                            </span>
                          )
                        ) : cell.kind === "relationship" ? (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium"
                            style={{ borderColor: edgeColor(cell.type) }}
                          >
                            <span
                              aria-hidden
                              className="inline-block size-1.5 rounded-full"
                              style={{ backgroundColor: edgeColor(cell.type) }}
                            />
                            {cell.type}
                          </span>
                        ) : cell.kind === "json" ? (
                          <span className="block truncate font-mono text-[11px] text-muted-foreground" title={cell.full ?? cell.text}>
                            {cell.text}
                          </span>
                        ) : (
                          <span className="block break-words text-foreground" title={cell.full}>
                            {cell.text}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {mode === "json" && (
        <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="query-json-view">
          <pre className="min-h-full rounded-md border bg-muted/30 p-3 font-mono text-xs leading-relaxed text-foreground">
            {formattedJson}
          </pre>
        </div>
      )}
    </div>
  );
}
