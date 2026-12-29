/**
 * Strut run events → the run's graph calls. Pure.
 *
 * Ported from hive (src/lib/strut-run-graph/project.ts), where the server
 * folded the log and the events never reached the browser. In strut the
 * page reads the log itself (`run/events`), and a call is still only its
 * path, its timing, the nodes it touched — the accessed-nodes marker
 * (`withAccessedNodes`, ../accessed-nodes.ts), with the name the step gave
 * each, which a view shows when the graph cannot answer for the node — and
 * the allowlisted scalar fields of what it asked for: a step's `input` and
 * `output` can hold anything the workflow handled.
 *
 * A search touched nothing: what it matched is counted (`hits`), not kept.
 */

import type { AccessedNode } from "../accessed-nodes.js";
import { isPeerSlug, qualifyRef } from "./peer-ref.js";
import type { RunGraphAccess, RunGraphCall, RunGraphNodeRef, RunGraphQueryValue } from "./types.js";

const TOOL_PREFIX = "tool:";

/** The query fields a call may show. Node payloads (`node_data`, `triplets`, …) are not among them. */
const QUERY_KEYS = [
  "ref_id",
  "ref_ids",
  "query",
  "q",
  "node_type",
  "node_types",
  "name",
  "namespace",
  "edge_type",
  "edge_types",
  "direction",
  "children",
  "depth",
  "limit",
  "source_ref_id",
  "target_ref_id",
] as const;

const MAX_QUERY_STRING = 300;
const MAX_QUERY_LIST = 50;

const WRITE_RE = /(^|[/_-])(create|edit|update|delete|remove|write|merge|upsert|register|move)([/_-]|$)/;

export function accessOf(tool: string): RunGraphAccess {
  return WRITE_RE.test(tool.toLowerCase()) ? "write" : "read";
}

const SEARCH_RE = /(^|[/_-])search([/_-]|$)/;

/** A search answers with what matched its query, whether or not the run went on to read it. */
export function isSearch(tool: string): boolean {
  return accessOf(tool) === "read" && SEARCH_RE.test(tool.toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(value: string): string {
  return value.length > MAX_QUERY_STRING ? `${value.slice(0, MAX_QUERY_STRING)}…` : value;
}

function toQueryValue(value: unknown): RunGraphQueryValue | undefined {
  if (typeof value === "string") return value ? clip(value) : undefined;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const list = value.filter((v): v is string => typeof v === "string" && v.length > 0).map(clip);
    return list.length > 0 ? list.slice(0, MAX_QUERY_LIST) : undefined;
  }
  return undefined;
}

/** A tool call's input reaches the log as an object, or as JSON text when strut truncated it. */
function queryOf(input: unknown): Record<string, RunGraphQueryValue> {
  let record: unknown = input;
  if (typeof input === "string") {
    try {
      record = JSON.parse(input);
    } catch {
      return {};
    }
  }
  if (!isRecord(record)) return {};
  const query: Record<string, RunGraphQueryValue> = {};
  for (const key of QUERY_KEYS) {
    const value = toQueryValue(record[key]);
    if (value !== undefined) query[key] = value;
  }
  return query;
}

/**
 * A ref tagged `peer` names a node in ANOTHER workspace's graph — a
 * `strut/run-workflow` step folds the peer run's nodes onto its own
 * `step.end` (strut plans/federation.md §2.2), tagged with the peer's id,
 * the workspace's slug. It is kept under a qualified id (`peer-ref.ts`) and
 * resolved against that workspace's graph, never this one. A tag that is not
 * a slug is not a ref this trace can place, so it is dropped.
 */
function nodesOf(value: unknown, home?: string): RunGraphNodeRef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const nodes: RunGraphNodeRef[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.ref_id !== "string" || !raw.ref_id) continue;
    const item = raw as unknown as AccessedNode;
    const tagged = typeof item.peer === "string" && item.peer.trim() !== "";
    // An untagged ref in a peer's own run is in that peer's graph.
    const peer = tagged ? (item.peer as string).trim() : home;
    if (tagged && !isPeerSlug(peer)) continue;
    const id = qualifyRef(item.ref_id, peer);
    if (seen.has(id)) continue;
    seen.add(id);
    nodes.push({
      ref_id: id,
      ...(typeof item.node_type === "string" && item.node_type ? { node_type: item.node_type } : {}),
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(peer ? { peer } : {}),
      ...(item.seeded ? { seeded: true as const } : {}),
      ...(typeof item.seededRepo === "string" && item.seededRepo.trim() ? { seededRepo: item.seededRepo.trim() } : {}),
    });
  }
  return nodes;
}

/** The steps that launch a workflow as a run of its own, by their names as a step or as an agent's tool. */
const LAUNCHERS: Record<string, "local" | "peer"> = { meta_run_workflow: "local", strut_run_workflow: "peer" };

/** The steps that run ANOTHER step, named by a field of their input, by their names as a step or as an agent's tool: `meta/run-step` loads any step by its `type`. */
const STEP_RUNNERS: Record<string, string> = { meta_run_step: "type" };
const STEP_TYPE_RE = /^[A-Za-z0-9][\w./-]{0,127}$/;

