// A run's AGENTS as a nested cascade, folded from its event log: every
// `agent` step is a session, an `agent` TOOL call a sub-agent nested under
// the agent that called it, and each session's turns become the rows a
// trace draws — the prompt, pills of tool calls, the graph nodes a call
// named, the sub-agents forking off and merging back, the response.
//
// Ported from hive's Traces view (src/lib/legal-cascade/strut.ts, derive.ts),
// which folded the log into stakgraph's sessions API first and matched a
// fork to its child by prompt text. Here the log is the only source: a
// sub-agent IS its tool call, by path, so nothing is matched.
//
//  - A session's tool calls are the `tool:<name>` events one level below its
//    path (`<agent path>/NNN-<tool>`), with their time, call id and the I/O
//    as the log keeps it (an input whole, an output a 1.5 KB preview).
//  - The nodes a call reported (`step.end.nodes`, the accessed-nodes marker:
//    what the caller NAMED, never a search hit) are what it read, or for a
//    write — `accessOf`, as the run graph classifies — what it wrote. Such a
//    call is drawn as those nodes; the calls between them fold into pills.
//  - Turn 0 is the prompt the step (or the caller's call) handed it; the
//    response is its output. Every text is kept as the log serves it, never
//    cut here: a trace opens a prompt to read it whole (`run/events` already
//    replaces a field over 64 KB with its size).
//  - A tool that runs another step by name (`meta_run_step { type }`) is
//    shown as that step: its name, and whether it read or wrote
//    (`calledStep`); `via` keeps the tool the model called.
//  - Reasoning is only in the agent's transcript, which strut records when
//    the agent ends: `transcripts` (by the agent's step path, what
//    `run/transcript` takes) puts each reasoning text before the call it
//    led to (`reasoningByCall`).
//
// Turn orders are fixed slots, so a live chain and its finished form agree:
// the prompt is 0; call k is 3k+2, its result 3k+3, the reasoning before it
// 3k+1; the response 3n+1 for n calls. Pure; re-fold as the log grows.

import { DEFAULT_NODE_TYPE, type AccessedNode } from "./accessed-nodes.js";
import type { TokenUsage } from "./run-overview.js";
import { accessOf, calledStep } from "./run-graph/project.js";

/** The tool name a sub-agent is called by. */
export const SUB_AGENT_TOOL = "agent";

/** An event of the run log, as `run/events` serves it. */
export interface TraceEvent {
  type: string;
  path?: string;
  stepType?: string;
  ts?: string;
  workflow?: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  toolCallId?: string;
  nodes?: AccessedNode[];
  modelCalls?: number;
  usage?: Partial<TokenUsage>;
  cost?: number;
  durationMs?: number;
  /** An agent's transcript link (the log replaces `messages` with it). */
  transcript?: string;
}

export interface TraceContext {
  used: number;
  limit: number;
}

export interface TraceCompaction {
  at: number | null;
  where: string;
  messages: number;
  tokens: number;
  /** The tool calls its session had made when it started: it sits after call `afterCalls`. */
  afterCalls?: number;
  durationMs?: number;
  /** What the model wrote in place of the earlier messages, once it ended. */
  summary?: string;
  error?: string;
}

export interface TraceHarnessStep {
  path: string;
  stepType: string;
  status: TraceStatus;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  input?: unknown;
  output?: unknown;
  error?: string;
  nodes?: AccessedNode[];
}

export type TraceStatus = "running" | "success" | "error" | "aborted";
export type TraceTurnKind = "prompt" | "reasoning" | "call" | "result" | "response";

export interface TraceTurn {
  /** Its fixed slot (see the header). */
  order: number;
  kind: TraceTurnKind;
  /** A call's or result's tool, as the model named it (`graph_graph_search`, `bash`, `agent`) — or, for a
   *  tool that runs another step by name (`meta_run_step`), the step it ran (`calledStep`). */
  tool?: string;
  /** The tool the model called, when it ran another step (`meta_run_step`): `tool` is that step. */
  via?: string;
  toolCallId?: string;
  /** A call's or result's step path; a sub-agent's call path is its session's. */
  path?: string;
  text: string;
  /** Epoch ms. */
  at: number | null;
  /** A result the call failed with, or a response the agent failed with. */
  error?: true;
  /** A call: what the tool does to the graph (`accessOf`). */
  access?: "read" | "write";
  /** A call: the nodes it reported when it ended — what it read, or wrote. */
  nodes?: AccessedNode[];
}

