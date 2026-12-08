// One Concept's page in the artifacts panel, under "Concepts read": its
// PARENT_OF lineage (each ancestor opens in its place), when this
// conversation read it and how, then its docs. Reuses strut/views'
// NodeReaderBody, getNodes and getEdges.
import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight, Loader2 } from "lucide-react";
import { LINEAGE_EDGE_TYPE, useHost, useStrutClient } from "@strut/kit";
import { NodeReaderBody, getEdges, getNodes, type GraphNode } from "strut/views";
import { Button } from "@/components/ui/button";
import { conceptLink } from "../lib/jobs";
import type { ConceptTouchKind, ConversationConcept } from "../lib/trace";
import { errorText } from "./bits";

export interface SelectedConcept {
  ref_id: string;
  name: string;
  peer?: string;
}

/** The key `foldConversationConcepts` files a Concept under. */
export function conceptKey(c: { ref_id: string; peer?: string }): string {
  return c.peer ? `@${c.peer}:${c.ref_id}` : c.ref_id;
}

const HOW: Record<ConceptTouchKind, string> = {
  proposed: "edited",
  opened: "opened",
  neighbors: "listed its neighbours",
  injected: "given",
  searched: "in search results",
};

interface LineageNode {
  ref_id: string;
  name: string;
}

type LoadState =
  | { status: "loading" }
  | { status: "loaded"; node: GraphNode; lineage: LineageNode[] }
  | { status: "error"; message: string };

/** Walk PARENT_OF edges from `refId` upward to build Root → … → Parent. */
function buildLineageChain(
  refId: string,
  ancestors: Array<{ ref_id: string; name: string }>,
  edges: Array<{ source: string; target: string; edge_type: string }>,
): LineageNode[] {
  const byId = new Map(ancestors.map((a) => [a.ref_id, a.name || a.ref_id.slice(0, 8)]));
  const parentOf = new Map<string, string>();
  for (const e of edges) {
    if (e.edge_type === LINEAGE_EDGE_TYPE && !parentOf.has(e.target)) {
      parentOf.set(e.target, e.source);
    }
  }
  const chain: LineageNode[] = [];
  const visited = new Set<string>([refId]);
  let cur = parentOf.get(refId);
  while (cur && !visited.has(cur) && chain.length < 12) {
    visited.add(cur);
    chain.unshift({ ref_id: cur, name: byId.get(cur) ?? cur.slice(0, 8) });
    cur = parentOf.get(cur);
  }
  return chain;
}

export function ConceptReader({
  selected,
  onSelect,
  concept,
}: {
  selected: SelectedConcept;
  onSelect: (next: SelectedConcept) => void;
  /** What this conversation did with it, when it did. */
  concept: ConversationConcept | undefined;
}) {
  const client = useStrutClient();
  const host = useHost();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (selected.peer) {
      setState({ status: "error", message: `This Concept lives in @${selected.peer}'s graph and cannot be read from here.` });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    (async () => {
      try {
        const [nodesMap, edgesOut] = await Promise.all([
          getNodes(client, [selected.ref_id]),
          getEdges(client, [selected.ref_id], { among: [selected.ref_id], lineage: LINEAGE_EDGE_TYPE, depth: 10 }).catch(() => ({
            ancestors: [],
            edges: [],
            truncated: false,
          })),
        ]);
        if (cancelled) return;
        const found = nodesMap.get(selected.ref_id);
        if (!found || "error" in found) {
          throw new Error(found && "error" in found ? found.error : "The graph does not hold this Concept.");
        }
        const lineage = buildLineageChain(selected.ref_id, edgesOut.ancestors, edgesOut.edges);
        setState({ status: "loaded", node: found, lineage });
      } catch (err) {
        if (!cancelled) setState({ status: "error", message: errorText(err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, selected.ref_id, selected.peer, retry]);

  return (
    <div className="flex flex-col gap-3 p-3" data-testid="concept-reader">
      <div className="flex items-start gap-2">
        <nav aria-label="Concept lineage" className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 text-xs text-muted-foreground" data-testid="concept-lineage">
          {state.status === "loaded" &&
            state.lineage.map((anc) => (
              <span key={anc.ref_id} className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => onSelect({ ref_id: anc.ref_id, name: anc.name })}
                  className="cursor-pointer rounded px-1 py-0.5 hover:bg-muted hover:text-foreground"
                >
                  {anc.name}
                </button>
                <ChevronRight aria-hidden className="size-3 shrink-0 opacity-60" />
              </span>
            ))}
        </nav>
        {!selected.peer && (
          <button
            type="button"
            onClick={() => void host.openLink(conceptLink(selected.ref_id))}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            Open in Knowledge
            <ArrowUpRight aria-hidden className="size-3" />
          </button>
        )}
      </div>

      {concept && concept.runs.length > 0 && (
        <section aria-label="Read in this conversation" data-testid="concept-touches">
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {concept.runs.map((r) => (
              <li key={`${r.workflow}:${r.runId}`} className="flex min-w-0 gap-1.5">
                <span className="shrink-0 tabular-nums">Turn {r.turn}</span>
                <span aria-hidden>·</span>
                <span className="min-w-0 truncate text-foreground/85">{r.actor}</span>
                <span aria-hidden>·</span>
                <span className="shrink-0">{r.kinds.map((k) => HOW[k]).join(", ")}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {state.status === "loading" && (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading the Concept…
        </div>
      )}
      {state.status === "error" && (
        <div className="flex flex-wrap items-center gap-2 py-4 text-sm text-muted-foreground">
          <span>{state.message}</span>
          {!selected.peer && (
            <Button variant="outline" size="sm" onClick={() => setRetry((n) => n + 1)}>
              Try again
            </Button>
          )}
        </div>
      )}
      {state.status === "loaded" && <NodeReaderBody properties={state.node.properties} />}
    </div>
  );
}