/** The step a call ran: the one a step runner's input names (`meta_run_step { type: "graph/graph-get" }` → `graph/graph-get`), else the tool itself. */
export function calledStep(tool: string, input: unknown): string {
  const field = STEP_RUNNERS[tool.replace(/[/-]/g, "_")];
  const step = field ? fieldOf(input, field) : undefined;
  return step && STEP_TYPE_RE.test(step) ? step : tool;
}

/** Strut's run ids are millisecond timestamps; a workflow name is a path-safe name. Nothing else is ever sent upstream. */
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WORKFLOW_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A field of a step's input or output: an object, or JSON text — whole, or cut short by strut's log truncation. */
function fieldOf(value: unknown, key: string): string | undefined {
  let record: unknown = value;
  if (typeof value === "string") {
    try {
      record = JSON.parse(value);
    } catch {
      const m = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*)"`).exec(value);
      return m ? m[1] : undefined;
    }
  }
  const field = isRecord(record) ? record[key] : undefined;
  return typeof field === "string" && field ? field : undefined;
}

/** The run a launching call started — from its input (`name`, or `workflow` + `peer`) and its output (`runId`). */
export interface RunGraphLaunch {
  workflow: string;
  runId: string;
  peer?: string;
}

function launchOf(tool: string, input: unknown, output: unknown): RunGraphLaunch | null {
  const kind = LAUNCHERS[tool.replace(/[/-]/g, "_")];
  if (!kind) return null;
  const runId = fieldOf(output, "runId");
  const workflow =
    kind === "local" ? fieldOf(input, "name") : (fieldOf(output, "workflow") ?? fieldOf(input, "workflow"));
  const peer = kind === "peer" ? (fieldOf(output, "peer") ?? fieldOf(input, "peer")) : undefined;
  if (!runId || !RUN_ID_RE.test(runId) || !workflow || !WORKFLOW_RE.test(workflow)) return null;
  if (kind === "peer" && !isPeerSlug(peer)) return null;
  return { workflow, runId, ...(peer ? { peer } : {}) };
}

export interface ProjectOptions {
  /** Put every path under this one: the launching call's, for a child run's calls. */
  prefix?: string;
  /** The peer workspace whose strut ran these events: an untagged ref is in its graph. */
  peer?: string;
  /**
   * Also keep each file an agent READ in a repository the run checked out,
   * as a read call with no nodes yet and its `owner/repo/<path>` in
   * `fileReads` — for the server to resolve to the graph's `File` node.
   */
  fileReads?: boolean;
}

/**
 * The file an agent's tool call read, as the tool was given it: a `view` by
 * strut's file tool (`str_replace_based_edit_tool`), or a `file_summary` (its
 * structural summary of one file). Anything else reads no one file.
 */
function fileReadOf(tool: string, input: unknown): string | undefined {
  if (tool === "str_replace_based_edit_tool") {
    return fieldOf(input, "command") === "view" ? fieldOf(input, "path") : undefined;
  }
  return tool === "file_summary" ? fieldOf(input, "file_path") : undefined;
}
/** `owner/name`, as `git/checkout` reports a repository. */
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A repository file as the graph names it (`File.file`): interpolated into Cypher, so only this shape is ever sent. */
export const REPO_FILE_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.@+\-/ ]{1,400}$/;

/** A checkout the run made: the directory it put the repository in, and the repository. */
interface Checkout {
  dir: string;
  repo: string;
}

function checkoutOf(output: unknown): Checkout | null {
  const dir = fieldOf(output, "path");
  const repo = fieldOf(output, "repo");
  return dir && repo && REPO_RE.test(repo) ? { dir: dir.replace(/\/+$/, ""), repo } : null;
}

/**
 * A path a file tool was given → the file as the graph names it,
 * `owner/repo/<path in the repository>`: absolute under a checkout's
 * directory, or relative to the agent's working directory (where a
 * checkout is one subdirectory, by its name). Null for anything else.
 */
