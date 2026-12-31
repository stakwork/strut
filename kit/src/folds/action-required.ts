/**
 * An ACTION REQUIRED card: the artifact kind `action_required` (e.g. a job's
 * `action-required.json` or inline JSON content) — a list of human-required
 * steps that stopped a job or initiative (enabling a recurring workflow
 * automation, approving an admin action, merging a pull request).
 *
 * `parseActionRequired` reads a JSON string or value tolerantly into a
 * normalized `ActionRequired` payload; `actionRequiredPendingCount` counts
 * remaining pending items; `actionRequiredCompletedMessage` formats the reply
 * sent to Jamie when a person clicks "I completed this step". Pure.
 */

export type ActionRequiredStatus = "pending" | "done";

export interface ActionRequiredDetail {
  label: string;
  value: string;
  copyable?: boolean;
}

export interface ActionRequiredItem {
  id: string;
  title: string;
  why?: string;
  status: ActionRequiredStatus;
  action_label?: string;
  action_url?: string;
  details?: ActionRequiredDetail[];
  canvas_ref?: string;
  feature_name?: string;
}

export interface ActionRequired {
  v: 1;
  title: string;
  summary?: string;
  actions: ActionRequiredItem[];
}

export type ActionRequiredParse =
  | { ok: true; data: ActionRequired }
  | { ok: false; problems: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const text = (x: unknown): string =>
  typeof x === "string" && x.trim()
    ? x.trim()
    : typeof x === "number" && Number.isFinite(x)
      ? String(x)
      : "";

const textOf = (o: Record<string, unknown>, ...keys: string[]): string =>
  keys.map((k) => text(o[k])).find(Boolean) ?? "";

const list = (x: unknown): unknown[] =>
  Array.isArray(x) ? x : x === undefined || x === null ? [] : [x];

function readJson(file: string): unknown {
  try {
    return JSON.parse(file);
  } catch (err) {
    const objStart = file.indexOf("{");
    const arrStart = file.indexOf("[");
    const from =
      objStart >= 0 && arrStart >= 0
        ? Math.min(objStart, arrStart)
        : Math.max(objStart, arrStart);
    const to = Math.max(file.lastIndexOf("}"), file.lastIndexOf("]"));
    if (from < 0 || to < from) throw err;
    const str = /"(?:[^"\\]|\\.)*"/.source;
    const outside = (s: string, drop: RegExp) =>
      s.replace(new RegExp(`(${str})|${drop.source}`, "g"), (_, quoted?: string) => quoted ?? "");
    try {
      return JSON.parse(
        outside(outside(file.slice(from, to + 1), /\/\/[^\n]*|\/\*[^]*?\*\//), /,(?=\s*[}\]])/),
      );
    } catch {
      throw err;
    }
  }
}

const DONE_STATUSES = new Set(["done", "completed", "complete", "resolved"]);

function parseStatus(raw: unknown): ActionRequiredStatus {
  const s = text(raw).toLowerCase();
  return DONE_STATUSES.has(s) ? "done" : "pending";
}

function safeUrl(raw: unknown): string | undefined {
  const u = text(raw);
  if (!u) return undefined;
  if (/^https?:\/\//i.test(u) || u.startsWith("/") || u.startsWith("?")) return u;
  return undefined;
}

function humanizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\w/, (c) => c.toUpperCase());
}

function formatDetailValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    const simple = val.map((v) => formatDetailValue(v)).filter(Boolean);
    return simple.join(", ");
  }
  if (isRecord(val)) {
    const entries = Object.entries(val)
      .map(([k, v]) => {
        const formatted = formatDetailValue(v);
        return formatted ? `${k}: ${formatted}` : "";
      })
      .filter(Boolean);
    return entries.join(" · ");
  }
  return "";
}

function parseDetails(raw: unknown): ActionRequiredDetail[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const out: ActionRequiredDetail[] = [];

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const label = textOf(entry, "label", "key", "name", "title");
      const value =
        typeof entry["value"] === "string"
          ? entry["value"].trim()
          : formatDetailValue(entry["value"]);
      if (!label || !value) continue;
      const copyable =
        typeof entry["copyable"] === "boolean" ? entry["copyable"] : true;
      out.push({ label, value, copyable });
    }
    return out.length > 0 ? out : undefined;
  }

  if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      if (val === undefined || val === null) continue;
      if (isRecord(val) && !Array.isArray(val) && Object.keys(val).length > 0) {
        // Flatten one level of nested config objects into readable key-value rows
        const nestedKeys = Object.keys(val);
        const allPrimitive = nestedKeys.every((nk) => {
          const nv = val[nk];
          return nv === null || nv === undefined || typeof nv !== "object";
        });
        if (allPrimitive && nestedKeys.length <= 6) {
          for (const [nk, nv] of Object.entries(val)) {
            const formatted = formatDetailValue(nv);
            if (formatted) {
              out.push({
                label: `${humanizeKey(key)} · ${humanizeKey(nk)}`,
                value: formatted,
                copyable: true,
              });
            }
          }
          continue;
        }
      }
      const value = formatDetailValue(val);
      if (!value) continue;
      out.push({ label: humanizeKey(key), value, copyable: true });
    }
    return out.length > 0 ? out : undefined;
  }

  return undefined;
}

