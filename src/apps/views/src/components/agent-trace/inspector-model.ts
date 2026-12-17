// Pure data derivation, zero-JSON overview formatting, Walked SVG graph layout,
// telemetry calculation, and ← Back navigation history for TraceInspector.
// No React or DOM — tested directly under node:test.
import type { AccessedNode, TraceCompaction, TraceSession } from "@strut/kit";
import type { GraphEdges } from "../../lib/graph-steps";
import { formatJsonValue, humanizeKey, readableText } from "../../lib/readable";
import { inspectorTargetKey, type InspectorTarget } from "./timeline-model";
import { parsePartialJson } from "./tooltip";

/** Keys whose string values render in monospace (paths, commands, branches, URLs). */
const MONO_KEYS = new Set([
  "cmd",
  "command",
  "testcmd",
  "path",
  "file",
  "filepath",
  "file_path",
  "targetfile",
  "branch",
  "args",
  "cwd",
  "url",
  "screenshot",
  "shot",
  "ref",
  "sha",
  "commit",
  "repo",
  "repository",
  "workflow",
  "step",
  "steptype",
  "step_type",
  "query",
  "pattern",
  "selector",
]);

export type OverviewValueKind = "scalar" | "mono" | "link" | "prose" | "chips" | "bullets";

export interface OverviewEntry {
  key: string;
  label: string;
  kind: OverviewValueKind;
  text?: string;
  href?: string;
  items?: string[];
}

export interface SessionTelemetry {
  model?: string;
  reasoning?: string;
  contextUsed?: number;
  contextLimit?: number;
  contextPct?: number;
  cacheRead?: number;
  freshInput?: number;
  cachePct?: number;
  outputTokens?: number;
  compactions: TraceCompaction[];
}

export interface WalkGraphNode {
  id: string;
  refId: string;
  name: string;
  peer?: string;
  x: number;
  y: number;
  isRoot: boolean;
  depth: number;
}

export interface WalkGraphEdge {
  id: string;
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  mx: number;
  my: number;
  label: string;
  explicit: boolean;
}

export interface WalkGraphLayout {
  width: number;
  height: number;
  rootName: string;
  nodes: WalkGraphNode[];
  edges: WalkGraphEdge[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isEmpty = (v: unknown): boolean => {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isRecord(v)) return Object.keys(v).length === 0;
  return false;
};

// ── Navigation history (`← Back`) ───────────────────────────────────

/** Push `current` onto `history` when navigating to `next`, deduplicating consecutive identical keys. */
export function pushNavHistory(
  history: readonly InspectorTarget[],
  current: InspectorTarget | null,
  next: InspectorTarget,
): InspectorTarget[] {
  if (!current) return [...history];
  const curKey = inspectorTargetKey(current);
  const nextKey = inspectorTargetKey(next);
  if (curKey && curKey === nextKey) return [...history];
  const top = history[history.length - 1];
  if (top && inspectorTargetKey(top) === curKey) return [...history];
  return [...history, current];
}

/** Pop the previous target off `history` for the `← Back` action. */
export function popNavHistory(
  history: readonly InspectorTarget[],
): { target: InspectorTarget | null; history: InspectorTarget[] } {
  if (history.length === 0) return { target: null, history: [] };
  const next = history.slice(0, -1);
  return { target: history[history.length - 1] ?? null, history: next };
}

// ── Zero-JSON Overview formatting ───────────────────────────────────

/**
 * Normalize an arbitrary span payload (already parsed object, JSON string,
 * truncated JSON string from an event preview, or plain prose) into a structured
 * value suitable for human-readable Overview rendering.
 */
export function parsePayloadForOverview(payload: unknown): unknown {
  if (payload === null || payload === undefined) return null;
  if (typeof payload !== "string") return payload;
  const trimmed = payload.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = parsePartialJson(trimmed);
    if (parsed !== null) return parsed.value;
  }
  return trimmed;
}

