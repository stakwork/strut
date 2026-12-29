// Human-readable hover tooltips for Trace tool calls and their results.
// Turns raw (and often event-log-truncated) JSON payloads into concise
// summaries of what a query/call entailed and what was found (counts,
// summaries, specifics). Pure, no DOM — tested directly under node:test.
import type { TraceHarnessStep, TraceTurn } from "@strut/kit";
import { humanizeKey } from "../../lib/readable";
import { seededConceptTooltip } from "../../lib/seeded-concept";

const MAX_TOOLTIP_CHARS = 700;
const MAX_LIST_ITEMS = 5;
const MAX_LINE_CHARS = 140;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const cut = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const plural = (n: number, one: string, many = `${one}s`, plus = false): string =>
  `${n}${plus ? "+" : ""} ${n === 1 && !plus ? one : many}`;

/** Strip event-log truncation markers and detect whether the payload was cut. */
function stripTruncationMarker(raw: string): { text: string; truncated: boolean } {
  const marker = /\s*\[…\s*truncated[^\]]*\]\s*$/i;
  if (marker.test(raw)) return { text: raw.replace(marker, "").trimEnd(), truncated: true };
  return { text: raw.trim(), truncated: false };
}

/**
 * Parse complete or event-log-truncated JSON. When JSON.parse fails on a
 * truncated object/array preview (or a fixture with `…`), repair the longest
 * valid prefix by trimming the incomplete tail and closing open brackets.
 */
export function parsePartialJson(raw: string): { value: unknown; truncated: boolean } | null {
  const { text, truncated: marked } = stripTruncationMarker(raw);
  if (!text) return null;
  const first = text[0];
  if (first !== "{" && first !== "[") return null;

  try {
    return { value: JSON.parse(text), truncated: marked };
  } catch {
    // Fall through to prefix repair.
  }

  // If a fixture or log contains a bare ellipsis outside a string, stop before it.
  let end = text.length;
  {
    let inStr = false;
    let esc = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "…" || (ch === "." && text.slice(i, i + 3) === "...")) {
        end = i;
        break;
      }
    }
  }

  // Collect candidate cut points (end of prefix, plus every comma/bracket outside strings)
  // and try closing open containers from longest to shortest.
  const cuts: number[] = [end];
  {
    let inStr = false;
    let esc = false;
    for (let i = 0; i < end; i++) {
      const ch = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === ",") cuts.push(i);
      else if (ch === "}" || ch === "]") cuts.push(i + 1);
    }
  }

  const tried = new Set<number>();
  for (let idx = cuts.length - 1; idx >= 0; idx--) {
    const pos = cuts[idx]!;
    if (pos <= 1 || tried.has(pos)) continue;
    tried.add(pos);
    const repaired = closePrefix(text.slice(0, pos));
    if (!repaired) continue;
    try {
      return { value: JSON.parse(repaired), truncated: true };
    } catch {
      // Try an earlier cut point.
    }
  }

  return null;
}

function closePrefix(prefix: string): string | null {
  // Trim trailing whitespace and incomplete punctuation.
  let s = prefix.trimEnd();
  while (s.endsWith(",") || s.endsWith(":")) s = s.slice(0, -1).trimEnd();
  if (!s) return null;

  // Compute open container stack and reject if still inside an unclosed string.
  const stack: Array<"{" | "["> = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("{");
    else if (ch === "[") stack.push("[");
    else if (ch === "}" && stack[stack.length - 1] === "{") stack.pop();
    else if (ch === "]" && stack[stack.length - 1] === "[") stack.pop();
  }
  if (inStr) return null;

  // If an object ends with a dangling key (e.g. `{"a":1,"b"`), drop that key.
  if (stack[stack.length - 1] === "{") {
    const danglingKey = /,\s*"(?:[^"\\]|\\.)*"\s*$/;
    const soleKey = /\{\s*"(?:[^"\\]|\\.)*"\s*$/;
    if (danglingKey.test(s)) s = s.replace(danglingKey, "");
    else if (soleKey.test(s)) s = s.replace(soleKey, "{");
  }

  let closers = "";
  for (let i = stack.length - 1; i >= 0; i--) {
    closers += stack[i] === "{" ? "}" : "]";
  }
  return s + closers;
}