export interface TraceSession {
  /** The agent's step path — what `run/transcript` takes. */
  path: string;
  /** The session that called it as a tool; null for an agent step. */
  parent: string | null;
  /** Its path below the workflow (`ingest#0`, `ingest#0/003-agent`). */
  label: string;
  status: TraceStatus;
  startedAt: number | null;
  endedAt: number | null;
  model?: string;
  system?: string;
  /** True when the agent resumed an existing session and kept Turn 1's saved system prompt instead of injecting a new one. */
  keptSystem?: boolean;
  reasoning?: string;
  prompt: string;
  response?: string;
  usage?: TokenUsage;
  context?: TraceContext;
  compactions?: TraceCompaction[];
  cost: number;
  modelCalls: number;
  toolCalls: number;
  errors: number;
  retries: number;
  /** The transcript link, once the agent ended. */
  transcript?: string;
  /** The reasoning came from its transcript. */
  reasoned: boolean;
  turns: TraceTurn[];
  /** Its sub-agents' paths, in call order. */
  children: string[];
}

export type NodeVerb = "read" | "created" | "edited" | "deleted";

interface RowBase {
  /** The lane: 0 an agent step, +1 per sub-agent nesting. */
  depth: number;
  /** The session the row belongs to; an agent row's is the sub-agent's. */
  session: string;
  at: number | null;
}

export type TraceRow =
  | (RowBase & { kind: "prompt"; text: string })
  | (RowBase & { kind: "response"; text: string; error: boolean; merge: boolean })
  | (RowBase & { kind: "node"; order: number; verb: NodeVerb; node: AccessedNode; tool: string })
  | (RowBase & {
      kind: "pill";
      /** The slot span the pill folds, [from, to]. */
      from: number;
      to: number;
      calls: number;
      reasoning: number;
      /** Calls per tool, most first. */
      mix: Array<{ tool: string; count: number }>;
      durationMs: number | null;
      errors: number;
      turns: TraceTurn[];
      /** The trailing pill of a running session: it grows in place. */
      open: boolean;
    })
  | (RowBase & { kind: "agent"; label: string; prompt: string; status: TraceStatus; hasTrace: boolean });

export interface TraceAgent {
  session: TraceSession;
  /** Its rows, its sub-agents' spliced in at their calls (`depth` the lane). */
  rows: TraceRow[];
  /** It or a sub-agent is still running. */
  live: boolean;
  /** Agents that ran at the same time share a batch (a foreach's iterations, steps in parallel). */
  batch: number;
}

export interface TraceSummary {
  agents: number;
  subAgents: number;
  /** Distinct nodes the rows name. */
  nodes: number;
  toolCalls: number;
  modelCalls: number;
  usage: TokenUsage;
  cost: number;
  errors: number;
  retries: number;
  compactions: number;
  running: boolean;
  startedAt: number | null;
}

export interface AgentTraceModel {
  workflow: string;
  /** The run ended: an agent with no end was cut off (`aborted`). */
  finished: boolean;
  /** Every session, in start order. */
  sessions: TraceSession[];
  /** The agent steps, in start order, each with its tree. */
  agents: TraceAgent[];
  /** Non-agent workflow steps (context/concept, context/recent, git/checkout, etc.), in start order. */
  harnessSteps: TraceHarnessStep[];
  summary: TraceSummary;
}

/** An agent's transcript by its step path: the messages, or `run/transcript`'s `{ messages }`. */
export type TraceTranscripts = ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;