function classifyEntry(key: string, val: unknown): OverviewEntry | null {
  if (isEmpty(val)) return null;
  const label = humanizeKey(key, true);
  const lowerKey = key.toLowerCase();

  if (typeof val === "boolean") {
    return { key, label, kind: "scalar", text: val ? "Yes" : "No" };
  }
  if (typeof val === "number") {
    return { key, label, kind: "scalar", text: Number.isFinite(val) ? String(val) : "—" };
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const display = trimmed.replace(/^https?:\/\/github\.com\//i, "");
      return { key, label, kind: "link", text: display, href: trimmed };
    }
    if (trimmed.startsWith("/jobs/") && !trimmed.includes("\n") && !trimmed.includes(" ")) {
      return { key, label, kind: "link", text: trimmed, href: trimmed };
    }
    if (MONO_KEYS.has(lowerKey) && !trimmed.includes("\n")) {
      return { key, label, kind: "mono", text: trimmed };
    }
    const clean = readableText(trimmed, { multiline: true });
    if (!clean) return null;
    if (clean.includes("\n") || clean.length > 120) {
      return { key, label, kind: "prose", text: clean };
    }
    return { key, label, kind: "scalar", text: clean };
  }
  if (Array.isArray(val)) {
    const rendered = val
      .map((item) => formatJsonValue(item, { multiline: false }))
      .map((s) => s.trim())
      .filter(Boolean);
    if (rendered.length === 0) return null;
    const allShort = rendered.length <= 12 && rendered.every((s) => s.length <= 44 && !s.includes("\n"));
    return {
      key,
      label,
      kind: allShort ? "chips" : "bullets",
      items: rendered,
    };
  }
  if (isRecord(val)) {
    const subEntries = Object.entries(val).filter(([, v]) => !isEmpty(v));
    if (subEntries.length === 0) return null;
    const chips: string[] = [];
    for (const [ek, ev] of subEntries) {
      const formatted = formatJsonValue(ev, { multiline: false });
      if (formatted) chips.push(`${humanizeKey(ek, true)}: ${formatted}`);
    }
    if (chips.length === 0) return null;
    const allShort = chips.length <= 8 && chips.every((c) => c.length <= 56);
    return {
      key,
      label,
      kind: allShort ? "chips" : "bullets",
      items: chips,
    };
  }
  const fallback = readableText(String(val), { multiline: false });
  return fallback ? { key, label, kind: "scalar", text: fallback } : null;
}

/**
 * Convert any span input, output, or error payload into strictly human-readable
 * Overview entries — never returning raw JSON objects or syntax.
 */
export function formatOverviewEntries(payload: unknown, fallbackKey = "details"): OverviewEntry[] {
  const normalized = parsePayloadForOverview(payload);
  if (normalized === null || normalized === undefined) return [];

  if (isRecord(normalized)) {
    const out: OverviewEntry[] = [];
    for (const [k, v] of Object.entries(normalized)) {
      const entry = classifyEntry(k, v);
      if (entry) out.push(entry);
    }
    return out;
  }

  if (Array.isArray(normalized)) {
    const entry = classifyEntry(fallbackKey, normalized);
    return entry ? [entry] : [];
  }

  const entry = classifyEntry(fallbackKey, normalized);
  return entry ? [entry] : [];
}

// ── Model, Context & Cache telemetry ────────────────────────────────

export function deriveTelemetry(session: TraceSession | undefined): SessionTelemetry | null {
  if (!session) return null;
  const hasModel = Boolean(session.model || session.reasoning);
  const hasContext = Boolean(session.context && session.context.limit > 0);
  const hasUsage = Boolean(
    session.usage &&
      (session.usage.inputTokens > 0 ||
        session.usage.cacheReadTokens > 0 ||
        session.usage.outputTokens > 0 ||
        session.usage.totalTokens > 0),
  );
  const compactions = session.compactions ?? [];
  if (!hasModel && !hasContext && !hasUsage && compactions.length === 0) return null;

  const out: SessionTelemetry = { compactions };
  if (session.model) out.model = session.model;
  if (session.reasoning) out.reasoning = session.reasoning;

  if (session.context && session.context.limit > 0) {
    out.contextUsed = session.context.used;
    out.contextLimit = session.context.limit;
    out.contextPct = Math.max(0, Math.min(100, Math.round((session.context.used / session.context.limit) * 100)));
  }

  if (session.usage) {
    const cacheRead = Math.max(0, session.usage.cacheReadTokens ?? 0);
    const freshInput = Math.max(0, session.usage.inputTokens ?? 0);
    const totalInput = cacheRead + freshInput;
    out.cacheRead = cacheRead;
    out.freshInput = freshInput;
    out.cachePct = totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : 0;
    out.outputTokens = Math.max(0, session.usage.outputTokens ?? 0);
  }

  return out;
}

// ── Branching Walked SVG Mini-Graph layout ──────────────────────────

/**
 * Derive an organic, branching SVG graph layout for a `Walked` Concepts target.
 * Uses real graph edges from `graph/graph-edges` when available (showing edge
 * types such as `PARENT_OF`), and gracefully connects any unlinked walked nodes
 * so every visited Concept appears in the mini-graph and can be clicked.
 */