/** Format a compact scalar or short inline value without raw JSON punctuation. */
function shortVal(v: unknown, max = 80): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return cut(oneLine(v), max);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const items = v.slice(0, 4).map((x) => shortVal(x, 30)).filter(Boolean);
    const suffix = v.length > items.length ? `, +${v.length - items.length} more` : "";
    return cut(`${items.join(", ")}${suffix}`, max);
  }
  if (isRecord(v)) {
    const label = itemLabel(v);
    if (label) return cut(label, max);
    const entries = Object.entries(v)
      .filter(([, val]) => val !== null && val !== undefined && val !== "")
      .slice(0, 3)
      .map(([k, val]) => `${humanizeKey(k)}: ${shortVal(val, 24)}`);
    return cut(entries.join(", "), max);
  }
  return cut(String(v), max);
}

/** Best human-readable label for a node/record/item object. */
function itemLabel(item: unknown): string {
  if (item === null || item === undefined) return "";
  if (typeof item === "string") return cut(oneLine(item), MAX_LINE_CHARS);
  if (typeof item === "number" || typeof item === "boolean") return String(item);
  if (!isRecord(item)) return cut(String(item), MAX_LINE_CHARS);

  const props = isRecord(item.properties) ? item.properties : undefined;
  const primary =
    str(item.name) ??
    str(item.title) ??
    str(item.type) ??
    str(item.label) ??
    str(item.package) ??
    str(item.workflow) ??
    str(item.path) ??
    str(item.url) ??
    str(item.text) ??
    str(item.fact) ??
    str(item.sentence) ??
    str(props?.name) ??
    str(props?.title) ??
    str(item.id) ??
    (str(item.ref_id) ? str(item.ref_id)!.slice(0, 8) : undefined);

  const kind = str(item.node_type) ?? (primary !== str(item.type) ? str(item.type) : undefined);
  const desc =
    str(item.description) ??
    str(item.summary) ??
    str(props?.description) ??
    str(props?.summary);

  if (primary) {
    const head = kind && kind !== primary ? `${kind}: ${cut(oneLine(primary), 60)}` : cut(oneLine(primary), 70);
    if (desc && desc !== primary) return cut(`${head} — ${oneLine(desc)}`, MAX_LINE_CHARS);
    return head;
  }

  // Fallback for tabular rows (e.g. Cypher query results `{ col1: val1, col2: val2 }`).
  const pairs = Object.entries(item)
    .filter(([k, v]) => v !== null && v !== undefined && v !== "" && k !== "embedding")
    .slice(0, 4)
    .map(([k, v]) => `${humanizeKey(k)}: ${shortVal(v, 40)}`);
  return cut(pairs.join(", "), MAX_LINE_CHARS);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

const OP_LABEL: Record<string, string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  ne: "≠",
  neq: "≠",
  contains: "contains",
  in: "in",
};

/** Format a `where` filter map (e.g. `graph/find`) into readable conditions. */
function formatWhere(where: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [field, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (cond === null) {
      parts.push(`${field} is empty`);
    } else if (isRecord(cond)) {
      for (const [op, val] of Object.entries(cond)) {
        const sym = OP_LABEL[op] ?? op;
        const formatted = typeof val === "string" ? `"${cut(oneLine(val), 40)}"` : shortVal(val, 40);
        parts.push(`${field} ${sym} ${formatted}`);
      }
    } else if (typeof cond === "string") {
      parts.push(`${field} = "${cut(oneLine(cond), 40)}"`);
    } else {
      parts.push(`${field} = ${shortVal(cond, 40)}`);
    }
  }
  return parts.join(", ");
}