/**
 * Parse an `action_required` artifact payload (JSON string or object).
 * Tolerates minor field aliases so jobs can emit it cleanly without brittle
 * failures, and refuses only when no valid action items exist.
 */
export function parseActionRequired(raw: unknown): ActionRequiredParse {
  let value: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, problems: ["Empty action_required payload."] };
    try {
      value = readJson(trimmed);
    } catch {
      return { ok: false, problems: ["Action required payload is not valid JSON."] };
    }
  }

  let title = "Action required";
  let summary: string | undefined;
  let rawActions: unknown[];

  if (Array.isArray(value)) {
    rawActions = value;
  } else if (isRecord(value)) {
    const givenTitle = textOf(value, "title", "heading");
    if (givenTitle) title = givenTitle;
    const givenSummary = textOf(value, "summary", "description");
    if (givenSummary) summary = givenSummary;
    const foundList = value["actions"] ?? value["items"] ?? value["steps"] ?? value["tasks"];
    if (foundList !== undefined) {
      rawActions = list(foundList);
    } else if (textOf(value, "title", "text")) {
      // Single action object passed at top level
      rawActions = [value];
      title = "Action required";
    } else {
      rawActions = [];
    }
  } else {
    return { ok: false, problems: ["Action required payload must be a JSON object or array."] };
  }

  const usedIds = new Set<string>();
  const actions: ActionRequiredItem[] = [];

  for (let i = 0; i < rawActions.length; i++) {
    const entry = rawActions[i];
    if (typeof entry === "string" && entry.trim()) {
      let id = `a${i + 1}`;
      for (let n = i + 1; usedIds.has(id); n++) id = `a${n}`;
      usedIds.add(id);
      actions.push({ id, title: entry.trim(), status: "pending" });
      continue;
    }
    if (!isRecord(entry)) continue;
    const itemTitle = textOf(entry, "title", "text", "label");
    if (!itemTitle) continue;

    let id = text(entry["id"]);
    for (let n = i + 1; !id || usedIds.has(id); n++) id = `a${n}`;
    usedIds.add(id);

    const why = textOf(entry, "why", "reason");
    const status = parseStatus(entry["status"]);
    const action_url = safeUrl(entry["action_url"] ?? entry["actionUrl"] ?? entry["url"] ?? entry["href"]);
    const action_label = textOf(entry, "action_label", "actionLabel", "button_label", "buttonLabel");
    const details = parseDetails(entry["details"] ?? entry["config"]);
    const canvas_ref = textOf(entry, "canvas_ref", "canvasRef");
    const feature_name = textOf(entry, "feature_name", "featureName");

    actions.push({
      id,
      title: itemTitle,
      ...(why ? { why } : {}),
      status,
      ...(action_label ? { action_label } : {}),
      ...(action_url ? { action_url } : {}),
      ...(details ? { details } : {}),
      ...(canvas_ref ? { canvas_ref } : {}),
      ...(feature_name ? { feature_name } : {}),
    });
  }

  if (actions.length === 0) {
    return { ok: false, problems: ["Action required payload has no valid actions."] };
  }

  return {
    ok: true,
    data: {
      v: 1,
      title,
      ...(summary ? { summary } : {}),
      actions,
    },
  };
}

/** Count how many actions are still pending, accounting for locally/persisted completed IDs. */
export function actionRequiredPendingCount(
  data: ActionRequired,
  completedIds?: ReadonlySet<string> | readonly string[],
): number {
  const doneSet =
    completedIds instanceof Set
      ? completedIds
      : completedIds
        ? new Set(completedIds)
        : undefined;
  let pending = 0;
  for (const a of data.actions) {
    if (a.status === "done" || doneSet?.has(a.id)) continue;
    pending++;
  }
  return pending;
}

/** Build the plain message sent to Jamie when a person marks a step complete. */
export function actionRequiredCompletedMessage(item: Pick<ActionRequiredItem, "id" | "title">): string {
  return `I completed this step: ${item.title} (${item.id}).`;
}
