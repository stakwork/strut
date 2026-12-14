// Compact Concept tree preview on Concept proposal cards: shows where the
// Concept sits or will be added in the Concept tree (ancestors, parents,
// children, and edges), matching the Knowledge app's Tree visual language,
// with a link to open it in the Knowledge app in a new tab.
import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronRight, Loader2 } from "lucide-react";
import { useHost } from "@strut/kit";
import { ConceptNodeIcon, edgeColor, readableLabel, useConceptTree, useNode } from "strut/views";
import { cn } from "@/lib/utils";
import { conceptLink } from "../lib/jobs";
import { buildProposalTreePreview, otherEdges, type ConceptProposalTarget, type PreviewRow } from "../lib/proposals";

export function ConceptTreePreview({ target, status }: { target: ConceptProposalTarget; status: string }) {
  const host = useHost();
  const [showAllSiblings, setShowAllSiblings] = useState(false);
  const [showAllChildren, setShowAllChildren] = useState(false);
  const treeQuery = useConceptTree({ staleTime: 60_000 });
  const nodeRefId = target.refId ?? target.parentRefId;
  const nodeQuery = useNode(target.refId);

  const preview = useMemo(
    () => (treeQuery.data ? buildProposalTreePreview(treeQuery.data.tree, target, { showAllSiblings, showAllChildren }) : null),
    [treeQuery.data, target, showAllSiblings, showAllChildren],
  );

  const extraEdges = useMemo(() => (target.refId ? otherEdges(nodeQuery.data?.edges) : []), [target.refId, nodeQuery.data?.edges]);

  // If the server has no graph backend or the tree cannot be read, stay out of the way.
  if (treeQuery.isError) return null;

  if (treeQuery.isPending) {
    return (
      <div className="mt-1.5 flex items-center gap-1.5 rounded-md border bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground" data-testid="concept-tree-preview-loading">
        <Loader2 className="size-3 animate-spin" />
        Loading Concept tree…
      </div>
    );
  }

  if (!preview || !preview.rows.length) return null;

  const openInKnowledge = (refId: string) => {
    void host.openLink(conceptLink(refId, { open: "tab" }));
  };

  // Parents beyond the primary path parent (for multi-parent Concepts).
  const primaryParentId = preview.rows.find((r) => !r.target && r.lit && r.depth === (preview.rows.find((x) => x.target)?.depth ?? 0) - 1)?.id;
  const otherParents = preview.parents.filter((p) => p.id !== primaryParentId);
  const targetRow = preview.rows.find((r) => r.target);
  const parentRowWithHidden = preview.rows.find((r) => (r.hiddenSiblings ?? 0) > 0);
  const knowledgeTarget = preview.knowledgeRefId ?? nodeRefId;

  return (
    <div className="mt-1.5 overflow-hidden rounded-md border bg-muted/20" data-testid="concept-tree-preview">
      <div className="flex items-center gap-1.5 border-b bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground">
        <ConceptNodeIcon aria-hidden className="size-3 shrink-0 text-amber-500" />
        <span className="font-medium text-foreground/80">Concept tree</span>
        <span className="text-[10px] text-muted-foreground">
          {preview.parents.length > 0 && `${preview.parents.length} ${preview.parents.length === 1 ? "parent" : "parents"}`}
          {preview.parents.length > 0 && preview.children.length > 0 ? " · " : ""}
          {preview.children.length > 0 && `${preview.children.length} ${preview.children.length === 1 ? "child" : "children"}`}
        </span>
        {knowledgeTarget && (
          <button
            type="button"
            onClick={() => openInKnowledge(knowledgeTarget)}
            className="ml-auto inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="Open in Knowledge in a new tab"
            data-testid="concept-tree-open-knowledge"
          >
            Open in Knowledge
            <ArrowUpRight aria-hidden className="size-3" />
          </button>
        )}
      </div>

      <div role="tree" aria-label="Concept tree preview" className="max-h-56 overflow-y-auto px-1.5 py-1.5">
        {preview.rows.map((row) => (
          <PreviewTreeRow
            key={`${row.depth}:${row.id}`}
            row={row}
            status={status}
            onOpen={row.openable ? () => openInKnowledge(row.id) : undefined}
          />
        ))}

        {(parentRowWithHidden || showAllSiblings) && (
          <div style={{ paddingLeft: 24 + ((targetRow?.depth ?? 1) * 14) }} className="pt-0.5">
            <button
              type="button"
              onClick={() => setShowAllSiblings((v) => !v)}
              className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground hover:underline"
              data-testid="concept-tree-toggle-siblings"
            >
              {showAllSiblings
                ? "Hide sibling Concepts"
                : `+ ${parentRowWithHidden!.hiddenSiblings} other ${parentRowWithHidden!.hiddenSiblings === 1 ? "Concept" : "Concepts"}`}
            </button>
          </div>
        )}

        {((targetRow?.hiddenChildren ?? 0) > 0 || showAllChildren) && (
          <div style={{ paddingLeft: 24 + (((targetRow?.depth ?? 0) + 1) * 14) }} className="pt-0.5">
            <button
              type="button"
              onClick={() => setShowAllChildren((v) => !v)}
              className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground hover:underline"
              data-testid="concept-tree-toggle-children"
            >
              {showAllChildren
                ? "Show fewer children"
                : `+ ${targetRow!.hiddenChildren} more ${targetRow!.hiddenChildren === 1 ? "child" : "children"}`}
            </button>
          </div>
        )}
      </div>

      {(otherParents.length > 0 || extraEdges.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t bg-muted/20 px-2.5 py-1 text-[10px] text-muted-foreground" data-testid="concept-tree-edges">
          {otherParents.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1">
              <span>Also under:</span>
              {otherParents.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => openInKnowledge(p.id)}
                  className="cursor-pointer text-foreground/80 underline-offset-2 hover:text-foreground hover:underline"
                >
                  {readableLabel(p.name) || p.name}
                  {i < otherParents.length - 1 ? "," : ""}
                </button>
              ))}
            </span>
          )}
          {extraEdges.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1">
              {extraEdges.slice(0, 6).map((e) => {
                const color = edgeColor(e.type);
                return (
                  <span
                    key={`${e.direction}:${e.type}`}
                    className="inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0 font-mono text-[10px] leading-4"
                    style={{
                      background: `color-mix(in oklab, ${color} 10%, transparent)`,
                      borderColor: `color-mix(in oklab, ${color} 35%, var(--border))`,
                    }}
                    title={`${e.direction === "in" ? "Incoming" : "Outgoing"} ${e.type} (${e.count})`}
                  >
                    <span>{e.direction === "in" ? "←" : "→"}</span>
                    <span>{e.type}</span>
                    <span className="tabular-nums opacity-75">{e.count}</span>
                  </span>
                );
              })}
              {extraEdges.length > 6 && <span>+{extraEdges.length - 6} more</span>}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function PreviewTreeRow({ row, status, onOpen }: { row: PreviewRow; status: string; onOpen?: () => void }) {
  const label = readableLabel(row.name) || row.id.slice(0, 8);
  const badge = row.proposed
    ? status === "rejected"
      ? "Not added"
      : "New"
    : row.target && status === "pending"
      ? "Editing"
      : undefined;

  const content = (
    <>
      {row.childCount > 0 ? (
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <ChevronRight aria-hidden className={cn("size-3 transition-transform", row.expanded && "rotate-90")} />
        </span>
      ) : (
        <span className="size-4 shrink-0" />
      )}
      <span
        className={cn(
          "size-2 shrink-0 rounded-full",
          row.proposed
            ? row.hasDocs
              ? "bg-emerald-500"
              : "border border-emerald-500"
            : row.hasDocs
              ? "bg-amber-500"
              : "border border-amber-500",
        )}
      />
      <span className={cn("min-w-0 flex-1 truncate text-left", row.proposed && status === "rejected" && "line-through opacity-60")} title={label}>
        {label}
      </span>
      {row.edgeLabel && (
        <span
          className="shrink-0 rounded-full border px-1.5 font-mono text-[9px] leading-4 text-amber-700 dark:text-amber-300"
          style={{
            background: "color-mix(in oklab, #f59e0b 12%, transparent)",
            borderColor: "color-mix(in oklab, #f59e0b 35%, var(--border))",
          }}
        >
          {row.edgeLabel}
        </span>
      )}
      {badge && (
        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 text-[10px] font-medium leading-4",
            row.proposed
              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              : "bg-primary/15 text-primary",
          )}
        >
          {badge}
        </span>
      )}
      {row.childCount > 0 && <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{row.childCount}</span>}
    </>
  );

  const rowClass = cn(
    "flex h-6 w-full items-center gap-1 rounded px-1 text-xs transition-colors",
    row.target
      ? row.proposed
        ? "bg-emerald-500/10 font-medium text-foreground ring-1 ring-inset ring-emerald-500/35"
        : "bg-primary/10 font-medium text-foreground ring-1 ring-inset ring-primary/40"
      : row.lit
        ? "text-foreground"
        : "text-foreground/80",
    onOpen && "cursor-pointer hover:bg-muted/70",
  );

  if (onOpen) {
    return (
      <button
        type="button"
        role="treeitem"
        aria-selected={row.target}
        aria-level={row.depth + 1}
        onClick={onOpen}
        className={rowClass}
        style={{ paddingLeft: 4 + row.depth * 14 }}
        title={`Open ${label} in Knowledge`}
        data-testid={row.target ? "concept-tree-target" : "concept-tree-row"}
        data-id={row.id}
      >
        {content}
      </button>
    );
  }

  return (
    <div
      role="treeitem"
      aria-selected={row.target}
      aria-level={row.depth + 1}
      className={rowClass}
      style={{ paddingLeft: 4 + row.depth * 14 }}
      data-testid={row.target ? "concept-tree-target" : "concept-tree-row"}
      data-id={row.id}
    >
      {content}
    </div>
  );
}