/** Unwrap `meta_run_step` call wrapper `{ type, config, ... }` to its config. */
function unwrapCall(v: unknown): unknown {
  if (!isRecord(v)) return v;
  if (typeof v.type === "string" && isRecord(v.config)) {
    const extra: Record<string, unknown> = { ...v.config };
    if (isRecord(v.input) && Object.keys(v.input).length) extra.input = v.input;
    if (isRecord(v.params) && Object.keys(v.params).length) extra.params = v.params;
    return extra;
  }
  return v;
}

/** Unwrap `meta_run_step` result wrapper `{ status, output?, error? }`. */
function unwrapResult(v: unknown): { data: unknown; error?: string } {
  if (!isRecord(v)) return { data: v };
  if (typeof v.status === "string" && ("output" in v || "error" in v)) {
    if (v.status === "error" || (v.error !== undefined && v.output === undefined)) {
      const msg = isRecord(v.error) && typeof v.error.message === "string"
        ? v.error.message
        : typeof v.error === "string"
          ? v.error
          : shortVal(v.error, 200);
      return { data: undefined, error: msg || "Failed" };
    }
    if ("output" in v) return { data: v.output };
  }
  return { data: v };
}

/** Summarize a tool call's parameters in human-readable lines. */
function summarizeCall(raw: unknown): string[] {
  const data = unwrapCall(raw);
  if (!isRecord(data)) {
    const s = shortVal(data, 200);
    return s ? [s] : [];
  }
  const keys = Object.keys(data).filter((k) => data[k] !== undefined && data[k] !== null && data[k] !== "");
  if (!keys.length) return ["No parameters"];

  const lines: string[] = [];
  const used = new Set<string>();

  // Search queries (graph_graph_search, web_search, fulltext_search, package_search, etc.)
  for (const [k, label] of [
    ["q", "Query"],
    ["query", "Query"],
    ["input_q", "Input query"],
    ["output_q", "Output query"],
  ] as const) {
    const val = str(data[k]);
    if (val) {
      lines.push(`${label}: "${cut(oneLine(val), 120)}"`);
      used.add(k);
    }
  }

  // Cypher / SQL query
  if (str(data.cypher)) {
    lines.push(`Cypher: ${cut(oneLine(str(data.cypher)!), 160)}`);
    used.add("cypher");
  } else if (str(data.sql)) {
    lines.push(`SQL: ${cut(oneLine(str(data.sql)!), 160)}`);
    used.add("sql");
  }

  // Shell / file / URL actions
  if (str(data.command) && !str(data.path)) {
    lines.push(`Command: ${cut(oneLine(str(data.command)!), 160)}`);
    used.add("command");
  }
  if (str(data.path)) {
    const action = str(data.command);
    lines.push(action ? `${humanizeKey(action, true)}: ${str(data.path)}` : `Path: ${str(data.path)}`);
    used.add("path");
    if (action) used.add("command");
  }
  if (str(data.url)) {
    lines.push(`URL: ${cut(str(data.url)!, 120)}`);
    used.add("url");
  }

  // Node / type lookups & property filters
  const nodeType = str(data.node_type) ?? str(data.type);
  const name = str(data.name);
  if (nodeType && name) {
    lines.push(`Target: ${nodeType} "${cut(name, 80)}"`);
    used.add(str(data.node_type) ? "node_type" : "type");
    used.add("name");
  } else if (nodeType) {
    lines.push(`Type: ${nodeType}`);
    used.add(str(data.node_type) ? "node_type" : "type");
  } else if (name) {
    lines.push(`Name: ${cut(name, 80)}`);
    used.add("name");
  }

  if (str(data.ref_id)) {
    lines.push(`Ref: ${str(data.ref_id)!.slice(0, 12)}`);
    used.add("ref_id");
  } else if (Array.isArray(data.ref_ids)) {
    lines.push(`Refs: ${plural(data.ref_ids.length, "node")}`);
    used.add("ref_ids");
  }

  if (isRecord(data.where) && Object.keys(data.where).length) {
    lines.push(`Where: ${cut(formatWhere(data.where), 160)}`);
    used.add("where");
  }

  // Compact secondary filters & options on one line
  const opts: string[] = [];
  for (const k of ["domains", "exclude_domains", "exclude", "linked", "namespace", "edge_type", "direction", "children", "orderBy"]) {
    if (used.has(k) || data[k] === undefined || data[k] === null || data[k] === "") continue;
    const v = shortVal(data[k], 50);
    if (v) {
      opts.push(`${humanizeKey(k)}: ${v}`);
      used.add(k);
    }
  }
  if (data.desc === true) {
    opts.push("descending");
    used.add("desc");
  }
  if (num(data.limit) !== undefined) {
    opts.push(`limit: ${data.limit}`);
    used.add("limit");
  }
  if (num(data.maxRows) !== undefined) {
    opts.push(`max rows: ${data.maxRows}`);
    used.add("maxRows");
  }
  if (data.count === true) {
    opts.push("with total count");
    used.add("count");
  }
  if (data.facts === true) {
    opts.push("include facts");
    used.add("facts");
  }
  if (isRecord(data.params) && Object.keys(data.params).length) {
    opts.push(`params: ${shortVal(data.params, 80)}`);
    used.add("params");
  }
  if (opts.length) lines.push(opts.join(" · "));

  // Any remaining fields not yet shown
  for (const k of keys) {
    if (used.has(k)) continue;
    const v = data[k];
    // Skip noisy false booleans if we already have meaningful lines
    if (v === false && lines.length > 0) continue;
    if (Array.isArray(v) && v.length > 0 && isRecord(v[0])) {
      lines.push(`${humanizeKey(k, true)}: ${plural(v.length, "item")}`);
    } else {
      const formatted = shortVal(v, 100);
      if (formatted) lines.push(`${humanizeKey(k, true)}: ${formatted}`);
    }
    if (lines.length >= 6) break;
  }

  return lines.length ? lines : ["Default parameters"];
}