function repoFileOf(read: string, checkouts: Checkout[]): string | null {
  const path = read.replace(/^\.\//, "");
  for (const { dir, repo } of checkouts) {
    const base = dir.slice(dir.lastIndexOf("/") + 1);
    const rest = path.startsWith(`${dir}/`)
      ? path.slice(dir.length + 1)
      : !path.startsWith("/") && path.startsWith(`${base}/`)
        ? path.slice(base.length + 1)
        : null;
    if (rest === null || rest.split("/").includes("..")) continue;
    const file = `${repo}/${rest.replace(/\/+$/, "")}`;
    return REPO_FILE_RE.test(file) ? file : null;
  }
  return null;
}

/**
 * A run's root — its workflow's name, where its `run.*` events sit — as ONE
 * path segment. The graph reads a call path's first segment as the run and
 * the next as its step (the lanes, the tree, a scope), so a workflow named
 * `acme/linear/sync` would read as a run `acme` whose every call is in a
 * step `linear`. Its slashes are written `%2F`, the way a slashed name
 * travels in a URL; `segmentLabel` reads it back. A name with no slash —
 * every workflow before slashed names — is left as it is.
 */
export function rootSegment(root: string): string {
  return root.includes("/") ? encodeURIComponent(root) : root;
}

/** A path segment as a person reads it: a `rootSegment` decoded, anything else as it is. */
export function segmentLabel(segment: string): string {
  if (!segment.includes("%2F")) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The run's root, from its `run.*` events. */
function runRoot(events: unknown[]): string | undefined {
  for (const event of events) {
    if (isRecord(event) && typeof event.type === "string" && event.type.startsWith("run.") && typeof event.path === "string") return event.path;
  }
  return undefined;
}

/** Every call that touched the graph, in the order the run finished them. */
export function projectRunGraphCalls(events: unknown, options: ProjectOptions = {}): RunGraphCall[] {
  return projectWithLaunches(events, options).calls;
}

/**
 * The calls, and for each launching call (by its path, as returned) the run
 * it started — server-side only: a run id never reaches the browser. With
 * `fileReads`, also each file-read call's file, by the call's path.
 */
export function projectWithLaunches(
  events: unknown,
  options: ProjectOptions = {},
): { calls: RunGraphCall[]; launches: Map<string, RunGraphLaunch>; fileReads: Map<string, string> } {
  const launches = new Map<string, RunGraphLaunch>();
  const fileReads = new Map<string, string>();
  if (!Array.isArray(events)) return { calls: [], launches, fileReads };
  const starts = new Map<string, { ts: string | null; input: unknown }>();
  const checkouts: Checkout[] = [];
  const calls: RunGraphCall[] = [];
  const root = runRoot(events);
  const rooted = root?.includes("/") ? { from: `${root}/`, to: `${rootSegment(root)}/` } : null;
  for (const event of events) {
    if (!isRecord(event) || typeof event.path !== "string") continue;
    if (event.type === "step.start") {
      starts.set(event.path, { ts: typeof event.ts === "string" ? event.ts : null, input: event.input });
      continue;
    }
    if (event.type !== "step.end") continue;
    const stepType = typeof event.stepType === "string" ? event.stepType : "";
    const byAgent = stepType.startsWith(TOOL_PREFIX);
    const tool = byAgent ? stepType.slice(TOOL_PREFIX.length) : stepType;
    const start = starts.get(event.path);
    const own = rooted && event.path.startsWith(rooted.from) ? `${rooted.to}${event.path.slice(rooted.from.length)}` : event.path;
    const path = options.prefix ? `${options.prefix}/${own}` : own;
    if (stepType === "git/checkout") {
      const checkout = checkoutOf(event.output);
      if (checkout) checkouts.push(checkout);
      continue;
    }
    const read = options.fileReads && byAgent ? fileReadOf(tool, start?.input) : undefined;
    if (read !== undefined) {
      const file = repoFileOf(read, checkouts);
      if (file) {
        fileReads.set(path, file);
        calls.push({
          path,
          tool,
          by: "agent",
          access: "read",
          startedAt: start?.ts ?? null,
          endedAt: typeof event.ts === "string" ? event.ts : null,
          durationMs: typeof event.durationMs === "number" ? Math.round(event.durationMs) : null,
          query: { file },
          nodes: [],
        });
      }
      continue;
    }
    const nodes = nodesOf(event.nodes, options.peer);
    const launch = launchOf(tool, start?.input, event.output);
    // A launch is kept with no nodes of its own: the child it opens can still
    // have read the graph — the files its agent read are resolved only then.
    if (nodes.length === 0 && !launch) continue;
    // A step runner's call is the step it ran (`calledStep`): its name, and whether it read or wrote.
    const step = calledStep(tool, start?.input);
    const search = isSearch(step);
    if (launch) launches.set(path, launch);
    calls.push({
      path,
      tool: step,
      by: byAgent ? "agent" : "workflow",
      access: accessOf(step),
      startedAt: start?.ts ?? null,
      endedAt: typeof event.ts === "string" ? event.ts : null,
      durationMs: typeof event.durationMs === "number" ? Math.round(event.durationMs) : null,
      query: queryOf(start?.input),
      nodes: search ? [] : nodes,
      ...(search ? { hits: nodes.length } : {}),
      ...(launch ? { child: { workflow: launch.workflow, ...(launch.peer ? { peer: launch.peer } : {}) } } : {}),
    });
  }
  return { calls, launches, fileReads };
}

/** The distinct nodes a list of calls read or wrote, first touch first. A later ref's type fills an earlier untyped one. */
export function distinctNodeRefs(calls: RunGraphCall[]): RunGraphNodeRef[] {
  const byRef = new Map<string, RunGraphNodeRef>();
  for (const call of calls) {
    for (const node of call.nodes) {
      const known = byRef.get(node.ref_id);
      if (!known) byRef.set(node.ref_id, { ...node });
      else {
        if (!known.node_type && node.node_type) known.node_type = node.node_type;
        if (!known.name && node.name) known.name = node.name;
      }
    }
  }
  return [...byRef.values()];
}
