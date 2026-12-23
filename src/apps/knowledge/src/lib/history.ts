/**
 * Back/forward history stack for selected nodes in the Knowledge graph view.
 *
 * Selecting a new node pushes it onto the stack and drops any forward entries.
 * Stepping back or forward moves the cursor without modifying or duplicating
 * entries. Pure functions so the navigation rules are directly unit-tested.
 */

export interface SelectionHistory<T extends { ref_id: string }> {
  readonly entries: readonly T[];
  /** Index of the active entry, or -1 when `entries` is empty. */
  readonly index: number;
}

export const HISTORY_LIMIT = 50;

export function emptyHistory<T extends { ref_id: string }>(): SelectionHistory<T> {
  return { entries: [], index: -1 };
}

export function canGoBack<T extends { ref_id: string }>(h: SelectionHistory<T>): boolean {
  return h.index > 0;
}

export function canGoForward<T extends { ref_id: string }>(h: SelectionHistory<T>): boolean {
  return h.index >= 0 && h.index < h.entries.length - 1;
}

/**
 * Push `item` onto the history stack, discarding any forward entries after the
 * current cursor. Re-selecting the currently active node updates its metadata
 * in place without duplicating it or clearing forward entries.
 */
export function pushHistory<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  item: T,
  limit = HISTORY_LIMIT,
): SelectionHistory<T> {
  const current = h.index >= 0 ? h.entries[h.index] : undefined;
  if (current && current.ref_id === item.ref_id) {
    if (current === item) return h;
    const next = h.entries.slice();
    next[h.index] = item;
    return { entries: next, index: h.index };
  }
  const base = h.index >= 0 ? h.entries.slice(0, h.index + 1) : [];
  const next = [...base, item];
  const trimmed = next.length > limit ? next.slice(next.length - limit) : next;
  return { entries: trimmed, index: trimmed.length - 1 };
}

/** Move the cursor by `-1` (back) or `+1` (forward) without altering entries. */
export function stepHistory<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  delta: -1 | 1,
): { history: SelectionHistory<T>; item: T } | null {
  return jumpHistory(h, h.index + delta);
}

/** Move the cursor directly to `targetIndex` without altering entries. */
export function jumpHistory<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  targetIndex: number,
): { history: SelectionHistory<T>; item: T } | null {
  if (targetIndex < 0 || targetIndex >= h.entries.length) return null;
  const item = h.entries[targetIndex]!;
  if (targetIndex === h.index) return { history: h, item };
  return { history: { entries: h.entries, index: targetIndex }, item };
}

/** Replace metadata for all entries matching `item.ref_id` (e.g. after rename). */
export function updateHistoryItem<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  item: T,
): SelectionHistory<T> {
  let changed = false;
  const entries = h.entries.map((x) => {
    if (x.ref_id !== item.ref_id) return x;
    changed = true;
    return item;
  });
  return changed ? { entries, index: h.index } : h;
}

/** Remove all entries matching `predicate`, keeping the cursor on a valid neighbour. */
export function removeHistoryWhere<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  predicate: (entry: T) => boolean,
): { history: SelectionHistory<T>; current: T | null } {
  const entries: T[] = [];
  let index = -1;
  for (let i = 0; i < h.entries.length; i++) {
    const entry = h.entries[i]!;
    if (predicate(entry)) continue;
    entries.push(entry);
    if (i <= h.index) index = entries.length - 1;
  }
  if (entries.length === 0) return { history: emptyHistory(), current: null };
  if (index < 0) index = 0;
  return { history: { entries, index }, current: entries[index]! };
}

/** Remove all occurrences of `refId`, keeping the cursor on a valid neighbour. */
export function removeHistoryItem<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  refId: string,
): { history: SelectionHistory<T>; current: T | null } {
  return removeHistoryWhere(h, (entry) => entry.ref_id === refId);
}

/** Slice a window of at most `max` entries around `h.index` for the trail bar. */
export function visibleTrail<T extends { ref_id: string }>(
  h: SelectionHistory<T>,
  max: number,
): Array<{ item: T; index: number }> {
  const len = h.entries.length;
  if (len === 0 || max <= 0) return [];
  const half = Math.floor(max / 2);
  let start = Math.max(0, h.index - half);
  if (start + max > len) start = Math.max(0, len - max);
  const end = Math.min(len, start + max);
  const out: Array<{ item: T; index: number }> = [];
  for (let i = start; i < end; i++) {
    out.push({ item: h.entries[i]!, index: i });
  }
  return out;
}

interface EditableTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]';

/**
 * True when keyboard focus is inside a text input, textarea, select, or
 * contenteditable element so arrow keys belong to editing rather than history.
 */
export function isEditableTarget(target: EventTarget | EditableTargetLike | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as EditableTargetLike;
  if (typeof el.tagName === "string" && EDITABLE_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
  if (typeof el.closest === "function" && el.closest(EDITABLE_SELECTOR)) return true;
  return false;
}