/** Known primary list keys in tool results, paired with their singular noun. */
const LIST_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["nodes", "node"],
  ["rows", "row"],
  ["results", "result"],
  ["items", "item"],
  ["matches", "match"],
  ["neighbors", "neighbor"],
  ["edges", "edge"],
  ["facts", "fact"],
  ["claims", "claim"],
  ["workflows", "workflow"],
  ["runs", "run"],
  ["jobs", "job"],
  ["apps", "app"],
  ["packages", "package"],
  ["repositories", "repository"],
  ["files", "file"],
  ["messages", "message"],
  ["peers", "peer"],
  ["entries", "entry"],
  ["steps", "step"],
];

const PLURAL_OVERRIDES: Record<string, string> = {
  match: "matches",
  repository: "repositories",
  entry: "entries",
};

function pluralNoun(n: number, singular: string, plus = false): string {
  const many = PLURAL_OVERRIDES[singular] ?? `${singular}s`;
  return plural(n, singular, many, plus);
}

/** Format up to MAX_LIST_ITEMS items as bullets, plus a remainder line. */
function formatItemBullets(items: unknown[], totalKnown: number | undefined, truncated: boolean): string[] {
  const out: string[] = [];
  const shown = items.slice(0, MAX_LIST_ITEMS);
  for (const item of shown) {
    const label = itemLabel(item);
    if (label) out.push(`• ${label}`);
  }
  const total = totalKnown ?? items.length;
  const remaining = total - shown.length;
  if (remaining > 0) {
    out.push(`… and ${remaining}${truncated && totalKnown === undefined ? "+" : ""} more`);
  } else if (truncated) {
    out.push("… (more in full output)");
  }
  return out;
}