export function deriveWalkGraph(
  rootRefId: string,
  rawNodes: readonly AccessedNode[],
  edgesResult?: GraphEdges | null,
): WalkGraphLayout {
  const width = 460;

  // Deduplicate walked nodes preserving first-seen order.
  const unique: AccessedNode[] = [];
  const byId = new Map<string, AccessedNode>();
  for (const n of rawNodes) {
    const id = n.ref_id || n.name;
    if (!id || byId.has(id)) continue;
    byId.set(id, n);
    unique.push(n);
  }

  if (unique.length === 0) {
    return { width, height: 120, rootName: rootRefId, nodes: [], edges: [] };
  }

  // Collect explicit edges between walked nodes.
  const explicitEdges: Array<{ from: string; to: string; label: string }> = [];
  const edgeSeen = new Set<string>();
  const inDegree = new Map<string, number>();
  const adj = new Map<string, Array<{ to: string; label: string }>>();

  for (const n of unique) {
    const id = n.ref_id || n.name;
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const e of edgesResult?.edges ?? []) {
    if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) continue;
    const key = `${e.source}->${e.target}:${e.edge_type}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    explicitEdges.push({ from: e.source, to: e.target, label: e.edge_type });
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
    adj.get(e.source)!.push({ to: e.target, label: e.edge_type });
  }

  // Pick root: prefer a node with inDegree 0 that matches rootRefId, else any inDegree 0 node, else rootRefId/first.
  let rootId = byId.has(rootRefId) ? rootRefId : (unique[0]!.ref_id || unique[0]!.name);
  if ((inDegree.get(rootId) ?? 0) > 0) {
    const zeroIn = unique.find((n) => (inDegree.get(n.ref_id || n.name) ?? 0) === 0);
    if (zeroIn) rootId = zeroIn.ref_id || zeroIn.name;
  }

  // BFS from root to assign depths.
  const depthById = new Map<string, number>([[rootId, 0]]);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curDepth = depthById.get(cur) ?? 0;
    for (const edge of adj.get(cur) ?? []) {
      if (!depthById.has(edge.to)) {
        depthById.set(edge.to, curDepth + 1);
        queue.push(edge.to);
      }
    }
  }

  // Any remaining walked nodes not connected by explicit edges attach at depth 1 with subtle fallback edges.
  const fallbackEdges: Array<{ from: string; to: string; label: string }> = [];
  for (const n of unique) {
    const id = n.ref_id || n.name;
    if (!depthById.has(id)) {
      depthById.set(id, 1);
      fallbackEdges.push({ from: rootId, to: id, label: "WALKED" });
    }
  }

  // Group nodes by depth tier.
  const tiers = new Map<number, AccessedNode[]>();
  let maxDepth = 0;
  for (const n of unique) {
    const id = n.ref_id || n.name;
    const d = depthById.get(id) ?? 1;
    if (d > maxDepth) maxDepth = d;
    const list = tiers.get(d) ?? [];
    list.push(n);
    tiers.set(d, list);
  }

  // Place nodes with gentle organic stagger so tiers feel natural rather than rigid rows.
  const topY = 48;
  const tierGap = 114;
  const posById = new Map<string, { x: number; y: number }>();
  const layoutNodes: WalkGraphNode[] = [];

  for (let d = 0; d <= maxDepth; d++) {
    const tier = tiers.get(d) ?? [];
    const count = tier.length;
    const baseY = topY + d * tierGap;
    for (let i = 0; i < count; i++) {
      const n = tier[i]!;
      const id = n.ref_id || n.name;
      const x =
        count === 1
          ? Math.round(width / 2)
          : Math.round(78 + ((width - 156) * i) / (count - 1));
      // Subtle organic vertical offset on multi-node tiers (center slightly lower, edges varied).
      const stagger =
        d === 0 || count === 1
          ? 0
          : i % 3 === 1
            ? 12
            : i % 3 === 2
              ? -8
              : 0;
      const y = baseY + stagger;
      posById.set(id, { x, y });
      layoutNodes.push({
        id,
        refId: n.ref_id || n.name,
        name: n.name,
        ...(n.peer ? { peer: n.peer } : {}),
        x,
        y,
        isRoot: id === rootId,
        depth: d,
      });
    }
  }

  const allRawEdges = [
    ...explicitEdges.map((e) => ({ ...e, explicit: true })),
    ...fallbackEdges.map((e) => ({ ...e, explicit: false })),
  ];

  const layoutEdges: WalkGraphEdge[] = [];
  for (let i = 0; i < allRawEdges.length; i++) {
    const e = allRawEdges[i]!;
    const a = posById.get(e.from);
    const b = posById.get(e.to);
    if (!a || !b) continue;
    layoutEdges.push({
      id: `${e.from}->${e.to}:${e.label}:${i}`,
      from: e.from,
      to: e.to,
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      mx: Math.round((a.x + b.x) / 2),
      my: Math.round((a.y + b.y) / 2),
      label: e.label,
      explicit: e.explicit,
    });
  }

  const maxY = layoutNodes.reduce((m, n) => Math.max(m, n.y), topY);
  const height = Math.max(150, maxY + 48);
  const rootName = byId.get(rootId)?.name ?? rootRefId;

  return { width, height, rootName, nodes: layoutNodes, edges: layoutEdges };
}
