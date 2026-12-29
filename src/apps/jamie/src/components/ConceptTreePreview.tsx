// Left-to-right Concept tree graph preview on Concept proposal cards: reuses
// strut/views' NodeGraph (the Knowledge app's left-to-right graph view) to
// show where the Concept sits or will be added (parents on the left, target
// in the centre or as a proposed child on the right, children on the right),
// with a link to open it in the Knowledge app in a new tab.
import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import { useHost } from "@strut/kit";
import { ConceptNodeIcon, NodeGraph, edgeColor, useNode } from "strut/views";
import { conceptLink } from "../lib/jobs";
import { conceptGraphConfig, otherEdges, type ConceptProposalTarget } from "../lib/proposals";

const EDGE_TYPES = ["PARENT_OF"];

export function ConceptTreePreview({ target, status }: { target: ConceptProposalTarget; status: string }) {
  const host = useHost();
  const cfg = useMemo(() => conceptGraphConfig(target, status), [target, status]);
  const nodeQuery = useNode(target.refId);
  const extraEdges = useMemo(() => (target.refId ? otherEdges(nodeQuery.data?.edges) : []), [target.refId, nodeQuery.data?.edges]);

  if (!cfg) return null;

  const openInKnowledge = (refId: string) => {
    void host.openLink(conceptLink(refId, { open: "tab" }));
  };

  return (
    <div className="mt-1.5 overflow-hidden rounded-md border bg-muted/20" data-testid="concept-tree-preview">
      <div className="flex items-center gap-1.5 border-b bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground">
        <ConceptNodeIcon aria-hidden className="size-3 shrink-0 text-amber-500" />
        <span className="font-medium text-foreground/80">Concept tree</span>
        <button
          type="button"
          onClick={() => openInKnowledge(cfg.knowledgeRefId)}
          className="ml-auto inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          title="Open in Knowledge in a new tab"
          data-testid="concept-tree-open-knowledge"
        >
          Open in Knowledge
          <ArrowUpRight aria-hidden className="size-3" />
        </button>
      </div>

      <NodeGraph
        key={`${cfg.refId}:${status}`}
        refId={cfg.refId}
        edgeTypes={EDGE_TYPES}
        proposed={cfg.proposed}
        centerBadge={cfg.centerBadge}
        compact
        defaultMultiLayer={false}
        expandAncestors
        height={240}
        maxNodes={25}
        className="rounded-none border-0"
        onSelect={(n) => openInKnowledge(n.ref_id)}
      />

      {extraEdges.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 border-t bg-muted/20 px-2.5 py-1 text-[10px] text-muted-foreground" data-testid="concept-tree-edges">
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
        </div>
      )}
    </div>
  );
}