/** Summarize an ontology payload `{ domains, node_types, edges? }`. */
function summarizeOntology(data: Record<string, unknown>, truncated: boolean): string[] {
  const lines: string[] = [];
  const domains = Array.isArray(data.domains) ? data.domains.filter((d): d is string => typeof d === "string") : [];
  const nodeTypes = isRecord(data.node_types) ? data.node_types : undefined;
  const edges = Array.isArray(data.edges) ? data.edges : undefined;

  if (domains.length) {
    const domainList = domains.slice(0, 8).join(", ") + (domains.length > 8 ? `, +${domains.length - 8} more` : "");
    lines.push(`${plural(domains.length, "domain")}: ${domainList}`);
  }

  if (nodeTypes) {
    const entries = Object.entries(nodeTypes).filter(([, list]) => Array.isArray(list)) as Array<[string, unknown[]]>;
    let totalTypes = 0;
    for (const [, list] of entries) totalTypes += list.length;
    if (!domains.length && entries.length) {
      lines.push(`${plural(entries.length, "domain")}, ${plural(totalTypes, "type", "types", truncated)}`);
    }
    const maxDomains = 4;
    for (let i = 0; i < Math.min(entries.length, maxDomains); i++) {
      const [dom, list] = entries[i]!;
      const isLast = i === entries.length - 1;
      const isPartial = truncated && isLast;
      const names = list
        .slice(0, 4)
        .map((t) => (isRecord(t) && typeof t.type === "string" ? t.type : shortVal(t, 30)))
        .filter(Boolean);
      const more = list.length > names.length || isPartial ? "…" : "";
      lines.push(`• ${dom} (${plural(list.length, "type", "types", isPartial)}): ${names.join(", ")}${more}`);
    }
    if (entries.length > maxDomains) {
      lines.push(`… and ${entries.length - maxDomains} more domains`);
    }
  }

  if (edges) {
    lines.push(`Edges: ${plural(edges.length, "relationship", "relationships", truncated)}`);
  }

  return lines.length ? lines : ["Empty ontology"];
}

/** Summarize a `graph/count` payload `{ nodes: { total, by_type }, edges: { total, by_type } }`. */
function summarizeGraphCount(data: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, label] of [["nodes", "Nodes"], ["edges", "Edges"]] as const) {
    const bucket = data[key];
    if (!isRecord(bucket)) continue;
    const total = num(bucket.total);
    const byType = isRecord(bucket.by_type) ? bucket.by_type : undefined;
    const top = byType
      ? Object.entries(byType)
          .filter(([, n]) => typeof n === "number")
          .slice(0, 5)
          .map(([t, n]) => `${t} ×${n}`)
          .join(", ")
      : "";
    const extra = byType && Object.keys(byType).length > 5 ? `, +${Object.keys(byType).length - 5} more` : "";
    if (total !== undefined) {
      lines.push(top ? `${label}: ${total} (${top}${extra})` : `${label}: ${total}`);
    }
  }
  return lines;
}

