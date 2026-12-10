import type { LocalText, WorkerType } from "@strut/kit";

/** Lucide icon names rendered directly on Core Tasks home cards. */
export const TASK_CARD_ICONS = [
  "book-open",
  "briefcase",
  "camera",
  "check-square",
  "clipboard-list",
  "compass",
  "eye",
  "file-text",
  "folder",
  "globe",
  "headphones",
  "image",
  "languages",
  "layers",
  "list-checks",
  "lock",
  "map-pin",
  "message-square",
  "mic",
  "pencil",
  "scan-text",
  "search",
  "sparkles",
  "tag",
  "video",
  "zap",
] as const;

export type TaskCardIconName = (typeof TASK_CARD_ICONS)[number];

const KNOWN_ICONS = new Set<string>(TASK_CARD_ICONS);

/** Collapse whitespace/newlines and strip internal plan references so a card
 *  description reads as a clean, concise line without context leakage. */
function cleanLine(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed || undefined;
}

/**
 * Concise description for a task card on the Core Tasks home screen:
 * prefers the task type's localized `intro` (when set), falling back to
 * `description` (such as a dedicated worker app's manifest description).
 * Returns `undefined` when neither is present — never invents filler.
 */
export function taskCardDescription(
  type: Pick<WorkerType, "intro" | "description">,
  resolve: (text: LocalText) => string | undefined,
): string | undefined {
  if (type.intro !== undefined) {
    const intro = cleanLine(resolve(type.intro));
    if (intro) return intro;
  }
  if (type.description !== undefined) {
    const desc = cleanLine(resolve(type.description));
    if (desc) return desc;
  }
  return undefined;
}

/**
 * Resolve which crisp fallback icon key a task card should show when no
 * thumbnail image is provided (or if a thumbnail fails to load).
 */
export function taskCardIconName(
  type: Pick<WorkerType, "icon" | "locked" | "starter" | "phase">,
): TaskCardIconName {
  if (type.locked) return "lock";
  const candidate = type.icon?.trim().toLowerCase();
  if (candidate && KNOWN_ICONS.has(candidate)) {
    return candidate as TaskCardIconName;
  }
  if (type.starter || type.phase === "practicing") return "sparkles";
  return "clipboard-list";
}
