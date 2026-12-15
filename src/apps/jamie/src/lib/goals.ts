// Canvas goal cards (Feature, Milestone, Initiative) linked to a Jamie
// conversation or one of its jobs: pure parsing, matching, status dot
// mapping, and Infinite Canvas deep-link generation.

export const CANVAS_APP = "stadeum/canvas/canvas";

/** Goal node types, most specific first. */
export const GOAL_TYPES = ["Feature", "Milestone", "Initiative"] as const;
export type GoalType = (typeof GOAL_TYPES)[number];

export interface RawGraphNode {
  ref_id: string;
  node_type?: string;
  name?: string;
  properties?: Record<string, unknown>;
}

export interface GoalCard {
  ref_id: string;
  type: GoalType;
  title: string;
  status: string;
  blocked: boolean;
  chats: string[];
  jobs: string[];
}

export interface GoalStatusDot {
  color: string;
  label: string;
}

const TYPE_RANK: Record<GoalType, number> = {
  Feature: 0,
  Milestone: 1,
  Initiative: 2,
};

function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Parse a JSON string array of IDs (e.g. `jobs`). */
export function parseStringList(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parseJsonArray(raw)) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Parse `chats` (JSON array of `{ session, ... }` objects or plain session strings). */
export function parseChatSessions(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parseJsonArray(raw)) {
    let session = "";
    if (typeof item === "string") {
      session = item.trim();
    } else if (item && typeof item === "object") {
      const s = (item as { session?: unknown }).session;
      if (typeof s === "string") session = s.trim();
    }
    if (session && !seen.has(session)) {
      seen.add(session);
      out.push(session);
    }
  }
  return out;
}

/** Parse one `graph/find` node into a live GoalCard, or null if removed/unusable. */
export function parseGoalNode(node: RawGraphNode, fallbackType: GoalType): GoalCard | null {
  if (!node?.ref_id) return null;
  const props = node.properties ?? {};
  if (props["removed_at"] != null) return null;
  const rawTitle =
    (typeof node.name === "string" && node.name.trim()) ||
    (typeof props["name"] === "string" && props["name"].trim()) ||
    (typeof props["title"] === "string" && props["title"].trim()) ||
    "";
  if (!rawTitle) return null;
  const type: GoalType =
    node.node_type === "Feature" || node.node_type === "Milestone" || node.node_type === "Initiative"
      ? node.node_type
      : fallbackType;
  const status = typeof props["status"] === "string" && props["status"].trim() ? props["status"].trim().toLowerCase() : "planned";
  const blocked = Boolean(props["blocked"]) || status === "blocked";
  const chats = parseChatSessions(props["chats"]);
  const jobs = parseStringList(props["jobs"]);
  return { ref_id: node.ref_id, type, title: rawTitle, status, blocked, chats, jobs };
}

/** Goals linked to an open thread (by its `session` or any of its `jobIds`).
 *  Direct session matches rank first, then most specific type (Feature → Milestone → Initiative). */
export function goalsForThread(
  goals: readonly GoalCard[],
  session: string | null | undefined,
  jobIds: readonly string[] = [],
): GoalCard[] {
  const s = session?.trim() || "";
  const jobs = new Set(jobIds.map((j) => j.trim()).filter(Boolean));
  if (!s && jobs.size === 0) return [];
  const matched: Array<{ goal: GoalCard; direct: boolean }> = [];
  const seen = new Set<string>();
  for (const g of goals) {
    if (seen.has(g.ref_id)) continue;
    const direct = !!s && g.chats.includes(s);
    const viaJob = jobs.size > 0 && g.jobs.some((j) => jobs.has(j));
    if (!direct && !viaJob) continue;
    seen.add(g.ref_id);
    matched.push({ goal: g, direct });
  }
  matched.sort((a, b) => {
    if (a.direct !== b.direct) return a.direct ? -1 : 1;
    const tr = TYPE_RANK[a.goal.type] - TYPE_RANK[b.goal.type];
    if (tr !== 0) return tr;
    return a.goal.title.localeCompare(b.goal.title);
  });
  return matched.map((m) => m.goal);
}

/** Goals linked to a single job ID, most specific type first. */
export function goalsForJob(goals: readonly GoalCard[], jobId: string | null | undefined): GoalCard[] {
  const id = jobId?.trim() || "";
  if (!id) return [];
  const seen = new Set<string>();
  const matched: GoalCard[] = [];
  for (const g of goals) {
    if (seen.has(g.ref_id) || !g.jobs.includes(id)) continue;
    seen.add(g.ref_id);
    matched.push(g);
  }
  matched.sort((a, b) => TYPE_RANK[a.type] - TYPE_RANK[b.type] || a.title.localeCompare(b.title));
  return matched;
}

/** Status dot color + label for a canvas goal card. */
export function goalStatusDot(status: string, blocked = false): GoalStatusDot {
  if (blocked || status === "blocked") return { color: "bg-rose-500", label: "Blocked" };
  switch (status) {
    case "active":
      return { color: "bg-sky-500", label: "Active" };
    case "done":
      return { color: "bg-emerald-500", label: "Done" };
    case "dropped":
      return { color: "bg-muted-foreground/30", label: "Dropped" };
    default:
      return { color: "bg-muted-foreground/60", label: "Planned" };
  }
}

/** Deep link to focus a card on the Infinite Canvas. */
export function canvasGoalLink(refId: string, options?: { open?: "page" | "tab" }): string {
  const input = new URLSearchParams({ focus: refId }).toString();
  const suffix = options?.open ? `&open=${options.open}` : "";
  return `?app=${CANVAS_APP}&input=${encodeURIComponent(input)}${suffix}`;
}