/** Summarize a tool result's payload into counts, summary, and specifics. */
function summarizeResult(raw: unknown, truncated: boolean): string[] {
  const { data, error } = unwrapResult(raw);
  if (error) return [`Error: ${cut(oneLine(error), 240)}`];
  if (data === null || data === undefined) return ["No result"];

  // Top-level array (e.g. graph_graph_search returning a list of nodes)
  if (Array.isArray(data)) {
    if (data.length === 0) return ["Found 0 results"];
    return [
      `Found ${plural(data.length, "result", "results", truncated)}`,
      ...formatItemBullets(data, undefined, truncated),
    ];
  }

  if (!isRecord(data)) {
    const s = cut(oneLine(String(data)), 240);
    return s ? [s] : ["Empty result"];
  }

  // 1. Ontology payload (`graph/get-ontology`)
  if (Array.isArray(data.domains) || isRecord(data.node_types)) {
    return summarizeOntology(data, truncated);
  }

  // 2. Graph count payload (`graph/count`)
  if (isRecord(data.nodes) && "total" in data.nodes) {
    const lines = summarizeGraphCount(data);
    if (lines.length) return lines;
  }

  // 3. Cypher / tabular query result (`graph/query`)
  if (Array.isArray(data.rows)) {
    const rowCount = num(data.rowCount) ?? data.rows.length;
    const moreRows = data.truncated === true;
    const elapsed = num(data.elapsedMs);
    const cols = Array.isArray(data.columns) ? data.columns.filter((c): c is string => typeof c === "string") : [];
    const meta: string[] = [];
    if (elapsed !== undefined) meta.push(`${elapsed}ms`);
    if (moreRows) meta.push("more available");
    if (cols.length) meta.push(`columns: ${cut(cols.join(", "), 60)}`);
    const head = `Found ${plural(rowCount, "row", "rows", truncated && num(data.rowCount) === undefined)}${meta.length ? ` (${meta.join(" · ")})` : ""}`;
    if (data.rows.length === 0) return [head];
    return [head, ...formatItemBullets(data.rows, num(data.rowCount), truncated)];
  }

  // 4. Object wrapping a primary result list (`graph/find`, `graph/graph-search` with facts, `job/list`, etc.)
  const foundLists = LIST_KEYS.filter(([k]) => Array.isArray(data[k]));
  if (foundLists.length > 0) {
    const [primaryKey, primaryNoun] = foundLists[0]!;
    const primaryArr = data[primaryKey] as unknown[];
    const nodeType = str(data.node_type);
    const total = num(data.total) ?? num(data.count);
    const returned = num(data.returned);
    const noun = nodeType ? `${nodeType} ${primaryNoun}` : primaryNoun;

    let head: string;
    if (total !== undefined && total !== primaryArr.length && returned !== undefined) {
      head = `Found ${returned} of ${pluralNoun(total, noun)}`;
    } else if (total !== undefined) {
      head = `Found ${pluralNoun(total, noun)}`;
    } else {
      head = `Found ${pluralNoun(primaryArr.length, noun, truncated)}`;
    }

    // Mention secondary lists on the same headline (e.g. `nodes` + `facts`)
    if (foundLists.length > 1) {
      const extras = foundLists.slice(1).map(([k, n]) => pluralNoun((data[k] as unknown[]).length, n, truncated));
      head += `, ${extras.join(", ")}`;
    }
    if (data.cursor) head += " (more pages)";

    const lines = [head];
    if (primaryArr.length > 0) {
      lines.push(...formatItemBullets(primaryArr, total, truncated));
    } else if (foundLists.length > 1) {
      const [secKey] = foundLists[1]!;
      const secArr = data[secKey] as unknown[];
      if (secArr.length > 0) lines.push(...formatItemBullets(secArr, undefined, truncated));
    }
    return lines;
  }

  // 5. Single node / record (e.g. `graph/graph-get`)
  const label = itemLabel(data);
  if (str(data.ref_id) || (str(data.node_type) && str(data.name))) {
    const lines = [label || str(data.ref_id)!.slice(0, 12)];
    if (isRecord(data.edges)) {
      const edgeEntries = Object.entries(data.edges).filter(([, n]) => typeof n === "number") as Array<[string, number]>;
      const totalEdges = edgeEntries.reduce((sum, [, n]) => sum + n, 0);
      if (totalEdges > 0) {
        const top = edgeEntries.slice(0, 4).map(([k, n]) => `${k} ×${n}`).join(", ");
        lines.push(`Edges: ${totalEdges} (${top}${edgeEntries.length > 4 ? "…" : ""})`);
      }
    }
    if (Array.isArray(data.children) && data.children.length > 0) {
      const names = data.children.slice(0, 4).map((c) => itemLabel(c)).filter(Boolean).join(", ");
      lines.push(`Children (${data.children.length}): ${cut(names, 100)}`);
    }
    return lines;
  }

  // 6. Generic object summary (key: value lines, never raw JSON)
  const lines: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined || v === "" || k === "embedding") continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      const preview = v.slice(0, 3).map((x) => shortVal(x, 30)).filter(Boolean).join(", ");
      lines.push(`${humanizeKey(k, true)} (${v.length}${truncated ? "+" : ""}): ${cut(preview, 90)}`);
    } else if (isRecord(v)) {
      const subKeys = Object.keys(v);
      if (subKeys.length === 0) continue;
      lines.push(`${humanizeKey(k, true)}: ${shortVal(v, 100)}`);
    } else {
      lines.push(`${humanizeKey(k, true)}: ${shortVal(v, 100)}`);
    }
    if (lines.length >= 6) break;
  }
  if (truncated && lines.length > 0) lines.push("… (more in full output)");
  return lines.length ? lines : ["Empty result"];
}

