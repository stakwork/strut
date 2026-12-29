import { useState } from "preact/hooks";
import * as api from "../api";
import { errorMessage } from "../helpers";
import { nodeTypeFilter } from "../storage";
import { ALL_NODE_TYPES, filterNodes, nodeLabel, nodeTypeCounts, touchSummary, type TouchedNode } from "@strut/kit/folds";
import { ValueFields } from "./ValueFields";

// ── The Nodes section of the run flyout ────────────────────────────────────
//
// The graph nodes a step chose to read or write, from the run log (which
// node, its type, its name, which calls). Filtered to one node type —
// Concept until the user picks another. A row opens the node's content in
// place, read from the graph as it is NOW: the log never held it. A node
// another strut's run touched (`peer` set — a strut/run-workflow step) is
// that peer's graph's: shown under its badge, opened by nothing here until
// read-through lands (plans/federation.md §2.1).

type Loaded = { node: api.GraphNode } | { error: string } | "loading";

export function AccessedNodes(props: { nodes: TouchedNode[] }) {
  const [filter, setFilter] = useState(nodeTypeFilter.get);
  const [open, setOpen] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Record<string, Loaded>>({});

  const pick = (type: string) => {
    nodeTypeFilter.set(type);
    setFilter(type);
  };
  const toggle = (refId: string, peer?: string) => {
    if (open === refId) return setOpen(null);
    setOpen(refId);
    if (loaded[refId] && loaded[refId] !== "loading") return;
    if (peer) {
      setLoaded((l) => ({ ...l, [refId]: { error: `On @${peer}'s graph — this strut server cannot open it yet.` } }));
      return;
    }
    setLoaded((l) => ({ ...l, [refId]: "loading" }));
    api.getGraphNode(refId).then(
      (node) => setLoaded((l) => ({ ...l, [refId]: { node } })),
      (err) => setLoaded((l) => ({ ...l, [refId]: { error: errorMessage(err) } })),
    );
  };

  const counts = nodeTypeCounts(props.nodes);
  // The chosen type keeps its chip when this step touched none of it.
  const chips = counts.some((c) => c.type === filter) || filter === ALL_NODE_TYPES ? counts : [{ type: filter, count: 0 }, ...counts];
  const shown = filterNodes(props.nodes, filter);

  return (
    <div class="flyout-section">
      <div class="flyout-section-title">Nodes</div>
      <div class="nodes-filter">
        {chips.map((c) => (
          <button key={c.type} class={`nodes-chip${c.type === filter ? " is-active" : ""}`} onClick={() => pick(c.type)}>
            {c.type || "untyped"} <span class="nodes-chip-count">{c.count}</span>
          </button>
        ))}
        <button class={`nodes-chip${filter === ALL_NODE_TYPES ? " is-active" : ""}`} onClick={() => pick(ALL_NODE_TYPES)}>
          All <span class="nodes-chip-count">{props.nodes.length}</span>
        </button>
      </div>
      {shown.length === 0 && <div class="nodes-empty">No {filter || "untyped"} nodes were read or written.</div>}
      {shown.map((n) => {
        const state = open === n.ref_id ? loaded[n.ref_id] : undefined;
        const seededTip = n.seeded
          ? n.seededRepo
            ? `Seeded Concept (from git: ${n.seededRepo}) — stored and edited in GitHub.`
            : "Seeded Concept (from git) — stored and edited in GitHub."
          : undefined;
        return (
          <div key={n.ref_id} class={`node-row${open === n.ref_id ? " is-open" : ""}`}>
            <button class="node-row-head" onClick={() => toggle(n.ref_id, n.peer)} aria-expanded={open === n.ref_id}>
              <span class="node-row-name">{nodeLabel(n)}</span>
              {seededTip && (
                <span
                  class="node-row-seeded"
                  title={seededTip}
                  aria-label={seededTip}
                  data-testid="seeded-concept-icon"
                  style="display:inline-flex;align-items:center;opacity:0.7;margin-left:4px;"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="6" x2="6" y1="3" y2="15" />
                    <circle cx="18" cy="6" r="3" />
                    <circle cx="6" cy="18" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                </span>
              )}
              {n.peer && <span class="node-row-peer" title={`On peer ${n.peer}`}>@{n.peer}</span>}
              {filter === ALL_NODE_TYPES && n.node_type && <span class="node-row-type">{n.node_type}</span>}
              <span class="node-row-tools">{touchSummary(n.touches)}</span>
            </button>
            {state !== undefined && (
              <div class="node-row-body">
                {state === "loading" && <div class="nodes-empty">Loading…</div>}
                {state !== "loading" && "error" in state && <div class="nodes-empty">{state.error}</div>}
                {state !== "loading" && "node" in state && <ValueFields value={{ ...state.node.properties, ref_id: state.node.ref_id }} blockClass="flyout-json node-content" />}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