export interface AgentTraceOptions {
  /** The node types a READ shows as a row (default `Concept`); null: every type. A write shows whatever it wrote. */
  readTypes?: readonly string[] | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const ms = (ts: string | undefined): number | null => {
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** A value as one string: text as it is, anything else as JSON. */
function asText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

/**
 * A string field of an input or output — an object, or the JSON text the
 * log keeps for a tool's output, whole or cut short at its 1.5 KB preview.
 */
function field(v: unknown, key: string): string | undefined {
  if (isRecord(v)) return typeof v[key] === "string" ? (v[key] as string) : undefined;
  if (typeof v !== "string") return undefined;
  try {
    return field(JSON.parse(v), key);
  } catch {
    // Cut short: read the string up to its closing quote, or to where the cut fell.
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`).exec(v);
    if (!m) return undefined;
    try {
      return JSON.parse(`"${m[1]!.replace(/\\$/, "")}"`) as string;
    } catch {
      return m[1];
    }
  }
}

function errorText(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return asText(error);
}

/** The agent's answer: a structured reply's `text` (its `object`'s), else its `result`, else its structured `object`, else the output. */
function responseText(output: unknown): string {
  const parsed = typeof output === "string" ? safeParse(output) : output;
  const object = isRecord(parsed) ? parsed.object : undefined;
  const text = field(object, "text");
  if (text?.trim()) return text;
  const result = field(output, "result");
  if (result?.trim()) return result;
  if (object !== undefined) return asText(object);
  return asText(output);
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function numberField(v: unknown, key: string): number | undefined {
  if (isRecord(v)) return typeof v[key] === "number" && Number.isFinite(v[key]) ? (v[key] as number) : undefined;
  if (typeof v !== "string") return undefined;
  const parsed = safeParse(v);
  if (parsed !== undefined) return numberField(parsed, key);
  const m = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function contextOf(output: unknown): TraceContext | undefined {
  if (isRecord(output)) {
    const c = output.context;
    if (isRecord(c) && typeof c.used === "number" && typeof c.limit === "number" && c.limit > 0) {
      return { used: c.used, limit: c.limit };
    }
    return undefined;
  }
  if (typeof output !== "string") return undefined;
  const parsed = safeParse(output);
  if (parsed !== undefined) return contextOf(parsed);
  const m = /"context"\s*:\s*\{\s*"used"\s*:\s*(\d+)\s*,\s*"limit"\s*:\s*(\d+)\s*\}/.exec(output);
  if (!m) return undefined;
  const used = Number(m[1]);
  const limit = Number(m[2]);
  return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? { used, limit } : undefined;
}

function keptSystemOf(output: unknown): boolean {
  if (isRecord(output)) {
    const s = output.session;
    if (isRecord(s)) {
      if (s.keptSystem === true) return true;
      if (typeof s.turn === "number" && Number.isFinite(s.turn) && s.turn > 0) return true;
    }
    return false;
  }
  if (typeof output !== "string") return false;
  const parsed = safeParse(output);
  if (parsed !== undefined) return keptSystemOf(parsed);
  if (/"keptSystem"\s*:\s*true\b/.test(output)) return true;
  const m = /"session"\s*:\s*\{[^}]*"turn"\s*:\s*(\d+)/.exec(output);
  return !!m && Number(m[1]) > 0;
}

function usageOf(u: Partial<TokenUsage> | undefined): TokenUsage | undefined {
  if (!isRecord(u)) return undefined;
  const n = (k: keyof TokenUsage) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  return { inputTokens: n("inputTokens"), cacheReadTokens: n("cacheReadTokens"), cacheWriteTokens: n("cacheWriteTokens"), outputTokens: n("outputTokens"), totalTokens: n("totalTokens") };
}

const emptyUsage = (): TokenUsage => ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 });

/** What a write did, by its tool's name. */
function verbOf(tool: string): NodeVerb {
  const t = tool.toLowerCase();
  if (/(^|[/_-])(delete|remove)([/_-]|$)/.test(t)) return "deleted";
  if (/(^|[/_-])(edit|update|merge|move)([/_-]|$)/.test(t)) return "edited";
  return "created";
}

const reasoningCache = new WeakMap<object, Map<string, string>>();

/**
 * The reasoning before each tool call, from an agent's transcript (AI SDK
 * model messages): the reasoning and text an assistant message holds before
 * a tool call are that call's lead-in.
 */
export function reasoningByCall(messages: unknown): Map<string, string> {
  if (isRecord(messages) && Array.isArray(messages.messages)) return reasoningByCall(messages.messages);
  if (!Array.isArray(messages)) return new Map();
  const known = reasoningCache.get(messages);
  if (known) return known;
  const out = new Map<string, string>();
  let buffer: string[] = [];
  for (const m of messages) {
    if (!isRecord(m) || m.role !== "assistant") continue;
    if (typeof m.content === "string") {
      if (m.content.trim()) buffer.push(m.content.trim());
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!isRecord(part)) continue;
      if ((part.type === "reasoning" || part.type === "text") && typeof part.text === "string" && part.text.trim()) {
        buffer.push(part.text.trim());
      } else if (part.type === "tool-call" && typeof part.toolCallId === "string") {
        if (buffer.length) out.set(part.toolCallId, buffer.join("\n\n"));
        buffer = [];
      }
    }
  }
  reasoningCache.set(messages, out);
  return out;
}

interface Call {
  start: TraceEvent;
  end: TraceEvent | null;
}

interface Building {
  path: string;
  parent: string | null;
  start: TraceEvent;
  prompt: string;
  model?: string;
  system?: string;
  reasoning?: string;
  calls: Call[];
  compactions: TraceCompaction[];
  end: TraceEvent | null;
}

interface BuildingHarness {
  path: string;
  stepType: string;
  start: TraceEvent;
  end: TraceEvent | null;
}

function transcriptOf(transcripts: TraceTranscripts | undefined, path: string): unknown {
  if (!transcripts) return undefined;
  return transcripts instanceof Map ? transcripts.get(path) : (transcripts as Record<string, unknown>)[path];
}

function sessionOf(b: Building, root: string, finished: boolean, reasoning: Map<string, string> | undefined, retries: number): TraceSession {
  const turns: TraceTurn[] = [{ order: 0, kind: "prompt", text: b.prompt, at: ms(b.start.ts) }];
  const children: string[] = [];
  let errors = 0;
  b.calls.forEach(({ start, end }, k) => {
    const called = (start.stepType ?? "tool:unknown").slice("tool:".length);
    const tool = calledStep(called, start.input);
    const via = tool !== called ? { via: called } : {};
    const access = accessOf(tool);
    const id = start.toolCallId;
    if (called === SUB_AGENT_TOOL && start.path) children.push(start.path);
    const lead = id ? reasoning?.get(id) : undefined;
    if (lead) turns.push({ order: 3 * k + 1, kind: "reasoning", text: lead, at: ms(start.ts) });
    const nodes = end?.type === "step.end" && end.nodes?.length ? end.nodes : undefined;
    turns.push({
      order: 3 * k + 2,
      kind: "call",
      tool,
      ...via,
      ...(id ? { toolCallId: id } : {}),
      ...(start.path ? { path: start.path } : {}),
      text: asText(start.input),
      at: ms(start.ts),
      access,
      ...(nodes ? { nodes } : {}),
    });
    if (!end) return;
    const failed = end.type === "step.error";
    if (failed) errors++;
    turns.push({
      order: 3 * k + 3,
      kind: "result",
      tool,
      ...via,
      ...(id ? { toolCallId: id } : {}),
      ...(start.path ? { path: start.path } : {}),
      text: failed ? `Error: ${errorText(end.error)}` : asText(end.output),
      at: ms(end.ts),
      ...(failed ? { error: true as const } : {}),
    });
  });
  const end = b.end;
  if (end) {
    const failed = end.type === "step.error";
    if (failed) errors++;
    turns.push({
      order: 3 * b.calls.length + 1,
      kind: "response",
      text: failed ? `Error: ${errorText(end.error)}` : responseText(end.output),
      at: ms(end.ts),
      ...(failed ? { error: true as const } : {}),
    });
  }
  const status: TraceStatus = end ? (end.type === "step.error" ? "error" : "success") : finished ? "aborted" : "running";
  const usage = usageOf(end?.usage);
  const context = end && end.type !== "step.error" ? contextOf(end.output) : undefined;
  const keptSystem = end && end.type !== "step.error" ? keptSystemOf(end.output) : false;
  const label = b.path.startsWith(`${root}/`) ? b.path.slice(root.length + 1) : b.path;
  return {
    path: b.path,
    parent: b.parent,
    label,
    status,
    startedAt: ms(b.start.ts),
    endedAt: end ? ms(end.ts) : null,
    ...(b.model ? { model: b.model } : {}),
    ...(b.system ? { system: b.system } : {}),
    ...(keptSystem ? { keptSystem: true as const } : {}),
    ...(b.reasoning ? { reasoning: b.reasoning } : {}),
    prompt: b.prompt,
    ...(end && end.type !== "step.error" ? { response: responseText(end.output) } : {}),
    ...(usage ? { usage } : {}),
    ...(context ? { context } : {}),
    ...(b.compactions.length ? { compactions: b.compactions } : {}),
    cost: typeof end?.cost === "number" ? end.cost : 0,
    modelCalls: typeof end?.modelCalls === "number" ? end.modelCalls : 0,
    toolCalls: b.calls.length,
    errors,
    retries,
    ...(typeof end?.transcript === "string" ? { transcript: end.transcript } : {}),
    reasoned: !!reasoning,
    turns,
    children,
  };
}

function harnessStepOf(h: BuildingHarness, finished: boolean): TraceHarnessStep {
  const end = h.end;
  const startedAt = ms(h.start.ts);
  const endedAt = end ? ms(end.ts) : null;
  const status: TraceStatus = end ? (end.type === "step.error" ? "error" : "success") : finished ? "aborted" : "running";
  const durationMs =
    typeof end?.durationMs === "number"
      ? end.durationMs
      : startedAt !== null && endedAt !== null
        ? Math.max(0, endedAt - startedAt)
        : null;
  const nodes = end?.type === "step.end" && end.nodes?.length ? end.nodes : undefined;
  return {
    path: h.path,
    stepType: h.stepType,
    status,
    startedAt,
    endedAt,
    durationMs,
    ...(h.start.input !== undefined ? { input: h.start.input } : {}),
    ...(end && (end.type === "step.end" || end.type === "step.replayed") && end.output !== undefined ? { output: end.output } : {}),
    ...(end?.type === "step.error" ? { error: errorText(end.error) } : {}),
    ...(nodes ? { nodes } : {}),
  };
}

/** Fold one session's turns into rows, splicing each sub-agent's rows (recursively) in at its call. */
function rowsOf(s: TraceSession, depth: number, byPath: Map<string, TraceSession>, readable: (n: AccessedNode) => boolean): TraceRow[] {
  const rows: TraceRow[] = [];
  let pending: TraceTurn[] = [];
  const flush = () => {
    if (pending.length) rows.push(pill(pending, s.path, depth));
    pending = [];
  };
  const nodeRows = (t: TraceTurn, verb: NodeVerb, nodes: AccessedNode[]) => {
    flush();
    for (const node of nodes) rows.push({ kind: "node", depth, session: s.path, at: t.at, order: t.order, verb, node, tool: t.tool ?? "" });
  };
  // A call shown as its nodes, or as a sub-agent's lane, is whole there: its
  // result is not a turn of its own (a sub-agent's answer is its response
  // row, where the lane merges back).
  const consumed = new Set(s.children);
  // A write shows whatever it wrote; a read, the types the trace reads.
  const shown = (t: TraceTurn) => (t.access === "write" ? (t.nodes ?? []) : (t.nodes ?? []).filter(readable));

  for (const t of s.turns) {
    if (t.kind === "prompt") {
      // A sub-agent's prompt lives on its agent row.
      if (depth > 0) continue;
      flush();
      rows.push({ kind: "prompt", depth, session: s.path, at: t.at, text: t.text });
    } else if (t.kind === "response") {
      flush();
      rows.push({ kind: "response", depth, session: s.path, at: t.at, text: t.text, error: !!t.error, merge: false });
    } else if (t.kind === "call" && t.tool === SUB_AGENT_TOOL && t.path && byPath.has(t.path)) {
      flush();
      const child = byPath.get(t.path)!;
      rows.push({ kind: "agent", depth: depth + 1, session: child.path, at: child.startedAt, label: child.label, prompt: child.prompt, status: child.status, hasTrace: child.turns.length > 1 || child.status === "running" });
      const inner = rowsOf(child, depth + 1, byPath, readable);
      const last = inner[inner.length - 1];
      if (last?.kind === "response") last.merge = true;
      rows.push(...inner);
    } else if (t.kind === "result" && t.path && consumed.has(t.path)) {
      continue;
    } else if (t.kind === "call" && shown(t).length) {
      nodeRows(t, t.access === "write" ? verbOf(t.tool ?? "") : "read", shown(t));
      if (t.path) consumed.add(t.path);
    } else {
      pending.push(t);
    }
  }
  flush();
  const last = rows[rows.length - 1];
  if (s.status === "running" && last?.kind === "pill") last.open = true;
  return rows;
}

function pill(turns: TraceTurn[], session: string, depth: number): Extract<TraceRow, { kind: "pill" }> {
  const tally = new Map<string, number>();
  let calls = 0;
  let reasoning = 0;
  let errors = 0;
  for (const t of turns) {
    if (t.kind === "call") {
      calls++;
      tally.set(t.tool ?? "unknown", (tally.get(t.tool ?? "unknown") ?? 0) + 1);
    } else if (t.kind === "reasoning") reasoning++;
    else if (t.kind === "result" && t.error) errors++;
  }
  const stamps = turns.map((t) => t.at).filter((x): x is number => x !== null);
  return {
    kind: "pill",
    depth,
    session,
    at: turns[0]!.at,
    from: turns[0]!.order,
    to: turns[turns.length - 1]!.order,
    calls,
    reasoning,
    mix: [...tally].map(([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count),
    durationMs: stamps.length >= 2 ? Math.max(...stamps) - Math.min(...stamps) : null,
    errors,
    turns,
    open: false,
  };
}

const nodeKey = (n: AccessedNode) => (n.peer ? `${n.peer}:${n.ref_id}` : n.ref_id);

/**
 * A run's agents as a cascade: one tree per `agent` step, in start order,
 * grouped into batches that ran at the same time; each sub-agent nested
 * under the call that started it. `transcripts` (an agent's, by its step
 * path) adds its reasoning before the calls it led to; an agent still
 * running has none yet — strut writes the transcript when the agent ends.
 */
export function foldAgentTrace(events: readonly TraceEvent[], transcripts?: TraceTranscripts, opts: AgentTraceOptions = {}): AgentTraceModel {
  let root = "";
  let finished = false;
  const building = new Map<string, Building>();
  const calls = new Map<string, Call>();
  const compactionsByPath = new Map<string, TraceCompaction>();
  const harnessMap = new Map<string, BuildingHarness>();
  const retriesByPath = new Map<string, number>();

  for (const e of events) {
    switch (e.type) {
      case "run.start":
        root ||= e.workflow ?? e.path ?? "";
        continue;
      case "run.end":
      case "run.error":
      case "run.cancelled":
        finished = true;
        continue;
      case "run.resumed":
        finished = false;
        continue;
      case "step.retry":
        if (e.path) retriesByPath.set(e.path, (retriesByPath.get(e.path) ?? 0) + 1);
        continue;
    }
    if (!e.path || !e.stepType) continue;
    const parent = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";

    if (e.stepType === "agent") {
      if (e.type === "step.start" || e.type === "step.replayed") {
        // A new attempt starts its session afresh, sub-agents and all.
        for (const p of building.keys()) if (p.startsWith(`${e.path}/`)) building.delete(p);
        const b: Building = {
          path: e.path,
          parent: null,
          start: e,
          prompt: asText(field(e.input, "prompt")),
          calls: [],
          compactions: [],
          end: e.type === "step.replayed" ? e : null,
        };
        const model = field(e.input, "model");
        if (model) b.model = model;
        const system = field(e.input, "system");
        if (system) b.system = system;
        const reasoning = field(e.input, "reasoning");
        if (reasoning) b.reasoning = reasoning;
        building.set(e.path, b);
      } else if (e.type === "step.end" || e.type === "step.error") {
        const b = building.get(e.path);
        if (b) b.end = e;
      }
      continue;
    }

    if (e.stepType === "compaction") {
      const owner = building.get(parent);
      if (owner) {
        if (e.type === "step.start") {
          const entry: TraceCompaction = {
            at: ms(e.ts),
            where: field(e.input, "at") ?? "step",
            messages: numberField(e.input, "messages") ?? 0,
            tokens: numberField(e.input, "tokens") ?? 0,
            afterCalls: owner.calls.length,
          };
          owner.compactions.push(entry);
          compactionsByPath.set(e.path, entry);
        } else if (e.type === "step.end" || e.type === "step.error") {
          const entry = compactionsByPath.get(e.path);
          if (entry) {
            const endAt = ms(e.ts);
            const dur = typeof e.durationMs === "number" ? e.durationMs : endAt !== null && entry.at !== null ? Math.max(0, endAt - entry.at) : undefined;
            if (dur !== undefined) entry.durationMs = dur;
            if (e.type === "step.end") {
              const summary = asText(e.output).trim();
              if (summary) entry.summary = summary;
            } else {
              entry.error = errorText(e.error);
            }
          }
        }
        continue;
      }
    }

    if (e.stepType.startsWith("tool:")) {
      const owner = building.get(parent);
      if (!owner) continue;
      if (e.type === "step.start") {
        const call: Call = { start: e, end: null };
        owner.calls.push(call);
        calls.set(e.path, call);
        if (e.stepType === `tool:${SUB_AGENT_TOOL}`) {
          for (const p of building.keys()) if (p.startsWith(`${e.path}/`)) building.delete(p);
          const b: Building = { path: e.path, parent: owner.path, start: e, prompt: asText(field(e.input, "prompt")), calls: [], compactions: [], end: null };
          const model = field(e.input, "model") ?? owner.model;
          if (model) b.model = model;
          const system = field(e.input, "system");
          if (system) b.system = system;
          const reasoning = field(e.input, "reasoning");
          if (reasoning) b.reasoning = reasoning;
          building.set(e.path, b);
        }
      } else if (e.type === "step.end" || e.type === "step.error") {
        const call = calls.get(e.path);
        if (call) call.end = e;
        const sub = e.stepType === `tool:${SUB_AGENT_TOOL}` ? building.get(e.path) : undefined;
        if (sub) sub.end = e;
      }
      continue;
    }

    // Non-agent workflow (harness) steps: context/concept, context/recent, git/checkout, etc.
    if (e.type === "step.start" || e.type === "step.replayed") {
      harnessMap.set(e.path, { path: e.path, stepType: e.stepType, start: e, end: e.type === "step.replayed" ? e : null });
    } else if (e.type === "step.end" || e.type === "step.error") {
      const h = harnessMap.get(e.path);
      if (h) h.end = e;
      else harnessMap.set(e.path, { path: e.path, stepType: e.stepType, start: e, end: e });
    }
  }

  const sessions: TraceSession[] = [];
  for (const b of building.values()) {
    const t = transcriptOf(transcripts, b.path);
    sessions.push(sessionOf(b, root, finished, t === undefined ? undefined : reasoningByCall(t), retriesByPath.get(b.path) ?? 0));
  }
  sessions.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.path.localeCompare(b.path));
  const byPath = new Map(sessions.map((s) => [s.path, s]));

  const harnessSteps: TraceHarnessStep[] = [...harnessMap.values()]
    .map((h) => harnessStepOf(h, finished))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.path.localeCompare(b.path));

  const types = opts.readTypes === undefined ? [DEFAULT_NODE_TYPE] : opts.readTypes;
  const readable = (n: AccessedNode) => types === null || (!!n.node_type && types.includes(n.node_type));

  const liveUnder = (s: TraceSession): boolean => s.status === "running" || s.children.some((c) => byPath.has(c) && liveUnder(byPath.get(c)!));

  // A batch: agents that ran at the same time — each one started before the
  // batch's first had ended (or while it is still running).
  let batch = -1;
  let batchEnd = -Infinity;
  const agents: TraceAgent[] = sessions
    .filter((s) => s.parent === null)
    .map((session) => {
      const start = session.startedAt ?? 0;
      if (!(start < batchEnd)) {
        batch++;
        batchEnd = session.endedAt ?? Infinity;
      }
      return { session, rows: rowsOf(session, 0, byPath, readable), live: liveUnder(session), batch };
    });

  const named = new Set<string>();
  for (const a of agents) for (const r of a.rows) if (r.kind === "node") named.add(nodeKey(r.node));
  const usage = emptyUsage();
  let cost = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let errors = 0;
  let retries = 0;
  let compactions = 0;
  let startedAt: number | null = null;
  for (const s of sessions) {
    for (const k of Object.keys(usage) as (keyof TokenUsage)[]) usage[k] += s.usage?.[k] ?? 0;
    cost += s.cost;
    modelCalls += s.modelCalls;
    toolCalls += s.toolCalls;
    errors += s.errors;
    compactions += s.compactions?.length ?? 0;
    if (s.startedAt !== null) startedAt = startedAt === null ? s.startedAt : Math.min(startedAt, s.startedAt);
  }
  for (const h of harnessSteps) {
    if (h.status === "error") errors++;
  }
  for (const n of retriesByPath.values()) retries += n;

  return {
    workflow: root,
    finished,
    sessions,
    agents,
    harnessSteps,
    summary: {
      agents: agents.length,
      subAgents: sessions.length - agents.length,
      nodes: named.size,
      toolCalls,
      modelCalls,
      usage,
      cost,
      errors,
      retries,
      compactions,
      running: agents.some((a) => a.live),
      startedAt,
    },
  };
}