/**
 * Human-readable hover tooltip for a Trace `call` or `result` turn.
 * Keeps the header line (`<tool> (via <runner>) · call|result|error`) and
 * formats JSON payloads into readable counts, summaries, and specifics.
 */
export function turnTooltip(
  turn: Pick<TraceTurn, "kind" | "tool" | "via" | "text" | "error">,
  header: string,
): string {
  const text = turn.text?.trim() ?? "";
  if (!text) return header;

  if (turn.error) {
    return `${header}\n${cut(oneLine(text), MAX_TOOLTIP_CHARS)}`;
  }

  const parsed = parsePartialJson(text);
  if (parsed !== null) {
    const lines = turn.kind === "call"
      ? summarizeCall(parsed.value)
      : summarizeResult(parsed.value, parsed.truncated);
    if (lines.length > 0) {
      return cut(`${header}\n${lines.join("\n")}`, MAX_TOOLTIP_CHARS);
    }
  }

  // Plain text (e.g. bash output, file preview): keep as clean text, bounded.
  const { text: clean, truncated } = stripTruncationMarker(text);
  const body = cut(clean, MAX_TOOLTIP_CHARS - header.length - 10);
  return `${header}\n${body}${truncated && !body.endsWith("…") ? "…" : ""}`;
}

/**
 * Single-line human-readable preview of a tool call or result (no raw JSON),
 * used inline on expanded tool-call rows in TraceTimeline.
 */
export function turnSummaryLine(turn: Pick<TraceTurn, "kind" | "tool" | "via" | "text" | "error">): string {
  const text = turn.text?.trim() ?? "";
  if (!text) return "";
  if (turn.error) return cut(oneLine(text), 140);
  const parsed = parsePartialJson(text);
  if (parsed !== null) {
    const lines = turn.kind === "call"
      ? summarizeCall(parsed.value)
      : summarizeResult(parsed.value, parsed.truncated);
    if (lines.length > 0) return cut(lines[0]!, 140);
  }
  const { text: clean } = stripTruncationMarker(text);
  return cut(oneLine(clean), 140);
}

/** Human-readable hover tooltip for a Concept pill (injected or walked/read). */
export function conceptTooltip(info: {
  name: string;
  nodeType?: string;
  description?: string;
  peer?: string;
  injected?: boolean;
  listed?: number;
  uses?: readonly string[];
  seeded?: boolean;
  seededRepo?: string;
}): string {
  const kind = info.nodeType || "Concept";
  const peerSuffix = info.peer ? ` (@${info.peer})` : "";
  const lines: string[] = [`${kind}: ${info.name}${peerSuffix}`];
  if (info.seeded) lines.push(seededConceptTooltip(info.seededRepo));
  if (info.description) lines.push(cut(oneLine(info.description), 220));
  const meta: string[] = [];
  if (info.injected) meta.push("Injected into prompt");
  if (typeof info.listed === "number" && info.listed > 0) meta.push(`${info.listed} listed`);
  if (info.uses?.length) meta.push(info.uses.join(", "));
  if (meta.length) lines.push(meta.join(" · "));
  lines.push("Click to inspect");
  return cut(lines.join("\n"), MAX_TOOLTIP_CHARS);
}

/** Human-readable hover tooltip for a non-agent harness step (no raw JSON). */
export function harnessStepTooltip(
  step: Pick<TraceHarnessStep, "stepType" | "status" | "durationMs" | "input" | "output" | "error">,
): string {
  const header = `${step.stepType} · ${step.status}${typeof step.durationMs === "number" ? ` (${step.durationMs}ms)` : ""}`;
  const lines: string[] = [header];
  if (step.error) {
    lines.push(`Error: ${cut(oneLine(step.error), 240)}`);
    return cut(lines.join("\n"), MAX_TOOLTIP_CHARS);
  }
  if (step.input !== undefined) {
    const inLines = summarizeCall(step.input);
    if (inLines.length && inLines[0] !== "No parameters") {
      lines.push(...inLines.slice(0, 2));
    }
  }
  if (step.output !== undefined) {
    const outLines = summarizeResult(step.output, false);
    if (outLines.length && outLines[0] !== "Empty result" && outLines[0] !== "No result") {
      lines.push(...outLines.slice(0, 3));
    }
  }
  return cut(lines.join("\n"), MAX_TOOLTIP_CHARS);
}

/** Extract a human-readable string from a parsed structured reply object. */
function extractReplyString(data: Record<string, unknown>): string | undefined {
  const direct =
    str(data.text) ??
    (isRecord(data.object) ? str(data.object.text) : undefined) ??
    (isRecord(data.output) ? str(data.output.text) : undefined) ??
    str(data.reply) ??
    str(data.message) ??
    str(data.summary) ??
    str(data.answer) ??
    str(data.content);
  if (direct) return direct;

  if (isRecord(data.ask)) {
    const msg = str(data.ask.message);
    if (msg) return msg;
  }
  if (isRecord(data.object) && isRecord(data.object.ask)) {
    const msg = str(data.object.ask.message);
    if (msg) return msg;
  }
  return undefined;
}

/**
 * Unwrap structured JSON agent replies (e.g. `{"text":"...","context":{...}}`
 * or `{"object":{"text":"..."}}`, including double-wrapped and event-log-truncated
 * JSON) into plain human-readable text so timeline `Reply:` rows never show raw JSON.
 */
export function unwrapReplyText(raw: string): string {
  let current = stripTruncationMarker(raw).text;
  if (!current) return "";

  for (let depth = 0; depth < 3; depth++) {
    if (!current.startsWith("{") && !current.startsWith("[")) return current;

    const parsed = parsePartialJson(current);
    if (parsed !== null) {
      if (isRecord(parsed.value)) {
        const extracted = extractReplyString(parsed.value);
        if (extracted && extracted !== current) {
          current = stripTruncationMarker(extracted).text;
          continue;
        }
        const lines = summarizeResult(parsed.value, parsed.truncated);
        if (lines.length > 0 && lines[0] !== "Empty result" && lines[0] !== "No result") {
          return lines.join(" · ");
        }
      } else if (typeof parsed.value === "string" && parsed.value.trim()) {
        const next = stripTruncationMarker(parsed.value.trim()).text;
        if (next && next !== current) {
          current = next;
          continue;
        }
      } else if (Array.isArray(parsed.value)) {
        const lines = summarizeResult(parsed.value, parsed.truncated);
        if (lines.length > 0) return lines.join(" · ");
      }
    }

    // Fallback when event-log truncation cut inside the first string value (e.g. `{"text":"Long reply...`).
    const partialMatch = current.match(/"(?:text|reply|message|summary|answer)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (partialMatch?.[1]) {
      const unescaped = partialMatch[1]
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
        .trim();
      if (unescaped && unescaped !== current) {
        current = unescaped;
        continue;
      }
    }
    break;
  }

  return current;
}


